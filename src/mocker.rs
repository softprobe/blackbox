//! Arex mocker wire protocol (`SpMocker` + Zstd), deterministic mock lookup,
//! workspace-isolated replay observation state, and Blackbox-trace promotion.

mod policy;
pub use policy::{should_intercept_live, MockSettings};

use crate::domain::{
    EntryCapture, MockStub, PolicyKind, ReplayPolicy, ServiceName, TargetPayload, TestCase,
    TestCasePayload, TestCaseSource, UnrecordedDependencyDetail, WorkspaceId,
};
use crate::payload_resolver::{
    coalesce_http_body_spans as resolve_and_coalesce_http_body_spans,
    filter_headers_for_replay_entry, resolve_span_payloads, PayloadSourceKind,
};
use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::{Cursor, Read};
use std::sync::Arc;

/// Exact Zstd frame for `{}` expected by `sp-obi` and `sp-agent-java` (`SerializationUtils.EMPTY_INSTANCE`).
pub const EMPTY_INSTANCE_ZSTD_BYTES: &[u8] = &[
    0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x50, 0x11, 0x00, 0x00, 0x7b, 0x7d,
];

/// Exact Zstd frame for `skipMock=true` expected by `sp-obi` (`backend_client.go:37`) and `sp-agent-java`.
pub const REPLAY_SKIP_MOCK_ZSTD_BYTES: &[u8] = &[
    0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58, 0xdd, 0x02, 0x00, 0x02, 0x86, 0x13, 0x17, 0x90, 0xa9, 0x39,
    0xf3, 0x80, 0x28, 0x09, 0xdc, 0x52, 0x6b, 0x02, 0x99, 0x2c, 0xe5, 0xfd, 0xb9, 0x35, 0x3d, 0xeb,
    0xe2, 0xf5, 0x1f, 0x4b, 0x6b, 0x2d, 0xa7, 0x3c, 0xa9, 0x61, 0x70, 0x70, 0xcc, 0x40, 0x55, 0xa4,
    0xc8, 0x4f, 0x06, 0xcb, 0xbf, 0x54, 0x91, 0x1a, 0x1d, 0x1e, 0x64, 0xc2, 0x7d, 0xc8, 0xf2, 0xb4,
    0x93, 0xb0, 0x5f, 0x8a, 0x93, 0x7c, 0x58, 0xe1, 0xd0, 0x5e, 0x9c, 0xa6, 0x80, 0x00, 0xe9, 0xcf,
    0xc7, 0x61, 0x1a, 0xe2, 0x04, 0x45, 0xa2, 0x71, 0x56, 0x05, 0x03, 0x00, 0x45, 0x49, 0x2d, 0x53,
    0x0b, 0xa9, 0x9d, 0x4f,
];

pub const MAX_MOCKER_DECOMPRESSED_BYTES: usize = 16 * 1024 * 1024;
pub const HEADER_MOCK_STRATEGY_CODE: &str = "x-sp-mock-strategy-code";
pub const HEADER_MUST_MOCK: &str = "mustMock";
pub const HEADER_REPLAY_ID: &str = "sp-replay-id";

/// Canonical `MockCategoryType` registry matching `sp-storage` and `sp-agent-java`.
pub const KNOWN_MOCK_CATEGORIES: &[(&str, bool, bool)] = &[
    ("Servlet", true, false),
    ("Gateway", true, false),
    ("GatewayTransfer", true, false),
    ("QMessageConsumer", true, true),
    ("NettyProvider", true, false),
    ("HsbProvider", true, false),
    ("SofaProvider", true, false),
    ("JobFakeConsumer", true, false),
    ("SpringWebFlux", true, false),
    ("Netty", true, false),
    ("DubboProvider", true, false),
    ("DubboStreamProvider", false, false),
    ("GrpcServer", true, false),
    ("KafkaMessageConsumer", true, false),
    ("RabbitmqConsumer", true, false),
    ("RocketmqConsumer", true, false),
    ("JmsConsumer", true, false),
    ("WebSocket", true, false),
    ("QMessageProducer", false, false),
    ("HttpClient", false, false),
    ("OkHttp", false, false),
    ("ApacheHttpClient", false, false),
    ("JdkHttpClient", false, false),
    ("WebClient", false, false),
    ("Feign", false, false),
    ("RestTemplate", false, false),
    ("Database", false, false),
    ("MyBatis", false, false),
    ("Hibernate", false, false),
    ("Jooq", false, false),
    ("Redis", false, true),
    ("Redisson", false, true),
    ("MongoDb", false, false),
    ("Elasticsearch", false, false),
    ("Cassandra", false, false),
    ("ClickHouse", false, false),
    ("DubboConsumer", false, false),
    ("SofaConsumer", false, false),
    ("ThriftConsumer", false, false),
    ("HsmClient", false, false),
    ("HsbConsumer", false, false),
    ("AmesbConsumer", false, false),
    ("Sftp", false, false),
    ("IbmMQ", false, false),
    ("SoapClient", false, false),
    ("DSR", false, false),
    ("Seata", false, false),
    ("GrpcClient", false, false),
    ("KafkaMessageProducer", false, false),
    ("RabbitmqProducer", false, false),
    ("RocketmqProducer", false, false),
    ("JmsProducer", false, false),
    ("SessionData", false, true),
    ("Shiro", false, true),
    ("Caffeine", false, true),
    ("UserDynamic", false, true),
    ("Encryption", false, false),
    ("DynamicClass", false, true),
    ("ConfigFile", false, true),
    ("Coverage", false, true),
    ("ExecutionPath", false, true),
    ("RecordingScene", false, true),
    ("ReplayScene", false, true),
];

pub fn lookup_mock_category(name: &str) -> Option<CategoryType> {
    let trimmed = name.trim();
    KNOWN_MOCK_CATEGORIES
        .iter()
        .find(|(n, _, _)| n.eq_ignore_ascii_case(trimmed))
        .map(|(n, entry_point, skip_comparison)| CategoryType {
            name: (*n).to_string(),
            entry_point: *entry_point,
            skip_comparison: *skip_comparison,
        })
}

pub fn is_known_mock_category(name: &str) -> bool {
    lookup_mock_category(name).is_some()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MockMatchStrategy {
    Sequence,
    StrictSignature,
    FuzzyOperation,
}

impl MockMatchStrategy {
    pub fn from_code(code: i32) -> Self {
        match code {
            2 => Self::StrictSignature,
            _ => Self::Sequence,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CategoryType {
    pub name: String,
    #[serde(default)]
    pub entry_point: bool,
    #[serde(default)]
    pub skip_comparison: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpMocker {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default)]
    pub category_type: CategoryType,
    #[serde(default)]
    pub trace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation_time: Option<i64>,
    #[serde(default)]
    pub operation_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_environment: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_version: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_payload")]
    pub target_request: TargetPayload,
    #[serde(default, deserialize_with = "deserialize_null_payload")]
    pub target_response: TargetPayload,
}

fn deserialize_null_payload<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<TargetPayload, D::Error> {
    Ok(Option::<TargetPayload>::deserialize(de)?.unwrap_or_default())
}

pub fn encode_zstd_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let raw = serde_json::to_vec(value).context("serialize mocker JSON")?;
    zstd::encode_all(Cursor::new(raw), 3).context("zstd compress mocker JSON")
}

pub fn encode_zstd_bytes(raw: &[u8]) -> Result<Vec<u8>> {
    zstd::encode_all(Cursor::new(raw), 3).context("zstd compress mocker bytes")
}

pub fn decode_zstd_or_plain_bounded(
    bytes: &[u8],
    max_decompressed_bytes: usize,
) -> Result<Vec<u8>> {
    if bytes.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        decompress_zstd_bounded(bytes, max_decompressed_bytes)
    } else {
        if bytes.len() > max_decompressed_bytes {
            bail!(
                "SpMocker payload exceeds maximum size of {} bytes",
                max_decompressed_bytes
            );
        }
        Ok(bytes.to_vec())
    }
}

pub fn decode_mocker_request(bytes: &[u8], max_decompressed_bytes: usize) -> Result<SpMocker> {
    let plain = decode_zstd_or_plain_bounded(bytes, max_decompressed_bytes)?;
    serde_json::from_slice(&plain).context("deserialize SpMocker JSON")
}

pub fn decode_zstd_mocker_response(bytes: &[u8]) -> Result<SpMocker> {
    let plain = decompress_zstd_bounded(bytes, MAX_MOCKER_DECOMPRESSED_BYTES)?;
    serde_json::from_slice(&plain).context("deserialize SpMocker response JSON")
}

fn decompress_zstd_bounded(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>> {
    let decoder = zstd::Decoder::new(Cursor::new(bytes)).context("init zstd decoder")?;
    let mut limited = decoder.take((max_bytes as u64).saturating_add(1));
    let mut out = Vec::new();
    limited
        .read_to_end(&mut out)
        .context("zstd decompress SpMocker payload")?;
    if out.len() > max_bytes {
        bail!(
            "decompressed SpMocker payload exceeds maximum size of {} bytes",
            max_bytes
        );
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockQueryDecision {
    EntryRecorded(SpMocker),
    Hit(SpMocker),
    SkipMock { real_call_id: Option<String> },
    Miss,
}

#[derive(Debug, Clone)]
pub struct ActiveReplaySession {
    pub workspace_id: WorkspaceId,
    pub replay_id: String,
    pub service_name: ServiceName,
    pub case_id: String,
    pub stubs: Vec<MockStub>,
    trace_id: Option<String>,
    policy: policy::BoundPolicy,
    expires: std::time::Instant,
    deliveries: HashMap<String, Delivery>,
    audit: Vec<Value>,
    pub disable_preload: bool,
    consumed: std::collections::HashSet<usize>,
    pub observed_dependencies: Vec<SpMocker>,
    pub unrecorded_dependencies: Vec<String>,
    pub unrecorded_dependency_details: Vec<UnrecordedDependencyDetail>,
    pub entry_observation: Option<SpMocker>,
}

pub struct ReplayObservations {
    pub observed_dependencies: Vec<SpMocker>,
    pub unrecorded_dependencies: Vec<String>,
    pub unrecorded_dependency_details: Vec<UnrecordedDependencyDetail>,
}

#[derive(Debug, Clone)]
struct Delivery {
    app_id: Option<String>,
    category: String,
    operation: String,
    decision: MockQueryDecision,
}

impl ActiveReplaySession {
    fn check_scope(&self, trace_id: &str, app: Option<&str>) -> Result<(), axum::http::StatusCode> {
        if self.expires <= std::time::Instant::now()
            || self.trace_id.as_deref().is_some_and(|tid| tid != trace_id)
            || app.is_some_and(|app| app != self.service_name.as_str())
        {
            return Err(axum::http::StatusCode::FORBIDDEN);
        }
        Ok(())
    }
}

#[derive(Default)]
struct ReplaySessionStoreInner {
    by_replay_id: DashMap<(WorkspaceId, String), ActiveReplaySession>,
}

/// Workspace-keyed active replay sessions shared across Axum route clones via `Arc`.
#[derive(Clone, Default)]
pub struct ReplaySessionStore {
    inner: Arc<ReplaySessionStoreInner>,
    signing_repo: Option<crate::repo::ArexRepository>,
}

pub struct RegisterReplaySessionInput<'a> {
    pub workspace_id: WorkspaceId,
    pub replay_id: String,
    pub trace_id: Option<&'a str>,
    pub service_name: ServiceName,
    pub case_id: String,
    pub stubs: Vec<MockStub>,
    pub policies: &'a [ReplayPolicy],
    pub ignore_dependencies: bool,
}

impl ReplaySessionStore {
    pub(crate) fn for_server(signing_repo: Option<crate::repo::ArexRepository>) -> Self {
        Self {
            signing_repo,
            ..Self::default()
        }
    }

    pub(crate) async fn sign_recorded_request(
        &self,
        workspace: WorkspaceId,
        rid: &str,
        tid: &str,
        app: &str,
    ) -> Result<Option<String>> {
        let Some(repo) = &self.signing_repo else {
            return Ok(None);
        };
        repo.replay_key(workspace)
            .await?
            .sign(rid, tid, app)
            .map(Some)
    }

    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_session(&self, input: RegisterReplaySessionInput<'_>) -> Result<()> {
        self.register_plan_session(input, &MockSettings::default(), "")
    }

    pub fn register_plan_session(
        &self,
        input: RegisterReplaySessionInput<'_>,
        settings: &MockSettings,
        operation_id: &str,
    ) -> Result<()> {
        let policy = settings.bind(operation_id, input.ignore_dependencies, input.policies)?;
        let key = (input.workspace_id, input.replay_id.clone());
        let now = std::time::Instant::now();
        self.inner
            .by_replay_id
            .retain(|_, session| session.expires > now);
        let dashmap::mapref::entry::Entry::Vacant(slot) = self.inner.by_replay_id.entry(key) else {
            bail!("conflicting replay binding");
        };
        slot.insert(ActiveReplaySession {
            workspace_id: input.workspace_id,
            replay_id: input.replay_id,
            trace_id: input.trace_id.map(str::to_string),
            service_name: input.service_name,
            case_id: input.case_id,
            stubs: input.stubs,
            policy,
            expires: now + std::time::Duration::from_secs(2 * 60 * 60),
            deliveries: HashMap::new(),
            audit: Vec::new(),
            disable_preload: false,
            consumed: Default::default(),
            observed_dependencies: Vec::new(),
            unrecorded_dependencies: Vec::new(),
            unrecorded_dependency_details: Vec::new(),
            entry_observation: None,
        });
        Ok(())
    }

    pub fn disable_preload_for_replay(&self, workspace_id: WorkspaceId, replay_id: &str) {
        if let Some(mut entry) = self
            .inner
            .by_replay_id
            .get_mut(&(workspace_id, replay_id.to_string()))
        {
            entry.disable_preload = true;
        }
    }

    pub fn contains_replay_session(&self, workspace_id: WorkspaceId, replay_id: &str) -> bool {
        self.inner
            .by_replay_id
            .contains_key(&(workspace_id, replay_id.to_string()))
    }

    pub fn probe(
        &self,
        workspace: WorkspaceId,
        call: &SpMocker,
    ) -> Result<bool, axum::http::StatusCode> {
        let rid = call
            .replay_id
            .as_ref()
            .ok_or(axum::http::StatusCode::BAD_REQUEST)?;
        let session = self
            .inner
            .by_replay_id
            .get(&(workspace, rid.clone()))
            .ok_or(axum::http::StatusCode::FORBIDDEN)?;
        session.check_scope(&call.trace_id, call.app_id.as_deref())?;
        Ok(call.category_type.entry_point || session.policy.intercept(call))
    }

    /// The agent sends the real outcome separately, using the backend-issued ID.
    pub fn report_real_call(
        &self,
        workspace: WorkspaceId,
        report: SpMocker,
    ) -> Result<(), axum::http::StatusCode> {
        use axum::http::StatusCode;
        let rid = report.replay_id.ok_or(StatusCode::BAD_REQUEST)?;
        let id = report
            .id
            .filter(|id| !id.is_empty())
            .ok_or(StatusCode::BAD_REQUEST)?;
        let mut active = self
            .inner
            .by_replay_id
            .get_mut(&(workspace, rid))
            .ok_or(StatusCode::FORBIDDEN)?;
        active.check_scope(&report.trace_id, report.app_id.as_deref())?;
        let call = active
            .observed_dependencies
            .iter_mut()
            .find(|obs| {
                obs.target_response
                    .attributes
                    .get("spRealCallId")
                    .and_then(Value::as_str)
                    == Some(id.as_str())
            })
            .ok_or(StatusCode::FORBIDDEN)?;
        let mut outcome = report.target_response;
        outcome
            .attributes
            .insert("spRealCallId".to_owned(), json!(id));
        if call.id.as_deref() == Some(&id) && call.target_response != outcome {
            return Err(StatusCode::CONFLICT);
        }
        call.id = Some(id);
        call.target_response = outcome;
        Ok(())
    }

    pub fn preload(
        &self,
        workspace: WorkspaceId,
        rid: &str,
        tid: &str,
        app: Option<&str>,
    ) -> Result<Vec<SpMocker>, axum::http::StatusCode> {
        let session = self
            .inner
            .by_replay_id
            .get(&(workspace, rid.to_owned()))
            .ok_or(axum::http::StatusCode::FORBIDDEN)?;
        session.check_scope(tid, app)?;
        if session.disable_preload {
            return Ok(Vec::new());
        }
        let mut result = Vec::new();
        for (index, stub) in session.stubs.iter().enumerate() {
            if session.consumed.contains(&index) {
                continue;
            }
            let mocker = SpMocker {
                id: Some(stub.id.clone()),
                category_type: lookup_mock_category(&stub.category).unwrap_or_else(|| {
                    CategoryType {
                        name: stub.category.clone(),
                        ..Default::default()
                    }
                }),
                replay_id: Some(rid.to_owned()),
                trace_id: tid.to_owned(),
                app_id: Some(session.service_name.as_str().to_owned()),
                operation_name: stub.operation_name.clone(),
                target_request: stub.target_request.clone(),
                target_response: stub.target_response.clone(),
                ..Default::default()
            };
            if session.policy.intercept(&mocker) {
                result.push(mocker);
            }
        }
        Ok(result)
    }

    /// Completing the application request freezes the comparison input, but
    /// late receipts and retries must still resolve against the original binding.
    pub fn snapshot_session(
        &self,
        workspace: WorkspaceId,
        rid: &str,
        tid: Option<&str>,
    ) -> Option<ReplayObservations> {
        let session = self.inner.by_replay_id.get(&(workspace, rid.to_owned()))?;
        session.check_scope(tid?, None).ok()?;
        Some(ReplayObservations {
            observed_dependencies: session.observed_dependencies.clone(),
            unrecorded_dependencies: session.unrecorded_dependencies.clone(),
            unrecorded_dependency_details: session.unrecorded_dependency_details.clone(),
        })
    }

    pub fn audit_nodes(&self, workspace: WorkspaceId, rid: &str, app: Option<&str>) -> Vec<Value> {
        self.inner
            .by_replay_id
            .get(&(workspace, rid.to_owned()))
            .filter(|s| {
                s.expires > std::time::Instant::now()
                    && app.is_none_or(|a| a == s.service_name.as_str())
            })
            .map(|s| s.audit.clone())
            .unwrap_or_default()
    }

    pub fn finish_session(
        &self,
        workspace_id: WorkspaceId,
        replay_id: &str,
        trace_id: Option<&str>,
    ) -> Option<ActiveReplaySession> {
        self.inner
            .by_replay_id
            .remove_if(&(workspace_id, replay_id.to_string()), |_, session| {
                trace_id.is_none() || session.trace_id.as_deref() == trace_id
            })
            .map(|(_, session)| session)
    }

    pub fn handle_query(
        &self,
        workspace_id: WorkspaceId,
        request: SpMocker,
        strategy: MockMatchStrategy,
    ) -> Option<MockQueryDecision> {
        self.handle_query_checked(workspace_id, request, strategy)
            .ok()
            .flatten()
    }

    pub fn handle_query_checked(
        &self,
        workspace_id: WorkspaceId,
        request: SpMocker,
        strategy: MockMatchStrategy,
    ) -> std::result::Result<Option<MockQueryDecision>, axum::http::StatusCode> {
        let req_service = request
            .app_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let req_replay_id = request
            .replay_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let Some(lookup_replay_id) = req_replay_id else {
            return Ok(None);
        };
        let Some(mut entry) = self
            .inner
            .by_replay_id
            .get_mut(&(workspace_id, lookup_replay_id.to_owned()))
        else {
            if self
                .inner
                .by_replay_id
                .iter()
                .any(|other| other.key().1 == lookup_replay_id && other.key().0 != workspace_id)
            {
                return Err(axum::http::StatusCode::FORBIDDEN);
            }
            return Ok(None);
        };

        entry.check_scope(&request.trace_id, req_service)?;
        // The mutable workspace/rid guard serializes retries with the first lookup.
        let Some(id) = request.target_request.attributes.get("spCallId") else {
            return Ok(Some(evaluate_mocker_against_session(
                &mut entry, request, strategy,
            )));
        };
        let id = id
            .as_str()
            .filter(|s| {
                (1..=64).contains(&s.len())
                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            .ok_or(axum::http::StatusCode::BAD_REQUEST)?;
        if let Some(delivery) = entry.deliveries.get(id) {
            if delivery.app_id != request.app_id
                || delivery.category != request.category_type.name
                || delivery.operation != request.operation_name
            {
                return Err(axum::http::StatusCode::BAD_REQUEST);
            }
            return Ok(Some(delivery.decision.clone()));
        }
        let decision = evaluate_mocker_against_session(&mut entry, request.clone(), strategy);
        entry.deliveries.insert(
            id.to_owned(),
            Delivery {
                app_id: request.app_id,
                category: request.category_type.name,
                operation: request.operation_name,
                decision: decision.clone(),
            },
        );
        Ok(Some(decision))
    }

    pub fn active_session_scope(&self, replay_id: &str) -> Option<(WorkspaceId, String)> {
        let trimmed = replay_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        self.inner
            .by_replay_id
            .iter()
            .find(|entry| entry.key().1 == trimmed)
            .map(|entry| {
                (
                    entry.key().0,
                    entry.value().service_name.as_str().to_string(),
                )
            })
    }
}

pub fn evaluate_mocker_against_session(
    session: &mut ActiveReplaySession,
    request: SpMocker,
    strategy: MockMatchStrategy,
) -> MockQueryDecision {
    if request.category_type.entry_point {
        session.entry_observation = Some(request.clone());
        return MockQueryDecision::EntryRecorded(request);
    }

    // The audit surface never carries the dependency's request or response body.
    let audit = |outcome: &str| {
        json!({
            "spanId": request.span_id.clone().filter(|id| !id.is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()[..16].to_owned()),
            "parentSpanId": request.parent_span_id,
            "categoryType": request.category_type.name,
            "operationName": request.operation_name,
            "outcome": outcome,
            "fallbackStrategy": (outcome == "FORCE_MOCK_MISS").then_some("FAIL")
        })
    };

    if !session.policy.intercept(&request) {
        session.audit.push(audit("SKIP_MOCK"));
        let real_call_id = request
            .target_request
            .attributes
            .get("spRealCallAware")
            .or_else(|| request.target_response.attributes.get("spRealCallAware"))
            .filter(|v| {
                v.as_str() == Some("1") || v.as_bool() == Some(true) || v.as_u64() == Some(1)
            })
            .map(|_| uuid::Uuid::new_v4().to_string());
        if let Some(id) = &real_call_id {
            let mut observed = request;
            observed.id = None;
            observed.target_response = TargetPayload::default();
            observed
                .target_response
                .attributes
                .insert("spRealCallId".into(), json!(id));
            session.observed_dependencies.push(observed);
        }
        return MockQueryDecision::SkipMock { real_call_id };
    }

    let req_norm_op =
        normalize_operation_for_category(&request.category_type.name, &request.operation_name);
    let sig = request_signature(
        &request.category_type.name,
        &req_norm_op,
        request.target_request.body.as_deref(),
    );
    // Strict matching cannot consume another call's row. Sequence prefers an exact
    // signature, then the first remaining row for the same operation.
    let mut fallback = None;
    let mut exact = None;
    for (index, stub) in session.stubs.iter().enumerate() {
        if session.consumed.contains(&index)
            || !stub
                .category
                .eq_ignore_ascii_case(&request.category_type.name)
        {
            continue;
        }
        let operation = normalize_operation_for_category(&stub.category, &stub.operation_name);
        if operation != req_norm_op {
            continue;
        }
        fallback.get_or_insert(index);
        if strategy == MockMatchStrategy::FuzzyOperation
            || request_signature(
                &stub.category,
                &operation,
                stub.target_request.body.as_deref(),
            ) == sig
        {
            exact = Some(index);
            break;
        }
    }
    let matched = exact
        .or_else(|| fallback.filter(|_| strategy != MockMatchStrategy::StrictSignature))
        .map(|index| {
            session.consumed.insert(index);
            &session.stubs[index]
        });

    let mut observed = request.clone();
    observed.target_response = TargetPayload::default();
    session.observed_dependencies.push(observed);

    match matched {
        Some(stub) => {
            session.audit.push(audit("HIT"));
            let mut reply = request;
            reply.id = Some(stub.id.clone());
            reply.target_response = stub.target_response.clone();
            MockQueryDecision::Hit(reply)
        }
        None => {
            session.audit.push(audit("FORCE_MOCK_MISS"));
            session.unrecorded_dependencies.push(format!(
                "{}:{}",
                request.category_type.name, request.operation_name
            ));
            session
                .unrecorded_dependency_details
                .push(UnrecordedDependencyDetail {
                    category: request.category_type.name,
                    operation_name: request.operation_name,
                    sequence: session.observed_dependencies.len() as u32,
                    target_request: request.target_request,
                });
            MockQueryDecision::Miss
        }
    }
}

/// Captured session routing and request policy never control a new recorded run.
pub fn strip_replay_headers(headers: &mut BTreeMap<String, String>) {
    headers.retain(
        |name, value| match name.trim().to_ascii_lowercase().as_str() {
            "x-sp-replay-sig"
            | "x-sp-replay-ts"
            | "x-sp-replay-nonce"
            | "x-sp-gateway-replay-sig"
            | "x-sp-gateway-replay-ts"
            | "x-sp-gateway-replay-nonce"
            | "sp-ignore-dependencies"
            | "x-sp-exclusion-operations"
            | "x-sp-inclusion-operations" => false,
            "baggage" => {
                *value = value
                    .split(',')
                    .map(str::trim)
                    .filter(|member| {
                        let key = member.split('=').next().unwrap_or_default().trim();
                        !member.is_empty()
                            && !url::form_urlencoded::parse(key.as_bytes())
                                .next()
                                .is_some_and(|(key, _)| key.eq_ignore_ascii_case("sp.session.id"))
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                !value.is_empty()
            }
            _ => true,
        },
    );
}

fn normalize_operation_for_category(category: &str, operation_name: &str) -> String {
    if category.eq_ignore_ascii_case("Database")
        || category.eq_ignore_ascii_case("MyBatis")
        || category.eq_ignore_ascii_case("Hibernate")
        || category.eq_ignore_ascii_case("Jooq")
    {
        canonicalize_sql_operation_name(operation_name)
    } else if category.eq_ignore_ascii_case("Redis") || category.eq_ignore_ascii_case("Redisson") {
        operation_name.trim().to_ascii_uppercase()
    } else if category.eq_ignore_ascii_case("HttpClient") {
        normalize_http_client_operation(operation_name)
    } else {
        operation_name.trim().to_string()
    }
}

fn normalize_http_client_operation(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some((first, rest)) = s.split_once(char::is_whitespace) {
        if matches!(
            first.to_ascii_uppercase().as_str(),
            "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS"
        ) {
            s = rest.trim();
        }
    }
    if let Some(after_scheme) = s
        .strip_prefix("http://")
        .or_else(|| s.strip_prefix("https://"))
    {
        s = match after_scheme.find('/') {
            Some(idx) => &after_scheme[idx..],
            None => "/",
        };
    }
    let without_query = s.split('?').next().unwrap_or(s).trim();
    if without_query.is_empty() {
        "/".to_string()
    } else {
        without_query.to_ascii_lowercase()
    }
}

fn request_signature(category: &str, operation_name: &str, body: Option<&str>) -> String {
    let normalized_body = body
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| canonicalize_payload_for_signature(category, operation_name, raw))
        .unwrap_or_default();
    let norm_op = normalize_operation_for_category(category, operation_name);
    let mut hasher = Sha256::new();
    hasher.update(category.to_ascii_lowercase().as_bytes());
    hasher.update(b"|");
    hasher.update(norm_op.as_bytes());
    hasher.update(b"|");
    hasher.update(normalized_body.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn canonicalize_payload_for_signature(
    category: &str,
    operation_name: &str,
    raw: &str,
) -> String {
    if category.eq_ignore_ascii_case("Database")
        || category.eq_ignore_ascii_case("MyBatis")
        || category.eq_ignore_ascii_case("Hibernate")
        || category.eq_ignore_ascii_case("Jooq")
    {
        return canonicalize_sql_text(raw);
    }
    if (category.eq_ignore_ascii_case("Redis") || category.eq_ignore_ascii_case("Redisson"))
        && is_order_free_redis_command(operation_name)
    {
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) {
            let mut sorted: Vec<String> = items
                .into_iter()
                .map(|v| match v {
                    Value::String(s) => s,
                    other => other.to_string(),
                })
                .collect();
            sorted.sort();
            if let Ok(serialized) = serde_json::to_string(&sorted) {
                return serialized;
            }
        }
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub fn is_order_free_redis_command(op: &str) -> bool {
    matches!(
        op.trim().to_ascii_uppercase().as_str(),
        "MGET" | "DEL" | "UNLINK" | "EXISTS" | "TOUCH" | "PFCOUNT" | "SUNION" | "SINTER" | "SDIFF"
    )
}

/// Normalize SQL statement text by stripping SQL comments, collapsing whitespace, and lowercasing
/// tokens outside single/double-quoted literals.
pub fn canonicalize_sql_text(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut last_space = true;

    while i < chars.len() {
        let ch = chars[i];
        if !in_single && !in_double {
            if ch == '-' && i + 1 < chars.len() && chars[i + 1] == '-' {
                i += 2;
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(chars.len());
                if !last_space {
                    out.push(' ');
                    last_space = true;
                }
                continue;
            }
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            out.push(ch);
            last_space = false;
            i += 1;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            out.push(ch);
            last_space = false;
            i += 1;
            continue;
        }
        if in_single || in_double {
            out.push(ch);
            last_space = false;
        } else if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else if matches!(ch, ',' | '(' | ')' | '=') {
            if out.ends_with(' ') {
                out.pop();
            }
            out.push(ch);
            last_space = true;
        } else {
            out.push(ch.to_ascii_lowercase());
            last_space = false;
        }
        i += 1;
    }
    out.trim().trim_end_matches(';').trim().to_string()
}

pub fn canonicalize_sql_operation_name(op: &str) -> String {
    let parts: Vec<&str> = op.trim().split('@').collect();
    if parts.len() == 4 {
        let mut tables: Vec<String> = parts[1]
            .split(',')
            .map(|t| t.trim().to_ascii_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        tables.sort();
        tables.dedup();
        format!(
            "{}@{}@{}@{}",
            parts[0].trim().to_ascii_lowercase(),
            tables.join(","),
            parts[2].trim().to_ascii_lowercase(),
            parts[3].trim().to_ascii_lowercase()
        )
    } else {
        op.trim().to_ascii_lowercase()
    }
}

/// Compute 32-bit wrapping FNV-1a JSON path multiset (`EigenMap` wire parity with Java `JsonEigenUtils`).
pub fn compute_eigen_map(value: &Value) -> BTreeMap<i32, i64> {
    let mut out = BTreeMap::new();
    collect_eigen_paths(value, "", &mut out);
    out
}

fn collect_eigen_paths(value: &Value, prefix: &str, out: &mut BTreeMap<i32, i64>) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let next = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                collect_eigen_paths(v, &next, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_eigen_paths(item, prefix, out);
            }
        }
        _ => {
            let leaf = format!("{prefix}={value}");
            let h = fnv1a_i32(leaf.as_bytes());
            *out.entry(h).or_insert(0) += 1;
        }
    }
}

pub fn fnv1a_i32(bytes: &[u8]) -> i32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash as i32
}

pub struct PromoteTraceInput {
    pub workspace_id: WorkspaceId,
    pub case_id: String,
    pub trace_id: String,
    pub title: String,
    pub description: String,
    pub labels: Vec<String>,
    pub suite_name: Option<String>,
    pub service_override: Option<ServiceName>,
}

/// Coalesce OBI `http_body` child spans using the centralized `softprobe.telemetry.v1` payload
/// resolver while preserving canonical plaintext strings opaquely and honoring 4-way suppression
/// and omission precedence (§2, §5.3.4, G12).
pub fn prepare_trace_spans_for_promotion(spans: Vec<Value>) -> Vec<Value> {
    resolve_and_coalesce_http_body_spans(spans)
}

fn normalized_span_kind(
    span: &Value,
    attrs: Option<&serde_json::Map<String, Value>>,
) -> &'static str {
    let candidate = span
        .get("span_kind")
        .or_else(|| attrs.and_then(|m| m.get("sp_span_kind")));
    match candidate {
        Some(Value::Number(n)) => match n.as_u64() {
            Some(2) => "SERVER",
            Some(3) => "CLIENT",
            Some(4) => "PRODUCER",
            Some(5) => "CONSUMER",
            Some(1) => "INTERNAL",
            _ => "",
        },
        Some(Value::String(s)) => {
            let upper = s.trim().to_ascii_uppercase();
            match upper.strip_prefix("SPAN_KIND_").unwrap_or(&upper) {
                "SERVER" | "2" => "SERVER",
                "CLIENT" | "3" => "CLIENT",
                "PRODUCER" | "4" => "PRODUCER",
                "CONSUMER" | "5" => "CONSUMER",
                "INTERNAL" | "1" => "INTERNAL",
                _ => "",
            }
        }
        _ => "",
    }
}

fn path_from_url_or_attr(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        let mut path = parsed.path().to_string();
        if let Some(q) = parsed.query() {
            path.push('?');
            path.push_str(q);
        }
        return Some(path);
    }
    Some(trimmed.to_string())
}

/// Convert `thelake` trace span objects into a curated `TestCase` (`source = Pinned`).
pub fn promote_trace_spans_to_test_case(
    input: PromoteTraceInput,
    spans: &[Value],
) -> Result<TestCase> {
    if spans.is_empty() {
        bail!("trace {} contains no spans to promote", input.trace_id);
    }

    let mut ordered_spans: Vec<&Value> = spans.iter().collect();
    ordered_spans.sort_by(|a, b| {
        let ta = a.get("start_time").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("start_time").and_then(Value::as_str).unwrap_or("");
        ta.cmp(tb)
    });

    let mut entry_capture: Option<EntryCapture> = None;
    let mut detected_service: Option<String> = None;
    let mut detected_session: Option<String> = None;
    let mut mocks: Vec<MockStub> = Vec::new();

    for (idx, span) in ordered_spans.iter().copied().enumerate() {
        if detected_session.is_none() {
            detected_session = span
                .get("session_id")
                .and_then(Value::as_str)
                .and_then(crate::payload_resolver::validate_raw_session_id)
                .map(str::to_string);
        }
        let attrs = span.get("attributes").and_then(Value::as_object);
        let res_attrs = span.get("resource_attributes").and_then(Value::as_object);

        let span_service = span
            .get("app_id")
            .and_then(Value::as_str)
            .or_else(|| span.get("service_name").and_then(Value::as_str))
            .or_else(|| {
                res_attrs
                    .and_then(|m| m.get("service.name"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let sp_category = attrs
            .and_then(|m| m.get("sp_category_type"))
            .and_then(Value::as_str);
        let span_kind = normalized_span_kind(span, attrs);

        let is_entry = sp_category
            .and_then(lookup_mock_category)
            .is_some_and(|c| c.entry_point)
            || (entry_capture.is_none() && span_kind == "SERVER");

        if is_entry && entry_capture.is_none() {
            if let Some(svc) = span_service {
                detected_service = Some(svc.to_string());
            }
            entry_capture = Some(extract_entry_capture(span, attrs));
            continue;
        }

        if let Some(stub) = extract_mock_stub(span, attrs, idx as u32 + 1) {
            mocks.push(stub);
        }
    }

    let first_span = ordered_spans[0];
    let entry = entry_capture.unwrap_or_else(|| {
        extract_entry_capture(
            first_span,
            first_span.get("attributes").and_then(Value::as_object),
        )
    });
    let service_name = match input.service_override {
        Some(svc) => svc,
        None => {
            let raw = detected_service
                .or_else(|| {
                    first_span
                        .get("app_id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .or_else(|| {
                    first_span
                        .get("service_name")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .or_else(|| {
                    first_span
                        .get("resource_attributes")
                        .and_then(Value::as_object)
                        .and_then(|m| m.get("service.name"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "unknown-service".to_string());
            ServiceName::parse(raw).map_err(|e| anyhow!(e))?
        }
    };

    let operation_name = Some(format!("{} {}", entry.method, entry.path));
    let now = Utc::now();
    Ok(TestCase {
        workspace_id: input.workspace_id,
        id: input.case_id,
        service_name,
        operation_name,
        title: input.title,
        description: input.description,
        labels: input.labels,
        suite_name: input.suite_name,
        source: TestCaseSource::Pinned,
        source_trace_id: Some(input.trace_id),
        source_session_id: detected_session,
        environment: Some(0),
        version: None,
        payload: TestCasePayload { entry, mocks },
        created_at: now,
        updated_at: now,
    })
}

fn extract_entry_capture(
    span: &Value,
    attrs: Option<&serde_json::Map<String, Value>>,
) -> EntryCapture {
    let resolved = resolve_span_payloads(span);
    let sp_req = attrs
        .and_then(|m| m.get("sp_target_request_json"))
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str::<TargetPayload>(s).ok());
    let sp_resp = attrs
        .and_then(|m| m.get("sp_target_response_json"))
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str::<TargetPayload>(s).ok());

    let method = span
        .get("http_request_method")
        .and_then(Value::as_str)
        .or_else(|| {
            attrs
                .and_then(|m| m.get("http.request.method"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("http.method"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            sp_req
                .as_ref()
                .and_then(|r| r.attributes.get("HttpMethod"))
                .and_then(Value::as_str)
        })
        .unwrap_or("GET")
        .to_string();

    let path = span
        .get("http_request_path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            attrs
                .and_then(|m| m.get("url.path"))
                .and_then(Value::as_str)
                .map(|p| {
                    match attrs
                        .and_then(|m| m.get("url.query"))
                        .and_then(Value::as_str)
                    {
                        Some(q) if !q.is_empty() && !p.contains('?') => format!("{p}?{q}"),
                        _ => p.to_string(),
                    }
                })
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("http.target"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("url.full").or_else(|| m.get("http.url")))
                .and_then(Value::as_str)
                .and_then(path_from_url_or_attr)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("http.route"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            sp_req
                .as_ref()
                .and_then(|r| r.attributes.get("RequestPath"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("sp_operation_name"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "/".to_string());

    // §2 & §5.3.4: CanonicalEvent & PhysicalColumn plaintext strings are STRICTLY OPAQUE.
    // Legacy Base64 Servlet decoding is permitted ONLY on LegacyMockerTarget!
    let category = attrs
        .and_then(|m| m.get("sp_category_type"))
        .and_then(Value::as_str);
    let request_body = match (&resolved.request_body.value, resolved.request_body.source) {
        (Some(raw), PayloadSourceKind::LegacyMockerTarget)
            if category.is_none_or(|c| c == "Servlet") =>
        {
            Some(crate::otlp_bridge::decode_servlet_request_body_for_replay(
                raw,
            ))
        }
        (Some(raw), _) => Some(raw.clone()),
        (None, _) => None,
    };

    let mut headers = filter_headers_for_replay_entry(&resolved.request_headers_map);
    if !resolved.request_headers.state.is_suppressed_or_omitted() {
        if let Some(ref b) = request_body {
            let tb = b.trim();
            if (tb.starts_with('{') || tb.starts_with('[')) && !headers.contains_key("content-type")
            {
                headers.insert("content-type".to_string(), "application/json".to_string());
            }
        }
    }

    let recorded_status = span
        .get("http_response_status_code")
        .and_then(Value::as_u64)
        .or_else(|| {
            attrs
                .and_then(|m| {
                    m.get("http.response.status_code")
                        .or_else(|| m.get("http.status_code"))
                })
                .and_then(|v| {
                    v.as_u64()
                        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                })
        })
        .or_else(|| {
            sp_resp.as_ref().and_then(|r| {
                r.attributes
                    .get("httpStatus")
                    .or_else(|| r.attributes.get("HttpStatus"))
                    .or_else(|| r.attributes.get("statusCode"))
                    .or_else(|| r.attributes.get("Status"))
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
            })
        })
        .map(|code| code as u16)
        .unwrap_or(200);

    let recorded_body = resolved.response_body.value.clone();
    let recorded_headers = filter_headers_for_replay_entry(&resolved.response_headers_map);

    let segment_id = attrs
        .and_then(|m| m.get("sp_segment_id"))
        .and_then(Value::as_str)
        .or_else(|| span.get("span_id").and_then(Value::as_str))
        .map(str::to_string);

    let payload_capture = if resolved.is_http_lossless() {
        None
    } else {
        Some(resolved.http_capture_meta())
    };

    EntryCapture {
        agent: category
            .filter(|category| *category != "Servlet")
            .map(|category| {
                crate::domain::AgentEntry::from_target(category, &sp_req.unwrap_or_default())
            }),
        method,
        path,
        headers,
        request_body,
        recorded_status,
        recorded_headers,
        recorded_body,
        segment_id,
        payload_capture,
    }
}

fn sync_legacy_target_headers(
    target: &mut TargetPayload,
    resolved_headers: &crate::payload_resolver::ResolvedPayloadField,
    resolved_headers_map: &BTreeMap<String, String>,
) {
    if resolved_headers.state.is_suppressed_or_omitted() {
        target.attributes.remove("Headers");
        target.attributes.remove("headers");
        return;
    }
    if resolved_headers.value.is_some() {
        if !resolved_headers_map.is_empty() {
            target.attributes.insert(
                "Headers".to_string(),
                serde_json::to_value(resolved_headers_map).unwrap_or_else(|_| json!({})),
            );
            target.attributes.remove("headers");
        } else if resolved_headers.source != PayloadSourceKind::LegacyMockerTarget {
            target.attributes.insert("Headers".to_string(), json!({}));
            target.attributes.remove("headers");
        }
    }
}

fn extract_mock_stub(
    span: &Value,
    attrs: Option<&serde_json::Map<String, Value>>,
    sequence: u32,
) -> Option<MockStub> {
    let sp_category = attrs
        .and_then(|m| m.get("sp_category_type"))
        .and_then(Value::as_str);
    let span_kind = normalized_span_kind(span, attrs);

    if sp_category.is_none() && span_kind != "CLIENT" {
        return None;
    }

    let resolved = resolve_span_payloads(span);
    let category = sp_category.map(str::to_string).unwrap_or_else(|| {
        if attrs.is_some_and(|m| m.contains_key("db.system.name") || m.contains_key("db.system")) {
            let db_sys = attrs
                .and_then(|m| m.get("db.system.name").or_else(|| m.get("db.system")))
                .and_then(Value::as_str)
                .unwrap_or("");
            if db_sys.eq_ignore_ascii_case("redis") {
                "Redis".to_string()
            } else {
                "Database".to_string()
            }
        } else {
            "HttpClient".to_string()
        }
    });
    let operation_name = attrs
        .and_then(|m| m.get("sp_operation_name"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            span.get("http_request_path")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("url.path").or_else(|| m.get("http.target")))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            attrs
                .and_then(|m| m.get("url.full").or_else(|| m.get("http.url")))
                .and_then(Value::as_str)
                .and_then(path_from_url_or_attr)
        })
        .or_else(|| span.get("name").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string());

    let use_legacy_req_target = resolved.request_body.source
        == PayloadSourceKind::LegacyMockerTarget
        && !resolved.request_body.state.is_suppressed_or_omitted();
    let mut target_request = if use_legacy_req_target {
        attrs
            .and_then(|m| m.get("sp_target_request_json"))
            .and_then(Value::as_str)
            .and_then(|s| serde_json::from_str::<TargetPayload>(s).ok())
    } else {
        None
    }
    .unwrap_or_else(|| {
        let mut req_attrs = BTreeMap::new();
        if let Some(method) = span
            .get("http_request_method")
            .and_then(Value::as_str)
            .or_else(|| {
                attrs
                    .and_then(|m| {
                        m.get("http.request.method")
                            .or_else(|| m.get("http.method"))
                    })
                    .and_then(Value::as_str)
            })
        {
            req_attrs.insert("HttpMethod".to_string(), json!(method));
        }
        if !resolved.request_headers_map.is_empty() {
            req_attrs.insert(
                "Headers".to_string(),
                serde_json::to_value(&resolved.request_headers_map).unwrap_or_else(|_| json!({})),
            );
        }
        let body = resolved.request_body.value.clone().or_else(|| {
            if !resolved.request_body.state.is_suppressed_or_omitted() {
                resolved
                    .db_query
                    .value
                    .clone()
                    .or_else(|| resolved.rpc_request_body.value.clone())
            } else {
                None
            }
        });
        TargetPayload {
            body,
            attributes: req_attrs,
            payload_type: Some("java.lang.String".to_string()),
        }
    });
    sync_legacy_target_headers(
        &mut target_request,
        &resolved.request_headers,
        &resolved.request_headers_map,
    );

    let use_legacy_resp_target = resolved.response_body.source
        == PayloadSourceKind::LegacyMockerTarget
        && !resolved.response_body.state.is_suppressed_or_omitted();
    let mut target_response = if use_legacy_resp_target {
        attrs
            .and_then(|m| m.get("sp_target_response_json"))
            .and_then(Value::as_str)
            .and_then(|s| serde_json::from_str::<TargetPayload>(s).ok())
    } else {
        None
    }
    .unwrap_or_else(|| {
        let mut resp_attrs = BTreeMap::new();
        if let Some(status) = span
            .get("http_response_status_code")
            .and_then(Value::as_u64)
            .or_else(|| {
                attrs
                    .and_then(|m| {
                        m.get("http.response.status_code")
                            .or_else(|| m.get("http.status_code"))
                    })
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
            })
        {
            resp_attrs.insert("httpStatus".to_string(), json!(status));
        }
        if !resolved.response_headers_map.is_empty() {
            resp_attrs.insert(
                "Headers".to_string(),
                serde_json::to_value(&resolved.response_headers_map).unwrap_or_else(|_| json!({})),
            );
        }
        let body = resolved.response_body.value.clone().or_else(|| {
            if !resolved.response_body.state.is_suppressed_or_omitted() {
                resolved.rpc_response_body.value.clone()
            } else {
                None
            }
        });
        TargetPayload {
            body,
            attributes: resp_attrs,
            payload_type: Some("java.lang.String".to_string()),
        }
    });
    sync_legacy_target_headers(
        &mut target_response,
        &resolved.response_headers,
        &resolved.response_headers_map,
    );

    let stub_id = span
        .get("span_id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("stub-{sequence}"));

    let payload_capture = if resolved.is_http_lossless() {
        None
    } else {
        Some(resolved.http_capture_meta())
    };

    Some(MockStub {
        id: stub_id,
        category,
        operation_name,
        sequence,
        target_request,
        target_response,
        payload_capture,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[test]
    fn sequence_and_strict_matching_stay_workspace_isolated_with_zstd_roundtrip() {
        let store = ReplaySessionStore::new();
        let ws_a = WorkspaceId::from_str("11111111-1111-4111-8111-111111111111").unwrap();
        let ws_b = WorkspaceId::from_str("22222222-2222-4222-8222-222222222222").unwrap();
        let svc = ServiceName::parse("travel-ota").unwrap();

        let stubs_a = vec![
            MockStub {
                id: "s1".to_string(),
                category: "HttpClient".to_string(),
                operation_name: "/ndc/airShopping".to_string(),
                sequence: 1,
                target_request: TargetPayload {
                    body: Some(r#"{"leg":1}"#.to_string()),
                    ..Default::default()
                },
                target_response: TargetPayload {
                    body: Some(r#"{"offer":"WS-A-1"}"#.to_string()),
                    ..Default::default()
                },
                payload_capture: None,
            },
            MockStub {
                id: "s2".to_string(),
                category: "HttpClient".to_string(),
                operation_name: "/ndc/airShopping".to_string(),
                sequence: 2,
                target_request: TargetPayload {
                    body: Some(r#"{"leg":1}"#.to_string()),
                    ..Default::default()
                },
                target_response: TargetPayload {
                    body: Some(r#"{"offer":"WS-A-2"}"#.to_string()),
                    ..Default::default()
                },
                payload_capture: None,
            },
        ];
        let stubs_b = vec![MockStub {
            id: "b1".to_string(),
            category: "HttpClient".to_string(),
            operation_name: "/ndc/airShopping".to_string(),
            sequence: 1,
            target_request: TargetPayload {
                body: Some(r#"{"leg":1}"#.to_string()),
                ..Default::default()
            },
            target_response: TargetPayload {
                body: Some(r#"{"offer":"WS-B-ONLY"}"#.to_string()),
                ..Default::default()
            },
            payload_capture: None,
        }];

        store
            .register_session(RegisterReplaySessionInput {
                workspace_id: ws_a,
                replay_id: "shared-replay-id".to_string(),
                trace_id: Some("shared-trace-id"),
                service_name: svc.clone(),
                case_id: "case-1".to_string(),
                stubs: stubs_a,
                policies: &[],
                ignore_dependencies: false,
            })
            .unwrap();
        store
            .register_session(RegisterReplaySessionInput {
                workspace_id: ws_b,
                replay_id: "shared-replay-id".to_string(),
                trace_id: Some("shared-trace-id"),
                service_name: svc,
                case_id: "case-1".to_string(),
                stubs: stubs_b,
                policies: &[],
                ignore_dependencies: false,
            })
            .unwrap();

        let query = SpMocker {
            category_type: CategoryType {
                name: "HttpClient".to_string(),
                entry_point: false,
                skip_comparison: false,
            },
            trace_id: "shared-trace-id".to_string(),
            replay_id: Some("shared-replay-id".to_string()),
            operation_name: "/ndc/airShopping".to_string(),
            target_request: TargetPayload {
                body: Some(r#"{"leg": 1}"#.to_string()),
                ..Default::default()
            },
            ..Default::default()
        };

        let compressed = encode_zstd_json(&query).unwrap();
        let decoded = decode_mocker_request(&compressed, MAX_MOCKER_DECOMPRESSED_BYTES).unwrap();

        let hit_a1 = store
            .handle_query(ws_a, decoded.clone(), MockMatchStrategy::Sequence)
            .unwrap();
        let hit_a2 = store
            .handle_query(ws_a, decoded.clone(), MockMatchStrategy::Sequence)
            .unwrap();
        let hit_b1 = store
            .handle_query(ws_b, decoded, MockMatchStrategy::Sequence)
            .unwrap();

        match hit_a1 {
            MockQueryDecision::Hit(m) => {
                assert_eq!(
                    m.target_response.body.as_deref(),
                    Some(r#"{"offer":"WS-A-1"}"#)
                )
            }
            other => panic!("expected Hit, got {other:?}"),
        }
        match hit_a2 {
            MockQueryDecision::Hit(m) => {
                assert_eq!(
                    m.target_response.body.as_deref(),
                    Some(r#"{"offer":"WS-A-2"}"#)
                )
            }
            other => panic!("expected Hit, got {other:?}"),
        }
        match hit_b1 {
            MockQueryDecision::Hit(m) => {
                assert_eq!(
                    m.target_response.body.as_deref(),
                    Some(r#"{"offer":"WS-B-ONLY"}"#)
                )
            }
            other => panic!("expected Hit, got {other:?}"),
        }
    }

    #[test]
    fn sql_normalization_redis_order_free_and_eigen_map_match_strict_signatures() {
        let store = ReplaySessionStore::new();
        let ws = WorkspaceId::from_str("11111111-1111-4111-8111-111111111111").unwrap();
        let svc = ServiceName::parse("travel-ota").unwrap();

        store
            .register_session(RegisterReplaySessionInput {
                workspace_id: ws,
                replay_id: "rpl-norm".to_string(),
                trace_id: Some("trace-norm"),
                service_name: svc,
                case_id: "case-norm".to_string(),
                stubs: vec![
                MockStub {
                    id: "sql-1".to_string(),
                    category: "Database".to_string(),
                    operation_name: "ota_db@orders,flight_inventory@Select@query".to_string(),
                    sequence: 1,
                    target_request: TargetPayload {
                        body: Some(
                            "SELECT id, seats FROM orders WHERE id = 'ORD-1' -- trailing comment"
                                .to_string(),
                        ),
                        ..Default::default()
                    },
                    target_response: TargetPayload {
                        body: Some(r#"[{"id":"ORD-1","seats":2}]"#.to_string()),
                        ..Default::default()
                    },
                    payload_capture: None,
                },
                MockStub {
                    id: "redis-1".to_string(),
                    category: "Redis".to_string(),
                    operation_name: "MGET".to_string(),
                    sequence: 2,
                    target_request: TargetPayload {
                        body: Some(r#"["fare:MU5101","fare:MU5102"]"#.to_string()),
                        ..Default::default()
                    },
                    target_response: TargetPayload {
                        body: Some(r#"["1200","950"]"#.to_string()),
                        ..Default::default()
                    },
                    payload_capture: None,
                },
            ],
                policies: &[],
                ignore_dependencies: false,
            })
            .unwrap();

        let sql_hit = store
            .handle_query(
                ws,
                SpMocker {
                    category_type: CategoryType {
                        name: "Database".to_string(),
                        entry_point: false,
                        skip_comparison: false,
                    },
                    trace_id: "trace-norm".to_string(),
                    replay_id: Some("rpl-norm".to_string()),
                    operation_name: "ota_db@flight_inventory,orders@SELECT@query".to_string(),
                    target_request: TargetPayload {
                        body: Some(
                            "/* hint */ select  id , seats  from  orders where id='ORD-1';"
                                .to_string(),
                        ),
                        ..Default::default()
                    },
                    ..Default::default()
                },
                MockMatchStrategy::StrictSignature,
            )
            .unwrap();
        assert!(matches!(sql_hit, MockQueryDecision::Hit(_)));

        let redis_hit = store
            .handle_query(
                ws,
                SpMocker {
                    category_type: CategoryType {
                        name: "Redis".to_string(),
                        entry_point: false,
                        skip_comparison: true,
                    },
                    trace_id: "trace-norm".to_string(),
                    replay_id: Some("rpl-norm".to_string()),
                    operation_name: "MGET".to_string(),
                    target_request: TargetPayload {
                        body: Some(r#"["fare:MU5102", "fare:MU5101"]"#.to_string()),
                        ..Default::default()
                    },
                    ..Default::default()
                },
                MockMatchStrategy::StrictSignature,
            )
            .unwrap();
        assert!(matches!(redis_hit, MockQueryDecision::Hit(_)));

        let eigen = compute_eigen_map(&json!({"a": {"x": 1}, "b": [true, true]}));
        assert_eq!(eigen.values().sum::<i64>(), 3);
    }

    #[test]
    fn g12_canonical_http_event_trace_promotes_headers_bodies_and_opaque_literals() {
        let trace_spans = vec![
            json!({
                "span_id": "1111111111111111",
                "name": "POST /api/opaque",
                "span_kind": "SERVER",
                "attributes": {
                    "http.request.method": "POST",
                    "url.path": "/api/opaque",
                    "http.response.status_code": 200
                },
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "http.request.body": "SGVsbG8=",
                            "http.request.headers": "{\"Content-Type\":\"text/plain\",\"X-Req\":\"one\"}"
                        }
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.body": "  sp.json:hello  ",
                            "http.response.headers": "{\"Content-Type\":\"text/plain\",\"X-Resp\":\"two\"}"
                        }
                    }
                ]
            }),
            json!({
                "span_id": "2222222222222222",
                "parent_span_id": "1111111111111111",
                "name": "POST https://downstream.internal/check",
                "span_kind": "CLIENT",
                "attributes": {
                    "http.request.method": "POST",
                    "url.full": "https://downstream.internal/check",
                    "http.response.status_code": 201
                },
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "http.request.body": "sp-json:hello",
                            "http.request.headers": "{\"X-Trace\":\"abc\"}"
                        }
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.body": "",
                            "http.response.headers": "{\"X-Downstream\":\"ok\"}"
                        }
                    }
                ]
            }),
        ];

        let prepared = prepare_trace_spans_for_promotion(trace_spans);
        assert_eq!(prepared.len(), 2);

        let entry = extract_entry_capture(
            &prepared[0],
            prepared[0].get("attributes").and_then(Value::as_object),
        );
        assert_eq!(entry.request_body.as_deref(), Some("SGVsbG8="));
        assert_eq!(entry.recorded_body.as_deref(), Some("  sp.json:hello  "));
        assert_eq!(
            entry.headers.get("content-type").map(String::as_str),
            Some("text/plain")
        );
        assert_eq!(entry.headers.get("x-req").map(String::as_str), Some("one"));
        assert_eq!(
            entry.recorded_headers.get("x-resp").map(String::as_str),
            Some("two")
        );
        assert!(
            entry.payload_capture.is_none(),
            "lossless canonical capture should not mark payload_capture warning"
        );

        let stub = extract_mock_stub(
            &prepared[1],
            prepared[1].get("attributes").and_then(Value::as_object),
            1,
        )
        .expect("outbound HTTP client mock stub");
        assert_eq!(stub.category, "HttpClient");
        assert_eq!(stub.target_request.body.as_deref(), Some("sp-json:hello"));
        assert_eq!(stub.target_response.body.as_deref(), Some(""));
        assert_eq!(
            stub.target_request
                .attributes
                .get("Headers")
                .and_then(|v| v.get("x-trace"))
                .and_then(Value::as_str),
            Some("abc")
        );
        assert_eq!(
            stub.target_response
                .attributes
                .get("Headers")
                .and_then(|v| v.get("x-downstream"))
                .and_then(Value::as_str),
            Some("ok")
        );
    }

    #[test]
    fn g12_four_way_suppression_omission_and_imperfect_capture_metadata() {
        // Case A: binary omitted request body + budget_exceeded response headers + helper leak + sp_target leak
        let spans = vec![
            json!({
                "span_id": "aaaa111111111111",
                "name": "POST /upload",
                "span_kind": "SERVER",
                "attributes": {
                    "http.request.method": "POST",
                    "url.path": "/upload",
                    "http.response.status_code": 200,
                    "http.request.body": "ATTR_LEAK_MUST_BE_BLOCKED",
                    "sp_target_request_json": "{\"body\":\"TARGET_LEAK\"}",
                    "http.response.headers": "{\"x-leak\":\"blocked\"}"
                },
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "payload.omitted_reason": "binary",
                            "http.request.headers": "{\"content-type\":\"application/octet-stream\"}"
                        }
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.body": "{\"ok\":true}",
                            "payload.headers.omitted_reason": "budget_exceeded",
                            "payload.truncated": true
                        }
                    }
                ]
            }),
            json!({
                "span_id": "bbbb222222222222",
                "parent_span_id": "aaaa111111111111",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "attributes": {
                    "http.request.body.content": "HELPER_LEAK_MUST_BE_BLOCKED",
                    "http.response.headers": "{\"x-helper-leak\":\"blocked\"}"
                }
            }),
        ];

        let prepared = prepare_trace_spans_for_promotion(spans);
        assert_eq!(prepared.len(), 1);
        let entry = extract_entry_capture(
            &prepared[0],
            prepared[0].get("attributes").and_then(Value::as_object),
        );
        assert_eq!(entry.request_body, None);
        assert_eq!(
            entry.headers.get("content-type").map(String::as_str),
            Some("application/octet-stream")
        );
        assert_eq!(entry.recorded_body.as_deref(), Some("{\"ok\":true}"));
        assert!(entry.recorded_headers.is_empty());
        let meta = entry
            .payload_capture
            .expect("omitted/truncated capture must emit payload_capture metadata");
        assert!(
            !meta.lossless,
            "omitted/truncated capture must NEVER impersonate a lossless replay case"
        );
        assert_eq!(
            meta.request_body,
            crate::payload_resolver::PayloadFieldState::Omitted {
                reason: "binary".to_string()
            }
        );
        assert_eq!(
            meta.response_body,
            crate::payload_resolver::PayloadFieldState::Truncated
        );
        assert_eq!(
            meta.response_headers,
            crate::payload_resolver::PayloadFieldState::Omitted {
                reason: "budget_exceeded".to_string()
            }
        );

        // Case B: payload.capture=policy_suppressed suppresses ALL 4 fields (bodies AND headers, §4.1.A)
        let suppressed_span = json!({
            "span_id": "cccc333333333333",
            "name": "POST /secret",
            "span_kind": "SERVER",
            "attributes": {
                "http.request.method": "POST",
                "url.path": "/secret",
                "http.response.status_code": 200,
                "payload.capture": "policy_suppressed",
                "sp.http.request.body": "SECRET_ATTR",
                "http.request.headers": "{\"authorization\":\"Bearer secret\"}"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "SECRET_EVENT",
                        "http.request.headers": "{\"authorization\":\"Bearer event-secret\"}"
                    }
                }
            ]
        });
        let suppressed_entry = extract_entry_capture(
            &suppressed_span,
            suppressed_span.get("attributes").and_then(Value::as_object),
        );
        assert_eq!(suppressed_entry.request_body, None);
        assert_eq!(suppressed_entry.recorded_body, None);
        assert!(suppressed_entry.headers.is_empty());
        assert!(suppressed_entry.recorded_headers.is_empty());
        let smeta = suppressed_entry
            .payload_capture
            .expect("suppressed capture metadata");
        assert!(!smeta.lossless);
        assert_eq!(
            smeta.request_body,
            crate::payload_resolver::PayloadFieldState::PolicySuppressed
        );
        assert_eq!(
            smeta.request_headers,
            crate::payload_resolver::PayloadFieldState::PolicySuppressed
        );

        // Case C: payload.headers.capture=disabled suppresses ONLY headers while preserving canonical body
        let headers_disabled_span = json!({
            "span_id": "dddd444444444444",
            "name": "POST /no-headers",
            "span_kind": "SERVER",
            "attributes": {
                "http.request.method": "POST",
                "url.path": "/no-headers",
                "http.response.status_code": 200,
                "payload.headers.capture": "disabled",
                "http.request.headers": "{\"authorization\":\"Bearer secret\"}"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "{\"keep\":\"me\"}",
                        "http.request.headers": "{\"x-blocked\":\"nope\"}"
                    }
                }
            ]
        });
        let hd_entry = extract_entry_capture(
            &headers_disabled_span,
            headers_disabled_span
                .get("attributes")
                .and_then(Value::as_object),
        );
        assert_eq!(hd_entry.request_body.as_deref(), Some("{\"keep\":\"me\"}"));
        assert!(hd_entry.headers.is_empty());
        let hd_meta = hd_entry.payload_capture.expect("headers disabled metadata");
        assert!(!hd_meta.lossless);
        assert_eq!(
            hd_meta.request_body,
            crate::payload_resolver::PayloadFieldState::Present
        );
        assert_eq!(
            hd_meta.request_headers,
            crate::payload_resolver::PayloadFieldState::Disabled
        );
    }

    #[test]
    fn prepare_then_promote_preserves_legacy_target_provenance_kv_array_omission_and_raw_session_id(
    ) {
        use base64::Engine as _;

        // 1) Legacy Servlet entry (base64 sp_target_request_json) + legacy outbound client mock
        //    with custom payload_type & attributes + invalid padded session_id (" session+1 ")
        let b64_req = base64::engine::general_purpose::STANDARD.encode(r#"{"order":42}"#);
        let legacy_spans = vec![
            json!({
                "span_id": "1111111111111111",
                "name": "POST /legacy-orders",
                "start_time": "2026-12-20T00:00:00Z",
                "session_id": " session+1 ",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "Servlet",
                    "http.request.method": "POST",
                    "url.path": "/legacy-orders",
                    "sp_target_request_json": json!({
                        "body": b64_req,
                        "attributes": { "HttpMethod": "POST", "RequestPath": "/legacy-orders" },
                        "type": "java.lang.String"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "{\"created\":true}",
                        "attributes": { "httpStatus": 201 },
                        "type": "com.example.OrderResp"
                    }).to_string()
                }
            }),
            json!({
                "span_id": "2222222222222222",
                "name": "POST /downstream",
                "start_time": "2026-12-20T00:00:01Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST https://pay.internal/charge",
                    "sp_target_request_json": json!({
                        "body": "{\"amt\":42}",
                        "attributes": { "CustomReqAttr": "keep-req" },
                        "type": "com.example.ChargeReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "{\"paid\":true}",
                        "attributes": { "CustomRespAttr": "keep-resp", "httpStatus": 200 },
                        "type": "com.example.ChargeResp"
                    }).to_string()
                }
            }),
        ];

        let prepared = prepare_trace_spans_for_promotion(legacy_spans);
        let ws = WorkspaceId::from_uuid(uuid::Uuid::new_v4());
        let promoted = promote_trace_spans_to_test_case(
            PromoteTraceInput {
                workspace_id: ws,
                case_id: "tc-legacy-prov".to_string(),
                trace_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                title: "Legacy provenance check".to_string(),
                description: String::new(),
                labels: Vec::new(),
                suite_name: None,
                service_override: None,
            },
            &prepared,
        )
        .expect("promote legacy spans");

        assert_eq!(
            promoted.source_session_id, None,
            "padded session_id ` session+1 ` must be rejected without trimming"
        );
        assert_eq!(
            promoted.payload.entry.request_body.as_deref(),
            Some(r#"{"order":42}"#),
            "LegacyMockerTarget provenance must survive prepare_trace_spans_for_promotion so Servlet base64 decodes"
        );
        assert_eq!(promoted.payload.entry.recorded_status, 201);
        assert_eq!(promoted.payload.mocks.len(), 1);
        let mock = &promoted.payload.mocks[0];
        assert_eq!(
            mock.target_request.payload_type.as_deref(),
            Some("com.example.ChargeReq")
        );
        assert_eq!(
            mock.target_request
                .attributes
                .get("CustomReqAttr")
                .and_then(Value::as_str),
            Some("keep-req")
        );
        assert_eq!(
            mock.target_response.payload_type.as_deref(),
            Some("com.example.ChargeResp")
        );
        assert_eq!(
            mock.target_response
                .attributes
                .get("CustomRespAttr")
                .and_then(Value::as_str),
            Some("keep-resp")
        );

        // 2) KeyValue-array parent Event with omitted body + helper supplying headers + valid raw session_id
        let kv_spans = vec![
            json!({
                "span_id": "3333333333333333",
                "name": "POST /upload-kv",
                "span_kind": "SERVER",
                "start_time": "2026-12-20T00:00:00Z",
                "session_id": "session+1",
                "service_name": "upload-svc",
                "attributes": {
                    "http.request.method": "POST",
                    "url.path": "/upload-kv",
                    "http.response.status_code": 200,
                    "sp_target_request_json": "{\"body\":\"TARGET_LEAK\"}"
                },
                "events": [
                    {
                        "name": "http.request",
                        "attributes": [
                            { "key": "payload.omitted_reason", "value": { "stringValue": "binary" } }
                        ]
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.body": "{\"saved\":true}"
                        }
                    }
                ]
            }),
            json!({
                "span_id": "4444444444444444",
                "parent_span_id": "3333333333333333",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "http.request.body": "HELPER_LEAK_BLOCKED",
                            "http.request.headers": "{\"content-type\":\"application/octet-stream\"}"
                        }
                    }
                ]
            }),
        ];

        let prepared_kv = prepare_trace_spans_for_promotion(kv_spans);
        let promoted_kv = promote_trace_spans_to_test_case(
            PromoteTraceInput {
                workspace_id: ws,
                case_id: "tc-kv-omitted".to_string(),
                trace_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
                title: "KV array omission check".to_string(),
                description: String::new(),
                labels: Vec::new(),
                suite_name: None,
                service_override: None,
            },
            &prepared_kv,
        )
        .expect("promote kv spans");

        assert_eq!(promoted_kv.source_session_id.as_deref(), Some("session+1"));
        assert_eq!(promoted_kv.payload.entry.request_body, None);
        assert_eq!(
            promoted_kv
                .payload
                .entry
                .headers
                .get("content-type")
                .map(String::as_str),
            Some("application/octet-stream")
        );
        let meta = promoted_kv
            .payload
            .entry
            .payload_capture
            .expect("omitted KV-array Event must emit non-lossless payload_capture metadata");
        assert!(!meta.lossless);
        assert_eq!(
            meta.request_body,
            crate::payload_resolver::PayloadFieldState::Omitted {
                reason: "binary".to_string()
            }
        );

        // 3) R2 P1-07 combined test on the SAME parent: legacy Servlet entry + legacy client stub
        //    with sp_target_request_json / sp_target_response_json bodies (no headers) AND OBI
        //    http_body helpers supplying complementary same-side headers ONLY.
        let combined_req_b64 =
            base64::engine::general_purpose::STANDARD.encode(r#"{"combined":true}"#);
        let combined_spans = vec![
            json!({
                "span_id": "5555555555555555",
                "name": "POST /legacy-with-helper-headers",
                "start_time": "2026-12-20T00:00:00Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "Servlet",
                    "http.request.method": "POST",
                    "url.path": "/legacy-with-helper-headers",
                    "sp_target_request_json": json!({
                        "body": combined_req_b64,
                        "attributes": { "HttpMethod": "POST", "RequestPath": "/legacy-with-helper-headers" },
                        "type": "java.lang.String"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "{\"combinedResp\":200}",
                        "attributes": { "httpStatus": 200 },
                        "type": "com.example.CombinedResp"
                    }).to_string()
                }
            }),
            json!({
                "span_id": "6666666666666666",
                "parent_span_id": "5555555555555555",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "http.request.headers": "{\"x-helper-req\":\"from-obi\"}"
                        }
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.headers": "{\"x-helper-resp\":\"from-obi\"}"
                        }
                    }
                ]
            }),
            json!({
                "span_id": "7777777777777777",
                "name": "POST /legacy-client-with-helper-headers",
                "start_time": "2026-12-20T00:00:01Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST https://pay.internal/combined",
                    "sp_target_request_json": json!({
                        "body": "{\"stubReq\":1}",
                        "attributes": { "StubAttr": "req-kept" },
                        "type": "com.example.StubReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "{\"stubResp\":2}",
                        "attributes": { "StubAttr": "resp-kept", "httpStatus": 202 },
                        "type": "com.example.StubResp"
                    }).to_string()
                }
            }),
            json!({
                "span_id": "8888888888888888",
                "parent_span_id": "7777777777777777",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {
                            "http.request.headers": "{\"x-stub-req-hdr\":\"merged\"}"
                        }
                    },
                    {
                        "name": "http.response",
                        "attributes": {
                            "http.response.headers": "{\"x-stub-resp-hdr\":\"merged\"}"
                        }
                    }
                ]
            }),
        ];

        let prepared_combined = prepare_trace_spans_for_promotion(combined_spans);
        assert_eq!(prepared_combined.len(), 2);
        let promoted_combined = promote_trace_spans_to_test_case(
            PromoteTraceInput {
                workspace_id: ws,
                case_id: "tc-legacy-plus-helper-headers".to_string(),
                trace_id: "cccccccccccccccccccccccccccccccc".to_string(),
                title: "Legacy Target body + helper headers".to_string(),
                description: String::new(),
                labels: Vec::new(),
                suite_name: None,
                service_override: None,
            },
            &prepared_combined,
        )
        .expect("promote combined legacy + helper headers");

        assert_eq!(
            promoted_combined.payload.entry.request_body.as_deref(),
            Some(r#"{"combined":true}"#),
            "helper-inserted headers-only Event must NOT erase LegacyMockerTarget request body or Servlet base64 decoding"
        );
        assert_eq!(
            promoted_combined.payload.entry.recorded_body.as_deref(),
            Some(r#"{"combinedResp":200}"#),
            "helper-inserted headers-only Event must NOT erase LegacyMockerTarget response body"
        );
        assert_eq!(
            promoted_combined
                .payload
                .entry
                .headers
                .get("x-helper-req")
                .map(String::as_str),
            Some("from-obi")
        );
        assert_eq!(
            promoted_combined
                .payload
                .entry
                .recorded_headers
                .get("x-helper-resp")
                .map(String::as_str),
            Some("from-obi")
        );

        assert_eq!(promoted_combined.payload.mocks.len(), 1);
        let cmock = &promoted_combined.payload.mocks[0];
        assert_eq!(
            cmock.target_request.body.as_deref(),
            Some(r#"{"stubReq":1}"#)
        );
        assert_eq!(
            cmock.target_request.payload_type.as_deref(),
            Some("com.example.StubReq")
        );
        assert_eq!(
            cmock
                .target_request
                .attributes
                .get("Headers")
                .and_then(|v| v.get("x-stub-req-hdr"))
                .and_then(Value::as_str),
            Some("merged")
        );
        assert_eq!(
            cmock.target_response.body.as_deref(),
            Some(r#"{"stubResp":2}"#)
        );
        assert_eq!(
            cmock.target_response.payload_type.as_deref(),
            Some("com.example.StubResp")
        );
        assert_eq!(
            cmock
                .target_response
                .attributes
                .get("Headers")
                .and_then(|v| v.get("x-stub-resp-hdr"))
                .and_then(Value::as_str),
            Some("merged")
        );

        // 4) R3 P1-01: Legacy Target header sync across all 4 cases on BOTH request and response sides:
        //    (a) Legacy Headers: {} + helper headers -> helper headers overwrite {}
        //    (b) Legacy Headers: null + helper headers -> helper headers overwrite null
        //    (c) Existing legacy Headers conflicting with canonical Event headers -> canonical Event wins
        //    (d) Explicit header omission (payload.headers.omitted_reason) & suppression
        //        (payload.headers.capture="disabled") -> legacy Headers removed while preserving body/type/attrs!
        let r3_spans = vec![
            json!({
                "span_id": "9000000000000001",
                "name": "POST /r3-entry",
                "span_kind": "SERVER",
                "start_time": "2026-12-20T00:00:00Z",
                "service_name": "orders-legacy",
                "attributes": { "http.request.method": "POST", "url.path": "/r3-entry" }
            }),
            // Case (a): Legacy Headers: {} + complementary helper headers on BOTH req & resp
            json!({
                "span_id": "9000000000000002",
                "name": "POST /case-empty-obj",
                "start_time": "2026-12-20T00:00:01Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST /case-empty-obj",
                    "sp_target_request_json": json!({
                        "body": "req-empty-obj",
                        "attributes": { "Headers": {}, "KeepReq": "a" },
                        "type": "com.example.EmptyObjReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "resp-empty-obj",
                        "attributes": { "Headers": {}, "KeepResp": "a" },
                        "type": "com.example.EmptyObjResp"
                    }).to_string()
                }
            }),
            json!({
                "span_id": "9000000000000003",
                "parent_span_id": "9000000000000002",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "events": [
                    { "name": "http.request", "attributes": { "http.request.headers": "{\"x-helper-req\":\"from-a\"}" } },
                    { "name": "http.response", "attributes": { "http.response.headers": "{\"x-helper-resp\":\"from-a\"}" } }
                ]
            }),
            // Case (b): Legacy Headers: null + complementary helper headers on BOTH req & resp
            json!({
                "span_id": "9000000000000004",
                "name": "POST /case-null-hdr",
                "start_time": "2026-12-20T00:00:02Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST /case-null-hdr",
                    "sp_target_request_json": json!({
                        "body": "req-null-hdr",
                        "attributes": { "Headers": Value::Null, "KeepReq": "b" },
                        "type": "com.example.NullHdrReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "resp-null-hdr",
                        "attributes": { "Headers": Value::Null, "KeepResp": "b" },
                        "type": "com.example.NullHdrResp"
                    }).to_string()
                }
            }),
            json!({
                "span_id": "9000000000000005",
                "parent_span_id": "9000000000000004",
                "name": "softprobe.http.body.capture",
                "span_type": "http_body",
                "events": [
                    { "name": "http.request", "attributes": { "http.request.headers": "{\"x-helper-req\":\"from-b\"}" } },
                    { "name": "http.response", "attributes": { "http.response.headers": "{\"x-helper-resp\":\"from-b\"}" } }
                ]
            }),
            // Case (c): Conflicting legacy Headers vs higher-priority canonical Event headers on BOTH req & resp
            json!({
                "span_id": "9000000000000006",
                "name": "POST /case-conflict",
                "start_time": "2026-12-20T00:00:03Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST /case-conflict",
                    "sp_target_request_json": json!({
                        "body": "req-conflict",
                        "attributes": { "Headers": { "x-shared": "legacy-old", "x-legacy-only": "stale" }, "KeepReq": "c" },
                        "type": "com.example.ConflictReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "resp-conflict",
                        "attributes": { "Headers": { "x-shared": "legacy-old", "x-legacy-only": "stale" }, "KeepResp": "c" },
                        "type": "com.example.ConflictResp"
                    }).to_string()
                },
                "events": [
                    { "name": "http.request", "attributes": { "http.request.headers": "{\"x-shared\":\"canonical-win\"}" } },
                    { "name": "http.response", "attributes": { "http.response.headers": "{\"x-shared\":\"canonical-win\"}" } }
                ]
            }),
            // Case (d1): Explicit header omission (payload.headers.omitted_reason) on BOTH req & resp
            json!({
                "span_id": "9000000000000007",
                "name": "POST /case-omitted-hdr",
                "start_time": "2026-12-20T00:00:04Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST /case-omitted-hdr",
                    "sp_target_request_json": json!({
                        "body": "req-omitted-hdr",
                        "attributes": { "Headers": { "authorization": "STALE_REQ_SECRET" }, "KeepReq": "d1" },
                        "type": "com.example.OmitHdrReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "resp-omitted-hdr",
                        "attributes": { "Headers": { "set-cookie": "STALE_RESP_SECRET" }, "KeepResp": "d1" },
                        "type": "com.example.OmitHdrResp"
                    }).to_string()
                },
                "events": [
                    { "name": "http.request", "attributes": { "payload.headers.omitted_reason": "budget_exceeded" } },
                    { "name": "http.response", "attributes": { "payload.headers.omitted_reason": "budget_exceeded" } }
                ]
            }),
            // Case (d2): Span-level payload.headers.capture="disabled" on BOTH req & resp
            json!({
                "span_id": "9000000000000008",
                "name": "POST /case-disabled-hdr",
                "start_time": "2026-12-20T00:00:05Z",
                "service_name": "orders-legacy",
                "attributes": {
                    "sp_category_type": "HttpClient",
                    "sp_operation_name": "POST /case-disabled-hdr",
                    "payload.headers.capture": "disabled",
                    "sp_target_request_json": json!({
                        "body": "req-disabled-hdr",
                        "attributes": { "Headers": { "authorization": "STALE_DISABLED_REQ" }, "KeepReq": "d2" },
                        "type": "com.example.DisabledHdrReq"
                    }).to_string(),
                    "sp_target_response_json": json!({
                        "body": "resp-disabled-hdr",
                        "attributes": { "Headers": { "set-cookie": "STALE_DISABLED_RESP" }, "KeepResp": "d2" },
                        "type": "com.example.DisabledHdrResp"
                    }).to_string()
                }
            }),
        ];

        let prepared_r3 = prepare_trace_spans_for_promotion(r3_spans);
        let promoted_r3 = promote_trace_spans_to_test_case(
            PromoteTraceInput {
                workspace_id: ws,
                case_id: "tc-r3-header-sync".to_string(),
                trace_id: "dddddddddddddddddddddddddddddddd".to_string(),
                title: "R3 legacy header sync".to_string(),
                description: String::new(),
                labels: Vec::new(),
                suite_name: None,
                service_override: None,
            },
            &prepared_r3,
        )
        .expect("promote r3 spans");
        assert_eq!(promoted_r3.payload.mocks.len(), 5);

        // (a) Headers: {} overwritten by helper headers; body/type/attrs preserved
        let m_a = &promoted_r3.payload.mocks[0];
        assert_eq!(m_a.target_request.body.as_deref(), Some("req-empty-obj"));
        assert_eq!(
            m_a.target_request.payload_type.as_deref(),
            Some("com.example.EmptyObjReq")
        );
        assert_eq!(
            m_a.target_request
                .attributes
                .get("KeepReq")
                .and_then(Value::as_str),
            Some("a")
        );
        assert_eq!(
            m_a.target_request.attributes.get("Headers"),
            Some(&json!({"x-helper-req": "from-a"}))
        );
        assert_eq!(m_a.target_response.body.as_deref(), Some("resp-empty-obj"));
        assert_eq!(
            m_a.target_response.payload_type.as_deref(),
            Some("com.example.EmptyObjResp")
        );
        assert_eq!(
            m_a.target_response
                .attributes
                .get("KeepResp")
                .and_then(Value::as_str),
            Some("a")
        );
        assert_eq!(
            m_a.target_response.attributes.get("Headers"),
            Some(&json!({"x-helper-resp": "from-a"}))
        );

        // (b) Headers: null overwritten by helper headers; body/type/attrs preserved
        let m_b = &promoted_r3.payload.mocks[1];
        assert_eq!(m_b.target_request.body.as_deref(), Some("req-null-hdr"));
        assert_eq!(
            m_b.target_request.payload_type.as_deref(),
            Some("com.example.NullHdrReq")
        );
        assert_eq!(
            m_b.target_request
                .attributes
                .get("KeepReq")
                .and_then(Value::as_str),
            Some("b")
        );
        assert_eq!(
            m_b.target_request.attributes.get("Headers"),
            Some(&json!({"x-helper-req": "from-b"}))
        );
        assert_eq!(m_b.target_response.body.as_deref(), Some("resp-null-hdr"));
        assert_eq!(
            m_b.target_response.payload_type.as_deref(),
            Some("com.example.NullHdrResp")
        );
        assert_eq!(
            m_b.target_response
                .attributes
                .get("KeepResp")
                .and_then(Value::as_str),
            Some("b")
        );
        assert_eq!(
            m_b.target_response.attributes.get("Headers"),
            Some(&json!({"x-helper-resp": "from-b"}))
        );

        // (c) Canonical Event headers overwrite conflicting legacy Headers
        let m_c = &promoted_r3.payload.mocks[2];
        assert_eq!(m_c.target_request.body.as_deref(), Some("req-conflict"));
        assert_eq!(
            m_c.target_request.payload_type.as_deref(),
            Some("com.example.ConflictReq")
        );
        assert_eq!(
            m_c.target_request
                .attributes
                .get("KeepReq")
                .and_then(Value::as_str),
            Some("c")
        );
        assert_eq!(
            m_c.target_request.attributes.get("Headers"),
            Some(&json!({"x-shared": "canonical-win"}))
        );
        assert_eq!(m_c.target_response.body.as_deref(), Some("resp-conflict"));
        assert_eq!(
            m_c.target_response.payload_type.as_deref(),
            Some("com.example.ConflictResp")
        );
        assert_eq!(
            m_c.target_response
                .attributes
                .get("KeepResp")
                .and_then(Value::as_str),
            Some("c")
        );
        assert_eq!(
            m_c.target_response.attributes.get("Headers"),
            Some(&json!({"x-shared": "canonical-win"}))
        );

        // (d1) Explicit header omission strips legacy Headers while preserving body/type/attrs & non-lossless meta
        let m_d1 = &promoted_r3.payload.mocks[3];
        assert_eq!(m_d1.target_request.body.as_deref(), Some("req-omitted-hdr"));
        assert_eq!(
            m_d1.target_request.payload_type.as_deref(),
            Some("com.example.OmitHdrReq")
        );
        assert_eq!(
            m_d1.target_request
                .attributes
                .get("KeepReq")
                .and_then(Value::as_str),
            Some("d1")
        );
        assert!(!m_d1.target_request.attributes.contains_key("Headers"));
        assert_eq!(
            m_d1.target_response.body.as_deref(),
            Some("resp-omitted-hdr")
        );
        assert_eq!(
            m_d1.target_response.payload_type.as_deref(),
            Some("com.example.OmitHdrResp")
        );
        assert_eq!(
            m_d1.target_response
                .attributes
                .get("KeepResp")
                .and_then(Value::as_str),
            Some("d1")
        );
        assert!(!m_d1.target_response.attributes.contains_key("Headers"));
        assert!(m_d1.payload_capture.as_ref().is_some_and(|pc| !pc.lossless));

        // (d2) Span-level payload.headers.capture="disabled" strips legacy Headers while preserving body/type/attrs
        let m_d2 = &promoted_r3.payload.mocks[4];
        assert_eq!(
            m_d2.target_request.body.as_deref(),
            Some("req-disabled-hdr")
        );
        assert_eq!(
            m_d2.target_request.payload_type.as_deref(),
            Some("com.example.DisabledHdrReq")
        );
        assert_eq!(
            m_d2.target_request
                .attributes
                .get("KeepReq")
                .and_then(Value::as_str),
            Some("d2")
        );
        assert!(!m_d2.target_request.attributes.contains_key("Headers"));
        assert_eq!(
            m_d2.target_response.body.as_deref(),
            Some("resp-disabled-hdr")
        );
        assert_eq!(
            m_d2.target_response.payload_type.as_deref(),
            Some("com.example.DisabledHdrResp")
        );
        assert_eq!(
            m_d2.target_response
                .attributes
                .get("KeepResp")
                .and_then(Value::as_str),
            Some("d2")
        );
        assert!(!m_d2.target_response.attributes.contains_key("Headers"));
        assert!(m_d2.payload_capture.as_ref().is_some_and(|pc| !pc.lossless));
    }
}
