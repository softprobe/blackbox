//! Unified in-process OTLP `/v1/traces`, `/v1/logs`, and `/v1/metrics` bridge.

mod recording_policy;

use crate::auth::{BoundWorkspace, IngestWorkspace, RecordingIngestWorkspace, WorkspaceContext};
use crate::domain::{ServiceName, TargetPayload, WorkspaceId};
use crate::envelope::{envelope_err, RESPONSE_CODE_PARAM_INVALID};
use crate::legacy::otlp_logs_compat::{agent_flat_logs_response, convert_agent_flat_logs_json};
pub use crate::legacy::otlp_trace_b64_compat::{
    decode_servlet_request_body_for_replay, unwrap_mocker_body_for_display,
};
use crate::legacy::otlp_trace_b64_compat::{
    normalize_dotted_mocker_attrs, sync_target_attributes_and_events,
};
use crate::mocker::SpMocker;
use crate::mocker::{lookup_mock_category, CategoryType};
use crate::repo_control::recording::invalidated;
use crate::repo_control::{RollingCaseIndexRecord, RollingCaseQuery};
use crate::routes::ArexState;
use anyhow::{anyhow, Result};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::Duration as ChronoDuration;
use chrono::{DateTime, Utc};
use opentelemetry_proto::tonic::collector::logs::v1::{
    ExportLogsServiceRequest, ExportLogsServiceResponse,
};
use opentelemetry_proto::tonic::collector::metrics::v1::{
    ExportMetricsPartialSuccess, ExportMetricsServiceRequest, ExportMetricsServiceResponse,
};
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTraceServiceRequest, ExportTraceServiceResponse,
};
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::metrics::v1::metric::Data as MetricDataVariant;
use opentelemetry_proto::tonic::metrics::v1::number_data_point::Value as NumberPointValue;
use prost::Message as _;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use softprobe_runtime::api::ingest::IngestResponse;
use softprobe_runtime::api::AppState;
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::models::Log as LogData;
use softprobe_runtime::payload_policy::IngestProvenance;
use softprobe_runtime::promotion::{
    parse_promotion_manifest, promotion_manifest_hash, PromotionManifest, TelemetryTable,
};
use softprobe_runtime::sql::QueryWindow;
use std::collections::BTreeSet;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;
use std::sync::{LazyLock, Mutex};
use std::time::Instant;
use uuid::Uuid;

const RECENT_TRACE_INGEST_TTL_SECS: i64 = 600;
const RECENT_TRACE_INGEST_MAX_ENTRIES: usize = 4096;

#[derive(Debug, Clone)]
pub(crate) struct IngestedMockerMarker {
    trace_id: String,
    record_id: String,
    app_id: String,
    is_entry: bool,
}

#[derive(Debug, Clone)]
struct RecentTraceIngestEntry {
    records: Vec<(String, String)>,
    has_dependency: bool,
    last_ingest_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct RecentTraceSnapshot {
    pub(crate) expected_ids: HashSet<String>,
    pub(crate) last_ingest_at: DateTime<Utc>,
}

#[derive(Clone, Default)]
pub struct RecentTraceIngestRegistry {
    entries: Arc<Mutex<HashMap<(WorkspaceId, String), RecentTraceIngestEntry>>>,
}

impl RecentTraceIngestRegistry {
    pub(crate) fn record_batch(
        &self,
        workspace_id: WorkspaceId,
        now: DateTime<Utc>,
        markers: &[IngestedMockerMarker],
    ) {
        if markers.is_empty() {
            return;
        }
        let Ok(mut map) = self.entries.lock() else {
            return;
        };
        let cutoff = now - ChronoDuration::seconds(RECENT_TRACE_INGEST_TTL_SECS);
        if map.len() >= RECENT_TRACE_INGEST_MAX_ENTRIES {
            map.retain(|_, v| v.last_ingest_at >= cutoff);
        }
        while map.len() >= RECENT_TRACE_INGEST_MAX_ENTRIES {
            let oldest_key = map
                .iter()
                .min_by_key(|(_, v)| v.last_ingest_at)
                .map(|(k, _)| k.clone());
            let Some(k) = oldest_key else {
                break;
            };
            map.remove(&k);
        }
        for marker in markers {
            if marker.trace_id.trim().is_empty() || marker.record_id.trim().is_empty() {
                continue;
            }
            let key = (workspace_id, marker.trace_id.clone());
            let entry = map.entry(key).or_insert_with(|| RecentTraceIngestEntry {
                records: Vec::new(),
                has_dependency: false,
                last_ingest_at: now,
            });
            if !entry
                .records
                .iter()
                .any(|(rid, _)| rid == &marker.record_id)
            {
                entry
                    .records
                    .push((marker.record_id.clone(), marker.app_id.clone()));
            }
            if !marker.is_entry {
                entry.has_dependency = true;
            }
            entry.last_ingest_at = now;
        }
    }

    pub(crate) fn snapshot(
        &self,
        workspace_id: WorkspaceId,
        trace_id: &str,
        service_name: Option<&str>,
    ) -> Option<RecentTraceSnapshot> {
        let map = self.entries.lock().ok()?;
        let entry = map.get(&(workspace_id, trace_id.to_string()))?;
        let clean_service = service_name.map(str::trim).filter(|s| !s.is_empty());
        let expected_ids: HashSet<String> = entry
            .records
            .iter()
            .filter(|(_, svc)| clean_service.is_none_or(|want| svc == want))
            .map(|(rid, _)| rid.clone())
            .collect();
        Some(RecentTraceSnapshot {
            expected_ids,
            last_ingest_at: entry.last_ingest_at,
        })
    }

    pub fn has_dependency(&self, workspace_id: WorkspaceId, trace_id: &str) -> bool {
        let Ok(map) = self.entries.lock() else {
            return false;
        };
        map.get(&(workspace_id, trace_id.to_string()))
            .is_some_and(|e| e.has_dependency)
    }

    pub fn has_missing_records(
        &self,
        workspace_id: WorkspaceId,
        trace_id: &str,
        service_name: Option<&str>,
        loaded_mockers: &[Value],
    ) -> bool {
        let Some(snap) = self.snapshot(workspace_id, trace_id, service_name) else {
            return false;
        };
        if snap.expected_ids.is_empty() {
            return false;
        }
        let present: HashSet<&str> = loaded_mockers
            .iter()
            .filter_map(|v| v.get("id").and_then(Value::as_str))
            .collect();
        !snap
            .expected_ids
            .iter()
            .all(|rid| present.contains(rid.as_str()))
    }
}

const INTERNAL_METRIC_ENVELOPE_KEYS: &[&str] = &[
    "sp_signal",
    "sp_metric_name",
    "sp_metric_type",
    "sp_metric_unit",
    "sp_metric_value",
    "service_name",
];

const HIGH_CARDINALITY_DENY_KEYS: &[&str] = &[
    "http_request_body",
    "http_response_body",
    "mocker_id",
    "parent_span_id",
    "record_id",
    "request_id",
    "session_id",
    "sp_mocker_id",
    "sp_record_id",
    "sp_segment_id",
    "span_id",
];

const REJECT_AS_LOG_FILTER_KEYS: &[&str] = &[
    "include_recording_log",
    "mode",
    "plan_id",
    "plan_item_id",
    "replay_id",
    "sp_plan_id",
    "sp_plan_item_id",
    "sp_replay_id",
];

type WorkspacePromotionCacheKey = (usize, String, String, String);
type SharedScopePromotionCacheKey = (usize, String, String);

static PROMOTED_WORKSPACES_IN_PROCESS: LazyLock<Mutex<HashSet<WorkspacePromotionCacheKey>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static PROMOTED_SHARED_SCOPES_IN_PROCESS: LazyLock<Mutex<HashSet<SharedScopePromotionCacheKey>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static PROMOTION_INFLIGHT_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

pub const EMBEDDED_SOFTPROBE_PROMOTION_YAML: &str =
    include_str!("../config/softprobe-promotion.yaml");

fn is_protobuf_content_type(content_type: &str) -> bool {
    content_type.contains("protobuf")
}

fn protobuf_ok_response<M: prost::Message>(msg: &M) -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/x-protobuf")],
        msg.encode_to_vec(),
    )
        .into_response()
}

pub(crate) fn otlp_logs_protobuf_ok_response() -> Response {
    protobuf_ok_response(&ExportLogsServiceResponse {
        partial_success: None,
    })
}

/// Cache-guarded promotion runner that is strictly fail-closed (`SB-P0-03`):
/// if `apply_fn` returns `Err`, NEITHER the workspace key NOR the shared-scope key
/// is inserted into the in-process promotion caches, so retries always re-attempt promotion.
/// Both cache keys include `manifest_hash` (§5.3.3, G2) so manifest updates refresh immediately.
async fn run_cached_promotion<F, Fut>(
    cache_key: (usize, String, String, String),
    shared_key: (usize, String, String),
    is_shared: bool,
    apply_fn: F,
) -> Result<()>
where
    F: FnOnce(bool) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    if PROMOTED_WORKSPACES_IN_PROCESS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&cache_key)
    {
        return Ok(());
    }

    let _inflight = PROMOTION_INFLIGHT_LOCK.lock().await;
    if PROMOTED_WORKSPACES_IN_PROCESS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&cache_key)
    {
        return Ok(());
    }

    let shared_already_promoted = is_shared
        && PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&shared_key);

    apply_fn(shared_already_promoted).await?;

    if is_shared && !shared_already_promoted {
        PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(shared_key);
    }
    PROMOTED_WORKSPACES_IN_PROCESS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cache_key);
    Ok(())
}

/// Ensure the local workspace has `softprobe-promotion.yaml` (`llm-v1 ∪ mocker-v1`) active on `traces`
/// and mark the DuckLake writer table ready in this process (idempotent across restarts).
///
/// Fail-closed (`SB-P0-03`): returns `Err` on failure and NEVER caches failed workspaces.
pub async fn ensure_workspace_mocker_promotion(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
) -> Result<()> {
    ensure_workspace_mocker_promotion_with_yaml(
        thelake,
        workspace_auth,
        EMBEDDED_SOFTPROBE_PROMOTION_YAML,
    )
    .await
}

pub async fn ensure_workspace_mocker_promotion_with_yaml(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
    manifest_yaml: &str,
) -> Result<()> {
    let thelake_ptr = std::sync::Arc::as_ptr(&thelake.workspaces) as usize;
    let ducklake_cfg = &thelake.workspaces.config().ducklake;
    let metadata_schema = ducklake_cfg.effective_metadata_schema().to_string();
    let is_shared = ducklake_cfg.workspace_scope_mode
        == softprobe_runtime::workspace_scope::WorkspaceScopeMode::Shared;
    let manifest_hash = promotion_manifest_hash(manifest_yaml);
    let cache_key = (
        thelake_ptr,
        metadata_schema.clone(),
        workspace_auth.workspace_id.clone(),
        manifest_hash.clone(),
    );
    let shared_key = (thelake_ptr, metadata_schema, manifest_hash);

    run_cached_promotion(
        cache_key,
        shared_key,
        is_shared,
        |shared_already_promoted| async move {
            let ws = thelake.workspace_for_auth(workspace_auth).await?;
            if !shared_already_promoted {
                let parsed = parse_promotion_manifest(manifest_yaml)
                    .map_err(|e| anyhow!("parse softprobe-promotion manifest: {e}"))?;
                if let PromotionManifest::TelemetryColumns(spec) = parsed {
                    let tables: Vec<String> = spec
                        .target
                        .tables
                        .iter()
                        .map(|t| match t {
                            TelemetryTable::Traces => "traces".to_string(),
                            TelemetryTable::Logs => "logs".to_string(),
                        })
                        .collect();
                    ws.admin()
                        .apply_and_record_telemetry_promotion(manifest_yaml, &spec, &tables)
                        .await?;
                }
            }
            Ok(())
        },
    )
    .await
}

fn is_forbidden_observation_attr_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("sp.rec.") || lower.starts_with("sp.internal.")
}

/// Inspect ALL 5 OTLP attribute containers (`resource`, `instrumentation scope`, `span`, `event`,
/// `link`) for reserved `sp.rec.*` or `sp.internal.*` keys (§1.2, §4.1.A, §5.3.2).
pub fn find_forbidden_observation_attr(request: &ExportTraceServiceRequest) -> Option<String> {
    for rs in &request.resource_spans {
        if let Some(res) = rs.resource.as_ref() {
            for kv in &res.attributes {
                if is_forbidden_observation_attr_key(&kv.key) {
                    return Some(kv.key.clone());
                }
            }
        }
        for ss in &rs.scope_spans {
            if let Some(scope) = ss.scope.as_ref() {
                for kv in &scope.attributes {
                    if is_forbidden_observation_attr_key(&kv.key) {
                        return Some(kv.key.clone());
                    }
                }
            }
            for span in &ss.spans {
                for kv in &span.attributes {
                    if is_forbidden_observation_attr_key(&kv.key) {
                        return Some(kv.key.clone());
                    }
                }
                for ev in &span.events {
                    for kv in &ev.attributes {
                        if is_forbidden_observation_attr_key(&kv.key) {
                            return Some(kv.key.clone());
                        }
                    }
                }
                for link in &span.links {
                    for kv in &link.attributes {
                        if is_forbidden_observation_attr_key(&kv.key) {
                            return Some(kv.key.clone());
                        }
                    }
                }
            }
        }
    }
    None
}

fn is_workspace_promotion_cached(
    thelake: &AppState,
    workspace_id: &str,
    manifest_yaml: &str,
) -> bool {
    let thelake_ptr = std::sync::Arc::as_ptr(&thelake.workspaces) as usize;
    let ducklake_cfg = &thelake.workspaces.config().ducklake;
    let metadata_schema = ducklake_cfg.effective_metadata_schema().to_string();
    let manifest_hash = promotion_manifest_hash(manifest_yaml);
    let cache_key = (
        thelake_ptr,
        metadata_schema,
        workspace_id.to_string(),
        manifest_hash,
    );
    PROMOTED_WORKSPACES_IN_PROCESS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&cache_key)
}

/// Shared OTLP/gRPC pre-ingest hook enforcing identical observation reserved-attribute rejection
/// (all 5 containers) AND fail-closed workspace promotion readiness across both deployed (`serve`)
/// and local (`up`) gRPC trace servers (§1.2, §4.1.A, §5.3.2).
pub fn blackbox_grpc_trace_pre_ingest_hook(
    thelake: AppState,
    local_auth: Option<WorkspaceAuth>,
) -> softprobe_runtime::grpc_otlp::OtlpTracePreIngestHook {
    blackbox_grpc_trace_pre_ingest_hook_with_yaml(
        thelake,
        local_auth,
        EMBEDDED_SOFTPROBE_PROMOTION_YAML,
    )
}

pub fn blackbox_grpc_trace_pre_ingest_hook_with_yaml(
    thelake: AppState,
    local_auth: Option<WorkspaceAuth>,
    manifest_yaml: &'static str,
) -> softprobe_runtime::grpc_otlp::OtlpTracePreIngestHook {
    std::sync::Arc::new(
        move |request: &ExportTraceServiceRequest,
              metadata: &tonic::metadata::MetadataMap|
              -> std::result::Result<(), tonic::Status> {
            if let Some(bad_key) = find_forbidden_observation_attr(request) {
                return Err(tonic::Status::invalid_argument(format!(
                    "Observation ingest rejected forbidden reserved attribute `{bad_key}` (sp.rec.* and sp.internal.* are forbidden on observation routes)"
                )));
            }

            if let Some(ref auth) = local_auth {
                if is_workspace_promotion_cached(&thelake, &auth.workspace_id, manifest_yaml) {
                    return Ok(());
                }
            }

            let handle = tokio::runtime::Handle::current();
            if handle.runtime_flavor() != tokio::runtime::RuntimeFlavor::MultiThread {
                return Err(tonic::Status::unavailable(
                    "Workspace mocker promotion is not ready on single-threaded runtime",
                ));
            }

            let state_clone = thelake.clone();
            let local_clone = local_auth.clone();
            let metadata_clone = metadata.clone();
            tokio::task::block_in_place(move || {
                handle.block_on(async move {
                    let ws_auth = match local_clone {
                        Some(auth) => auth,
                        None => {
                            softprobe_runtime::grpc_otlp::extract_grpc_workspace_auth(
                                &state_clone,
                                &metadata_clone,
                            )
                            .await?
                        }
                    };
                    ensure_workspace_mocker_promotion_with_yaml(
                        &state_clone,
                        &ws_auth,
                        manifest_yaml,
                    )
                    .await
                    .map_err(|err| {
                        tonic::Status::unavailable(format!(
                            "Workspace mocker promotion failed: {err}"
                        ))
                    })
                })
            })
        },
    )
}

/// Handle `POST /v1/traces` (Protobuf or JSON) with `IngestProvenance::Observation` (§1.2, §4.1.A, §5.3.2).
pub async fn handle_otlp_traces_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    handle_otlp_traces_http_with_provenance(
        state,
        workspace_auth,
        headers,
        body,
        IngestProvenance::Observation,
    )
    .await
}

/// Handle dedicated `POST /v1/traces/recording` (Protobuf or JSON) with
/// `IngestProvenance::AuthorizedRecording` (§1.2, §4.1.B, §5.3.2).
pub async fn handle_otlp_recording_traces_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    handle_otlp_traces_http_with_provenance(
        state,
        workspace_auth,
        headers,
        body,
        IngestProvenance::AuthorizedRecording,
    )
    .await
}

/// Dedicated Axum handler for `POST /v1/traces/recording` enforcing strict fail-closed
/// recording-scoped credentials (`RecordingIngestWorkspace`, HTTP 401/403 on unauthorized).
pub(crate) async fn otlp_recording_traces_ingest_handler(
    State(state): State<ArexState>,
    recording_auth: RecordingIngestWorkspace,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_otlp_recording_traces_http(&state, recording_auth.workspace_auth, &headers, body).await
}

/// Provenance-explicit OTLP traces ingest entry point (§1.2, §4.1.A/B, §5.3.2).
pub async fn handle_otlp_traces_http_with_provenance(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
    provenance: IngestProvenance,
) -> Response {
    let body_size = body.len();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_protobuf = is_protobuf_content_type(&content_type);

    let mut request = if is_protobuf {
        match ExportTraceServiceRequest::decode(body.as_ref()) {
            Ok(req) => req,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Protobuf decode failed: {err}"),
                )
                    .into_response();
            }
        }
    } else {
        match decode_otlp_traces_json(&body) {
            Ok(req) => req,
            Err(err) => {
                tracing::warn!("OTLP JSON trace decode failed: {err}");
                return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {err}")).into_response();
            }
        }
    };

    // §1.2, §4.1.A, §5.3.2: Pre-ingest guard for `Observation`:
    // 1. Explicitly reject spans carrying forbidden `sp.rec.*` / `sp.internal.*` attributes;
    // 2. COMPLETELY SKIP `normalize_dotted_mocker_attrs` and `sync_target_attributes_and_events`.
    if provenance.is_observation() {
        if let Some(bad_key) = find_forbidden_observation_attr(&request) {
            return (
                StatusCode::BAD_REQUEST,
                Json(IngestResponse {
                    success: false,
                    ingested_count: 0,
                    message: format!(
                        "Observation ingest rejected forbidden reserved attribute `{bad_key}` (sp.rec.* and sp.internal.* are forbidden on observation routes)"
                    ),
                }),
            )
                .into_response();
        }
    }

    // Fail-closed (`SB-P0-03`): return HTTP 503 if workspace promotion fails
    // and never cache the failed workspace.
    if let Err(err) = ensure_workspace_mocker_promotion(&state.thelake, &workspace_auth).await {
        tracing::error!(
            workspace_id = %workspace_auth.workspace_id,
            error = %err,
            "workspace mocker promotion failed (fail-closed 503)"
        );
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(IngestResponse {
                success: false,
                ingested_count: 0,
                message: format!("Workspace mocker promotion failed: {err}"),
            }),
        )
            .into_response();
    }

    let mut pending_index_rows: Vec<(RollingCaseIndexRecord, Value, String)> = Vec::new();
    let mut coverage_fps_by_trace: HashMap<String, String> = HashMap::new();
    let mut ingested_mocker_markers: Vec<IngestedMockerMarker> = Vec::new();

    let mut recording_workspace = None;
    if provenance.is_authorized_recording() {
        let Ok(workspace_id) = workspace_auth.workspace_id.parse::<WorkspaceId>() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        recording_workspace = Some(workspace_id);
        let invalid = {
            let mut traces = HashSet::new();
            for span in request
                .resource_spans
                .iter_mut()
                .flat_map(|rs| &mut rs.scope_spans)
                .flat_map(|ss| &mut ss.spans)
            {
                normalize_dotted_mocker_attrs(&mut span.attributes);
                if span.trace_id.is_empty() {
                    if let Some(raw) = find_kv_str(&span.attributes, "sp_trace_id") {
                        span.trace_id = hex::decode(raw.trim()).unwrap_or_default();
                    }
                }
                traces.insert(hex::encode(&span.trace_id));
            }
            if let Some(repo) = &state.repo {
                if recording_policy::protect(repo, workspace_id, &mut request)
                    .await
                    .is_err()
                {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
                match repo
                    .invalid_recordings(workspace_id, &traces.into_iter().collect::<Vec<_>>())
                    .await
                {
                    Ok(rows) => rows,
                    Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
                }
            } else {
                Default::default()
            }
        };
        let retention_days = match state.repo.as_ref() {
            Some(repo) => repo
                .get_control_config(workspace_id, "sys:retention")
                .await
                .ok()
                .flatten()
                .and_then(|r| r.payload.get("recordingDays").and_then(Value::as_i64))
                .unwrap_or(7)
                .clamp(1, 3650),
            None => 7,
        };

        let now_ms = Utc::now().timestamp_millis();
        let exp_ms = now_ms + retention_days * 86_400_000;

        for rs in &mut request.resource_spans {
            let has_canonical_res_service = rs
                .resource
                .as_ref()
                .and_then(|r| find_kv_str(&r.attributes, "service.name"))
                .is_some_and(|s| !s.trim().is_empty());
            let res_service_name = rs
                .resource
                .as_ref()
                .and_then(|r| find_service_name_in_kvs(&r.attributes));
            let res_session_id = rs
                .resource
                .as_ref()
                .and_then(|r| find_kv_str(&r.attributes, "sp.session.id"));

            let mut inferred_app_id: Option<String> = res_service_name.clone();

            for ss in &mut rs.scope_spans {
                let mut removed = Vec::new();
                for (pos, span) in ss.spans.iter_mut().enumerate() {
                    if inferred_app_id.is_none() {
                        inferred_app_id = find_kv_str(&span.attributes, "sp_app_id")
                            .or_else(|| find_service_name_in_kvs(&span.attributes));
                    }

                    let Some(raw_cat) = find_kv_str(&span.attributes, "sp_category_type") else {
                        continue;
                    };
                    let canonical_cat =
                        lookup_mock_category(&raw_cat).unwrap_or_else(|| CategoryType {
                            name: raw_cat.trim().to_string(),
                            entry_point: false,
                            skip_comparison: false,
                        });
                    upsert_kv_str(
                        &mut span.attributes,
                        "sp_category_type",
                        &canonical_cat.name,
                    );

                    if span.span_id.is_empty() {
                        if let Some(attr_sid) = find_kv_str(&span.attributes, "sp_span_id")
                            .and_then(|s| hex::decode(s.trim()).ok())
                            .filter(|b| !b.is_empty())
                        {
                            span.span_id = attr_sid;
                        } else {
                            span.span_id = Uuid::new_v4().as_bytes()[..8].to_vec();
                        }
                    }

                    let trace_hex = hex::encode(&span.trace_id);
                    let span_hex = hex::encode(&span.span_id);
                    let parent_hex = if span.parent_span_id.is_empty() {
                        None
                    } else {
                        Some(hex::encode(&span.parent_span_id))
                    };

                    let raw_op = find_kv_str(&span.attributes, "sp_operation_name")
                        .unwrap_or_else(|| span.name.clone());
                    let stripped_op = raw_op
                        .split('?')
                        .next()
                        .unwrap_or(&raw_op)
                        .trim()
                        .to_string();
                    upsert_kv_str(&mut span.attributes, "sp_operation_name", &stripped_op);

                    let app_id = find_kv_str(&span.attributes, "sp_app_id")
                        .or_else(|| find_service_name_in_kvs(&span.attributes))
                        .or_else(|| res_service_name.clone())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "unknown-service".to_string());
                    upsert_kv_str(&mut span.attributes, "sp_app_id", &app_id);
                    if inferred_app_id.is_none() {
                        inferred_app_id = Some(app_id.clone());
                    }

                    let record_id = find_kv_str(&span.attributes, "sp_record_id")
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| {
                            if !span_hex.is_empty() {
                                span_hex.clone()
                            } else {
                                Uuid::new_v4().simple().to_string()
                            }
                        });
                    upsert_kv_str(&mut span.attributes, "sp_record_id", &record_id);

                    let mocker_id = find_kv_str(&span.attributes, "sp_mocker_id")
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| record_id.clone());
                    upsert_kv_str(&mut span.attributes, "sp_mocker_id", &mocker_id);

                    let span_start_ms = if span.start_time_unix_nano > 0 {
                        (span.start_time_unix_nano / 1_000_000) as i64
                    } else {
                        now_ms
                    };
                    let creation_ms = find_kv_i64(&span.attributes, "sp_creation_time")
                        .filter(|v| *v > 0)
                        .unwrap_or(span_start_ms)
                        .min(now_ms + 60_000);
                    upsert_kv_i64(&mut span.attributes, "sp_creation_time", creation_ms);

                    let end_ms = if span.end_time_unix_nano > 0 {
                        ((span.end_time_unix_nano / 1_000_000) as i64).max(creation_ms)
                    } else {
                        creation_ms
                    };

                    let rec_env =
                        find_kv_i64(&span.attributes, "sp_record_environment").unwrap_or(0);
                    upsert_kv_i64(&mut span.attributes, "sp_record_environment", rec_env);

                    let rec_ver = find_kv_str(&span.attributes, "sp_record_version")
                        .filter(|s| !s.trim().is_empty());
                    let seg_id = find_kv_str(&span.attributes, "sp_segment_id")
                        .filter(|s| !s.trim().is_empty());
                    let sess_id = find_kv_str(&span.attributes, "sp.session.id")
                        .or_else(|| res_session_id.clone())
                        .filter(|s| !s.trim().is_empty());

                    let is_replay_span = is_replay_artifact(&span.attributes);

                    let segment = seg_id.as_deref().unwrap_or(if canonical_cat.entry_point {
                        &span_hex
                    } else {
                        ""
                    });
                    if !is_replay_span
                        && canonical_cat.name != "ConfigFile"
                        && invalidated(&invalid, &app_id, &trace_hex, segment)
                    {
                        removed.push(pos);
                        continue;
                    }
                    let (req_target_json, resp_target_json) = sync_target_attributes_and_events(
                        &span.attributes,
                        &mut span.events,
                        span.start_time_unix_nano,
                    );

                    if state.repo.is_none() {
                        continue;
                    }
                    if canonical_cat.name.eq_ignore_ascii_case("Coverage") {
                        coverage_fps_by_trace.insert(
                            trace_hex.clone(),
                            format!("{stripped_op}:{req_target_json}:{resp_target_json}"),
                        );
                    }

                    if !is_replay_span && !trace_hex.is_empty() {
                        ingested_mocker_markers.push(IngestedMockerMarker {
                            trace_id: trace_hex.clone(),
                            record_id: record_id.clone(),
                            app_id: app_id.clone(),
                            is_entry: canonical_cat.entry_point,
                        });
                    }

                    if canonical_cat.entry_point && !is_replay_span && !trace_hex.is_empty() {
                        if let Ok(svc_name) = ServiceName::parse(&app_id) {
                            let tags_val = find_kv_str(&span.attributes, "sp_tags_json")
                                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                                .filter(Value::is_object)
                                .unwrap_or_else(|| json!({}));

                            let req_val: Value = serde_json::from_str(&req_target_json)
                                .unwrap_or_else(
                                    |_| json!({"body": req_target_json, "attributes": {}}),
                                );
                            let resp_val: Value = serde_json::from_str(&resp_target_json)
                                .unwrap_or_else(
                                    |_| json!({"body": resp_target_json, "attributes": {}}),
                                );

                            let mocker_payload = json!({
                                "id": record_id,
                                "recordId": record_id,
                                "appId": svc_name.as_str(),
                                "traceId": trace_hex,
                                "spanId": span_hex,
                                "parentSpanId": parent_hex,
                                "segmentId": seg_id,
                                "categoryType": canonical_cat,
                                "operationName": stripped_op,
                                "creationTime": creation_ms,
                                "createTime": creation_ms,
                                "recordEnvironment": rec_env,
                                "recordVersion": rec_ver,
                                "tags": tags_val,
                                "targetRequest": req_val,
                                "targetResponse": resp_val,
                            });

                            let idx_rec = RollingCaseIndexRecord {
                                workspace_id,
                                record_id,
                                service_name: svc_name,
                                trace_id: trace_hex,
                                span_id: if span_hex.is_empty() {
                                    None
                                } else {
                                    Some(span_hex)
                                },
                                session_id: sess_id,
                                category: canonical_cat.name,
                                operation_name: stripped_op,
                                record_environment: rec_env as i32,
                                record_version: rec_ver,
                                creation_time: creation_ms,
                                end_time: end_ms,
                                expiration_time: Some(exp_ms),
                                tags: tags_val,
                                updated_at: Utc::now(),
                            };
                            pending_index_rows.push((idx_rec, mocker_payload, req_target_json));
                        }
                    }
                }
                if !removed.is_empty() {
                    let mut i = 0;
                    let mut skipped = removed.into_iter().peekable();
                    ss.spans.retain(|_| {
                        let drop_span = skipped.next_if_eq(&i).is_some();
                        i += 1;
                        !drop_span
                    });
                }
            }

            if let Some(app_id) = inferred_app_id {
                let res = rs.resource.get_or_insert_with(Default::default);
                if !has_canonical_res_service {
                    upsert_kv_str(&mut res.attributes, "service.name", &app_id);
                }
                if find_kv_str(&res.attributes, "sp.app.id").is_none_or(|s| s.trim().is_empty()) {
                    upsert_kv_str(&mut res.attributes, "sp.app.id", &app_id);
                }
            }
        }
    } else {
        // Observation path: only infer resource `service.name` if absent (never touch `sp.mode`,
        // `sp_category_type`, `sp_target_*`, or canonical Events).
        for rs in &mut request.resource_spans {
            let has_canonical_res_service = rs
                .resource
                .as_ref()
                .and_then(|r| find_kv_str(&r.attributes, "service.name"))
                .is_some_and(|s| !s.trim().is_empty());
            if has_canonical_res_service {
                continue;
            }
            let inferred_service = rs
                .resource
                .as_ref()
                .and_then(|r| find_service_name_in_kvs(&r.attributes))
                .or_else(|| {
                    rs.scope_spans.iter().find_map(|ss| {
                        ss.spans
                            .iter()
                            .find_map(|span| find_service_name_in_kvs(&span.attributes))
                    })
                });
            if let Some(svc) = inferred_service {
                let res = rs.resource.get_or_insert_with(Default::default);
                upsert_kv_str(&mut res.attributes, "service.name", &svc);
            }
        }
    }

    let baggage_headers: Vec<String> = headers
        .get_all("baggage")
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_owned))
        .collect();

    let ingest_res = softprobe_runtime::api::ingest::process_traces_with_baggage(
        state.thelake.clone(),
        request,
        body_size,
        Some(workspace_auth.clone()),
        &baggage_headers,
        provenance,
    )
    .await;

    match ingest_res {
        Ok(count) => {
            if let Some(workspace_id) = recording_workspace {
                if let Some(repo) = state.repo.as_ref() {
                    for (idx_rec, mocker_payload, req_target_json) in pending_index_rows {
                        let Ok(dedup_enabled) = is_service_dedup_enabled(
                            repo,
                            workspace_id,
                            idx_rec.service_name.as_str(),
                        )
                        .await
                        else {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        };
                        let scene = if dedup_enabled {
                            let req_body_raw = serde_json::from_str::<Value>(&req_target_json)
                                .ok()
                                .and_then(|v| {
                                    v.get("body").and_then(Value::as_str).map(str::to_string)
                                })
                                .unwrap_or(req_target_json);
                            let decoded_req = decode_servlet_request_body_for_replay(&req_body_raw);
                            let cov_fp = coverage_fps_by_trace
                                .get(&idx_rec.trace_id)
                                .map(String::as_str)
                                .unwrap_or("");
                            let mut hasher = Sha256::new();
                            hasher.update(idx_rec.service_name.as_str().as_bytes());
                            hasher.update(b"|");
                            hasher.update(idx_rec.operation_name.as_bytes());
                            hasher.update(b"|");
                            hasher.update(decoded_req.trim().as_bytes());
                            hasher.update(b"|");
                            hasher.update(cov_fp.as_bytes());
                            Some(hex::encode(&hasher.finalize()[..12]))
                        } else {
                            None
                        };
                        if repo
                            .publish_recording(&idx_rec, mocker_payload, scene.as_deref())
                            .await
                            .is_err()
                        {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                    }
                }
                state.recent_traces.record_batch(
                    workspace_id,
                    Utc::now(),
                    &ingested_mocker_markers,
                );
            }
            if is_protobuf {
                protobuf_ok_response(&ExportTraceServiceResponse {
                    partial_success: None,
                })
            } else {
                Json(IngestResponse {
                    success: true,
                    ingested_count: count,
                    message: format!("Successfully ingested {count} spans"),
                })
                .into_response()
            }
        }
        Err(err) => {
            let msg = err.to_string();
            if err
                .downcast_ref::<softprobe_runtime::models::span::SpanValidationError>()
                .is_some()
                || msg.contains("invalid")
                || msg.contains("range")
                || msg.contains("exceeds")
            {
                (StatusCode::BAD_REQUEST, msg).into_response()
            } else {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(IngestResponse {
                        success: false,
                        ingested_count: 0,
                        message: format!("Ingestion failed: {msg}"),
                    }),
                )
                    .into_response()
            }
        }
    }
}

async fn is_service_dedup_enabled(
    repo: &crate::repo::ArexRepository,
    workspace_id: WorkspaceId,
    service_name: &str,
) -> Result<bool> {
    let cfg_id = format!("recording_fallback:{service_name}");
    let Some(cfg) = repo.get_control_config(workspace_id, &cfg_id).await? else {
        return Ok(false);
    };
    let flag = &cfg.payload["extras"]["sp.dedup.enabled"];
    Ok(flag.as_bool().unwrap_or_else(|| {
        flag.as_str()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("true"))
    }))
}

/// Handle `POST /v1/logs` (Protobuf, OTLP JSON, or Agent flat JSON) and emit P0 self-metrics.
pub async fn handle_otlp_logs_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let start = Instant::now();
    let body_size = body.len();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_ascii_lowercase();
    let is_protobuf = is_protobuf_content_type(&content_type);
    let ct_label = if is_protobuf {
        "application/x-protobuf"
    } else {
        "application/json"
    };
    let default_app_header = headers
        .get("sp-app-id")
        .or_else(|| headers.get("appId"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let parsed_batch: Result<(Vec<LogData>, &'static str, bool, usize), String> = if is_protobuf {
        match ExportLogsServiceRequest::decode(body.as_ref()) {
            Ok(req) => convert_otlp_logs_request(req).map(|logs| (logs, "otlp_protobuf", false, 0)),
            Err(e) => Err(format!("Protobuf decode failed: {e}")),
        }
    } else {
        match serde_json::from_slice::<Value>(&body) {
            Ok(val) => {
                if val.get("resourceLogs").is_some() {
                    match decode_otlp_logs_value(val) {
                        Ok(req) => {
                            convert_otlp_logs_request(req).map(|logs| (logs, "otlp_json", false, 0))
                        }
                        Err(e) => Err(format!("Invalid OTLP JSON: {e}")),
                    }
                } else {
                    let (logs, rejected) = convert_agent_flat_logs_json(&val, default_app_header);
                    Ok((logs, "agent_json", true, rejected))
                }
            }
            Err(e) => Err(format!("Invalid JSON: {e}")),
        }
    };

    let (mut logs, kind_label, is_agent_batch, rejected_count) = match parsed_batch {
        Ok(tuple) => tuple,
        Err(err_msg) => {
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "error",
                    kind: "unknown",
                    content_type: ct_label,
                    source_counts: &BTreeMap::new(),
                    forward_result: "failure",
                    duration_ms: start.elapsed().as_secs_f64() * 1000.0,
                },
            )
            .await;
            return (StatusCode::BAD_REQUEST, err_msg).into_response();
        }
    };

    let mut source_counts: BTreeMap<String, usize> = BTreeMap::new();
    for log in &mut logs {
        log.workspace_id = Some(workspace_auth.workspace_id.clone());
        log.agent_id = workspace_auth.agent_id.clone();
        if let Some(ref stamped_agent_name) = workspace_auth.agent_name {
            log.agent_name = Some(stamped_agent_name.clone());
        }
        let src = log
            .attributes
            .get("sp.source")
            .or_else(|| log.attributes.get("sp.log_source"))
            .or_else(|| log.resource_attributes.get("sp.source"))
            .cloned()
            .unwrap_or_else(|| "unknown".to_string());
        *source_counts.entry(src).or_insert(0) += 1;
    }
    if source_counts.is_empty() {
        source_counts.insert("unknown".to_string(), 0);
    }

    let ws = match state.thelake.workspace_for_auth(&workspace_auth).await {
        Ok(ws) => ws,
        Err(e) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("workspace unavailable: {e}"),
            )
                .into_response();
        }
    };

    let ingested_count = logs.len();
    let write_res = if logs.is_empty() {
        Ok(())
    } else {
        ws.ingest().add_logs(logs, body_size).await
    };
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

    match write_res {
        Ok(()) => {
            let fwd_res = if ingested_count == 0 {
                "skipped_empty"
            } else {
                "success"
            };
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "ok",
                    kind: kind_label,
                    content_type: ct_label,
                    source_counts: &source_counts,
                    forward_result: fwd_res,
                    duration_ms: elapsed_ms,
                },
            )
            .await;

            if is_protobuf {
                protobuf_ok_response(&ExportLogsServiceResponse {
                    partial_success: None,
                })
            } else if is_agent_batch {
                agent_flat_logs_response(ingested_count, rejected_count)
            } else {
                Json(IngestResponse {
                    success: true,
                    ingested_count,
                    message: format!("Successfully ingested {ingested_count} log records"),
                })
                .into_response()
            }
        }
        Err(e) => {
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "unavailable",
                    kind: kind_label,
                    content_type: ct_label,
                    source_counts: &source_counts,
                    forward_result: "failure",
                    duration_ms: elapsed_ms,
                },
            )
            .await;
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(IngestResponse {
                    success: false,
                    ingested_count: 0,
                    message: format!("Ingestion failed: {e}"),
                }),
            )
                .into_response()
        }
    }
}

/// Handle `POST /v1/metrics` (Protobuf or OTLP JSON) by bridging datapoints into `thelake` `logs`.
pub async fn handle_otlp_metrics_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_protobuf = is_protobuf_content_type(&content_type);

    if !is_protobuf && body.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "empty OTLP metrics payload"})),
        )
            .into_response();
    }

    let mut metric_logs = Vec::new();
    let mut rejected_data_points: i64 = 0;
    if is_protobuf {
        let Ok(req) = ExportMetricsServiceRequest::decode(body.as_ref()) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "Protobuf metrics decode failed"})),
            )
                .into_response();
        };
        let (converted, rejected) = convert_proto_metrics_to_logs(req, &workspace_auth);
        metric_logs = converted;
        rejected_data_points = rejected;
    } else if let Ok(json_val) = serde_json::from_slice::<Value>(&body) {
        if let Some(rm_arr) = json_val.get("resourceMetrics").and_then(Value::as_array) {
            metric_logs = convert_json_metrics_to_logs(rm_arr, &workspace_auth);
        }
    } else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "Malformed OTLP metrics payload"})),
        )
            .into_response();
    }

    let count = metric_logs.len();
    if !metric_logs.is_empty() {
        let ws = match state.thelake.workspace_for_auth(&workspace_auth).await {
            Ok(ws) => ws,
            Err(e) => {
                tracing::error!(
                    workspace_id = %workspace_auth.workspace_id,
                    error = %e,
                    "metrics workspace lookup failed (fail-closed 503)"
                );
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(IngestResponse {
                        success: false,
                        ingested_count: 0,
                        message: format!("workspace unavailable: {e}"),
                    }),
                )
                    .into_response();
            }
        };
        if let Err(e) = ws.ingest().add_logs(metric_logs, body.len()).await {
            tracing::error!(
                workspace_id = %workspace_auth.workspace_id,
                error = %e,
                "metrics log bridge write failed (fail-closed 503)"
            );
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(IngestResponse {
                    success: false,
                    ingested_count: 0,
                    message: format!("Metrics ingestion failed: {e}"),
                }),
            )
                .into_response();
        }
    }

    if is_protobuf {
        let partial_success = if rejected_data_points > 0 {
            Some(ExportMetricsPartialSuccess {
                rejected_data_points,
                error_message:
                    "unsupported OTLP metric data points (exponential_histogram/summary) skipped"
                        .to_string(),
            })
        } else {
            None
        };
        protobuf_ok_response(&ExportMetricsServiceResponse { partial_success })
    } else {
        (
            StatusCode::OK,
            Json(json!({"partialSuccess": {}, "acceptedPoints": count})),
        )
            .into_response()
    }
}

pub(crate) async fn otlp_metrics_ingest_handler(
    State(state): State<ArexState>,
    ingest: IngestWorkspace,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_otlp_metrics_http(&state, ingest.workspace_auth, &headers, body).await
}

/// Emit correlated `sp.source = "backend"` log line during replay execution so unified log queries
/// return all three sources (`agent`, `app`, `backend`) with non-empty attributes.
pub async fn emit_backend_replay_log(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
    trace_id: &str,
    replay_id: &str,
    plan_id: Option<&str>,
    plan_item_id: Option<&str>,
    message: String,
) {
    let now = Utc::now();
    let mut attrs = HashMap::new();
    attrs.insert("sp.source".to_string(), "backend".to_string());
    attrs.insert("sp.mode".to_string(), "replay".to_string());
    attrs.insert("sp.replay_id".to_string(), replay_id.to_string());
    attrs.insert(
        "logger_name".to_string(),
        "softprobe.replay.sender".to_string(),
    );
    attrs.insert("deployment.environment".to_string(), "local".to_string());
    attrs.insert("service.namespace".to_string(), "softprobe".to_string());
    if let Some(pid) = plan_id.filter(|s| !s.is_empty()) {
        attrs.insert("sp.plan_id".to_string(), pid.to_string());
    }
    if let Some(iid) = plan_item_id.filter(|s| !s.is_empty()) {
        attrs.insert("sp.plan_item_id".to_string(), iid.to_string());
    }

    let mut res_attrs = HashMap::new();
    res_attrs.insert("service.name".to_string(), "sp-backend".to_string());
    res_attrs.insert("sp.source".to_string(), "backend".to_string());
    res_attrs.insert("deployment.environment".to_string(), "local".to_string());
    res_attrs.insert("service.namespace".to_string(), "softprobe".to_string());

    let log_record = LogData {
        session_id: None,
        timestamp: now,
        observed_timestamp: Some(now),
        severity_number: 9,
        severity_text: "INFO".to_string(),
        body: message,
        attributes: attrs,
        resource_attributes: res_attrs,
        trace_id: if trace_id.trim().is_empty() {
            None
        } else {
            Some(trace_id.trim().to_string())
        },
        span_id: None,
        workspace_id: Some(workspace_auth.workspace_id.clone()),
        agent_id: None,
        agent_name: None,
    };

    if let Ok(ws) = thelake.workspace_for_auth(workspace_auth).await {
        let _ = ws.ingest().add_logs(vec![log_record], 256).await;
    }
}

struct LogIngestMetricsSample<'a> {
    status: &'a str,
    kind: &'a str,
    content_type: &'a str,
    source_counts: &'a BTreeMap<String, usize>,
    forward_result: &'a str,
    duration_ms: f64,
}

struct MetricLogRowSpec<'a> {
    timestamp: DateTime<Utc>,
    workspace_auth: &'a WorkspaceAuth,
    service_name: &'a str,
    metric_name: &'a str,
    metric_type: &'a str,
    metric_unit: &'a str,
    value: f64,
    count: Option<i64>,
    labels: HashMap<String, String>,
}

async fn emit_log_pipeline_p0_metrics(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
    sample: LogIngestMetricsSample<'_>,
) -> Result<()> {
    let ws = thelake.workspace_for_auth(workspace_auth).await?;
    let now = Utc::now();

    let mut req_labels = HashMap::new();
    req_labels.insert("status".to_string(), sample.status.to_string());
    req_labels.insert("kind".to_string(), sample.kind.to_string());
    req_labels.insert("content_type".to_string(), sample.content_type.to_string());

    let mut points = Vec::with_capacity(3 + sample.source_counts.len());
    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.ingest.requests",
        metric_type: "sum",
        metric_unit: "",
        value: 1.0,
        count: None,
        labels: req_labels,
    }));

    for (src, cnt) in sample.source_counts {
        let mut rec_labels = HashMap::new();
        rec_labels.insert("kind".to_string(), sample.kind.to_string());
        rec_labels.insert("source".to_string(), src.clone());
        points.push(build_metric_log_row(MetricLogRowSpec {
            timestamp: now,
            workspace_auth,
            service_name: "sp-backend",
            metric_name: "sp.logs.ingest.records",
            metric_type: "sum",
            metric_unit: "",
            value: *cnt as f64,
            count: None,
            labels: rec_labels,
        }));
    }

    let mut fwd_labels = HashMap::new();
    fwd_labels.insert("result".to_string(), sample.forward_result.to_string());
    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.forward.results",
        metric_type: "sum",
        metric_unit: "",
        value: 1.0,
        count: None,
        labels: fwd_labels,
    }));

    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.forward.duration_ms",
        metric_type: "histogram",
        metric_unit: "ms",
        value: sample.duration_ms.max(0.001),
        count: Some(1),
        labels: HashMap::new(),
    }));

    ws.ingest().add_logs(points, 512).await
}

fn build_metric_log_row(mut spec: MetricLogRowSpec<'_>) -> LogData {
    spec.labels
        .insert("sp.signal".to_string(), "metric".to_string());
    spec.labels
        .insert("sp.metric.name".to_string(), spec.metric_name.to_string());
    spec.labels
        .insert("sp.metric.type".to_string(), spec.metric_type.to_string());
    spec.labels
        .insert("sp.metric.unit".to_string(), spec.metric_unit.to_string());
    spec.labels
        .insert("sp.metric.value".to_string(), spec.value.to_string());
    if let Some(c) = spec.count {
        spec.labels.insert("count".to_string(), c.to_string());
    }

    let mut res = HashMap::new();
    res.insert("service.name".to_string(), spec.service_name.to_string());

    LogData {
        session_id: None,
        timestamp: spec.timestamp,
        observed_timestamp: Some(spec.timestamp),
        severity_number: 9,
        severity_text: "INFO".to_string(),
        body: spec.metric_name.to_string(),
        attributes: spec.labels,
        resource_attributes: res,
        trace_id: None,
        span_id: None,
        workspace_id: Some(spec.workspace_auth.workspace_id.clone()),
        agent_id: spec.workspace_auth.agent_id.clone(),
        agent_name: spec.workspace_auth.agent_name.clone(),
    }
}

fn format_iso_utc(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// Apply active `SensitivePolicy` `fieldNameRules` and `regexRules` for `app_id` onto display text.
pub async fn apply_sensitive_policies_to_text(
    state: &ArexState,
    workspace_id: WorkspaceId,
    app_id: Option<&str>,
    raw: &str,
) -> String {
    if raw.is_empty() || raw.len() > 1_000_000 {
        return raw.to_string();
    }
    let Some(repo) = state.repo.as_ref() else {
        return raw.to_string();
    };
    let configs = repo
        .list_control_configs(workspace_id, "sensitive_policy", None)
        .await
        .unwrap_or_default();
    if configs.is_empty() {
        return raw.to_string();
    }

    let app_clean = app_id.map(str::trim).filter(|s| !s.is_empty());
    let mut field_names_lower = BTreeSet::new();
    let mut field_name_regexes: Vec<Regex> = Vec::new();
    let mut compiled_regexes: Vec<(Regex, String)> = Vec::new();

    for rec in configs {
        let enabled = rec
            .payload
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !enabled {
            continue;
        }
        if let Some(target_app) = app_clean {
            if let Some(sel) = rec.payload.get("selector") {
                let single_app = sel
                    .get("appId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let app_list = sel.get("appIds").and_then(Value::as_array);
                if let Some(sa) = single_app {
                    if sa != target_app {
                        continue;
                    }
                } else if let Some(arr) = app_list {
                    let non_empty: Vec<&str> = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect();
                    if !non_empty.is_empty() && !non_empty.contains(&target_app) {
                        continue;
                    }
                }
            }
        }
        let Some(spec) = rec.payload.get("spec") else {
            continue;
        };
        if let Some(rules) = spec.get("fieldNameRules").and_then(Value::as_array) {
            for r in rules {
                if let Some(names) = r.get("fieldNames").and_then(Value::as_array) {
                    for n in names.iter().filter_map(Value::as_str) {
                        field_names_lower.insert(n.trim().to_ascii_lowercase());
                    }
                }
                if let Some(single) = r.get("fieldName").and_then(Value::as_str) {
                    field_names_lower.insert(single.trim().to_ascii_lowercase());
                }
                if let Some(pat) = r.get("pattern").and_then(Value::as_str) {
                    if let Ok(re) = Regex::new(pat) {
                        field_name_regexes.push(re);
                    }
                }
            }
        }
        if let Some(rr) = spec.get("regexRules").and_then(Value::as_array) {
            for r in rr {
                if let Some(pat) = r.get("pattern").and_then(Value::as_str) {
                    if let Ok(re) = Regex::new(pat) {
                        let repl = r
                            .get("replacement")
                            .and_then(Value::as_str)
                            .unwrap_or("[REDACTED]")
                            .to_string();
                        compiled_regexes.push((re, repl));
                    }
                }
            }
        }
    }

    let mut out = if !field_names_lower.is_empty() || !field_name_regexes.is_empty() {
        let trimmed = raw.trim();
        if (trimmed.starts_with('{') && trimmed.ends_with('}'))
            || (trimmed.starts_with('[') && trimmed.ends_with(']'))
        {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
                mask_json_fields_in_place(&mut parsed, &field_names_lower, &field_name_regexes);
                serde_json::to_string(&parsed).unwrap_or_else(|_| raw.to_string())
            } else {
                raw.to_string()
            }
        } else {
            raw.to_string()
        }
    } else {
        raw.to_string()
    };

    for (re, repl) in &compiled_regexes {
        out = re.replace_all(&out, repl.as_str()).into_owned();
    }
    out
}

fn mask_json_fields_in_place(
    val: &mut Value,
    field_names_lower: &BTreeSet<String>,
    field_name_regexes: &[Regex],
) {
    match val {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                let k_trim = k.trim();
                let matched = field_names_lower.contains(&k_trim.to_ascii_lowercase())
                    || field_name_regexes.iter().any(|re| re.is_match(k_trim));
                if matched {
                    *v = json!("***");
                } else {
                    mask_json_fields_in_place(v, field_names_lower, field_name_regexes);
                }
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                mask_json_fields_in_place(item, field_names_lower, field_name_regexes);
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if (t.starts_with('{') && t.ends_with('}')) || (t.starts_with('[') && t.ends_with(']'))
            {
                if let Ok(mut inner) = serde_json::from_str::<Value>(t) {
                    mask_json_fields_in_place(&mut inner, field_names_lower, field_name_regexes);
                    if let Ok(re_ser) = serde_json::to_string(&inner) {
                        *s = re_ser;
                    }
                }
            }
        }
        _ => {}
    }
}

/// Query all mocker rows (`Servlet` + dependencies) for `trace_id` from DuckLake `traces`,
/// hydrating entry-point tags from `rolling_case_index`.
pub async fn load_rolling_mockers_for_trace(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: &str,
) -> Vec<Value> {
    load_rolling_mockers_for_trace_for_service(state, bound, trace_id, None).await
}

pub async fn load_rolling_mockers_for_trace_for_service(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: &str,
    service_name: Option<&str>,
) -> Vec<Value> {
    let ctx = WorkspaceContext::from_bound(bound);
    load_rolling_mockers_for_trace_with_context(state, &ctx, trace_id, service_name).await
}

pub async fn load_rolling_mockers_for_trace_with_context(
    state: &ArexState,
    ctx: &WorkspaceContext,
    trace_id: &str,
    service_name: Option<&str>,
) -> Vec<Value> {
    load_rolling_mockers_for_trace_inner(state, ctx, trace_id, service_name, true).await
}

async fn query_lake_mockers_once(
    engine: &softprobe_runtime::query::QueryEngine,
    trace_id: &str,
    clean_service: Option<&str>,
    window: QueryWindow,
    visible_entry_ids: &HashMap<String, &RollingCaseIndexRecord>,
) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(res) = handle_typed_lake_result(
        "mockers_by_trace",
        engine
            .mockers_by_trace(trace_id, clean_service, window)
            .await,
    ) else {
        return out;
    };
    // This query covers one workspace and trace. A retry can append the same span
    // to TheLake after an index failure, but replay must consume that call only once.
    let mut seen = HashSet::new();
    for row in &res.rows {
        let Some(mut mocker_json) = map_ducklake_mocker_row(row) else {
            continue;
        };
        let service = mocker_json["appId"].as_str().unwrap_or_default().trim();
        if clean_service.is_some_and(|want| !service.is_empty() && service != want) {
            continue;
        }
        if let Some(span) = mocker_json["spanId"].as_str().filter(|v| !v.is_empty()) {
            if !seen.insert((service.to_owned(), span.to_owned())) {
                continue;
            }
        }
        let cat_name = mocker_json
            .get("categoryType")
            .and_then(|c| c.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let is_entry = lookup_mock_category(cat_name)
            .map(|c| c.entry_point)
            .unwrap_or(false);
        if is_entry {
            let rid = mocker_json.get("id").and_then(Value::as_str).unwrap_or("");
            let Some(idx_rec) = visible_entry_ids.get(rid) else {
                continue;
            };
            if let Some(obj) = mocker_json.as_object_mut() {
                obj.insert("tags".to_string(), idx_rec.tags.clone());
            }
        }
        out.push(mocker_json);
    }
    out
}

async fn load_rolling_mockers_for_trace_inner(
    state: &ArexState,
    ctx: &WorkspaceContext,
    trace_id: &str,
    service_name: Option<&str>,
    wait_for_fresh_ingest: bool,
) -> Vec<Value> {
    let clean_service = service_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(repo) = state.repo.as_ref() else {
        return Vec::new();
    };
    let idx_rows = repo
        .list_rolling_case_index(
            ctx.workspace_id,
            &RollingCaseQuery {
                service_name: clean_service.clone(),
                trace_id: Some(trace_id.to_string()),
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    if idx_rows.is_empty() {
        return Vec::new();
    }

    let min_ms = idx_rows
        .iter()
        .map(|r| r.creation_time)
        .min()
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let max_ms = idx_rows.iter().map(|r| r.end_time).max().unwrap_or(min_ms);
    let from_dt = DateTime::from_timestamp_millis(min_ms - 3_600_000)
        .unwrap_or_else(|| Utc::now() - ChronoDuration::days(7));
    let to_dt = DateTime::from_timestamp_millis(max_ms + 3_600_000)
        .unwrap_or_else(|| Utc::now() + ChronoDuration::hours(1))
        .max(from_dt);

    let visible_entry_ids: HashMap<String, &RollingCaseIndexRecord> =
        idx_rows.iter().map(|r| (r.record_id.clone(), r)).collect();

    let all_expected_present = |loaded: &[Value]| -> bool {
        if loaded.is_empty() {
            return false;
        }
        !state.recent_traces.has_missing_records(
            ctx.workspace_id,
            trace_id,
            clean_service.as_deref(),
            loaded,
        )
    };

    let mut out = Vec::new();
    let window = QueryWindow::try_new(from_dt, to_dt).ok();
    let engine = workspace_query_engine(state, &ctx.workspace_auth).await;
    if let (Some(w), Some(eng)) = (window, engine.as_ref()) {
        out = query_lake_mockers_once(
            eng,
            trace_id,
            clean_service.as_deref(),
            w,
            &visible_entry_ids,
        )
        .await;

        if wait_for_fresh_ingest && !all_expected_present(&out) {
            let flush_ms = (state
                .thelake
                .workspaces
                .config()
                .ingest
                .flush_interval_seconds as i64)
                .saturating_mul(1_000);
            // Uncorrelated traces wait in TraceCorrelator up to its 2s window before Parquet commit.
            let max_wait_ms = (flush_ms + 4_500).clamp(4_500, 15_000);
            let idx_newest = idx_rows.iter().map(|r| r.updated_at).max();
            loop {
                let snap_newest = state
                    .recent_traces
                    .snapshot(ctx.workspace_id, trace_id, clean_service.as_deref())
                    .map(|s| s.last_ingest_at);
                let Some(newest_ingest) = idx_newest.into_iter().chain(snap_newest).max() else {
                    break;
                };
                let age_ms = (Utc::now() - newest_ingest).num_milliseconds();
                if !(-5_000..max_wait_ms).contains(&age_ms) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if let Some(w_retry) = window {
                    out = query_lake_mockers_once(
                        eng,
                        trace_id,
                        clean_service.as_deref(),
                        w_retry,
                        &visible_entry_ids,
                    )
                    .await;
                    if all_expected_present(&out) {
                        break;
                    }
                } else {
                    break;
                }
            }
        }
    }

    if out.is_empty() {
        for idx in &idx_rows {
            out.push(lean_rolling_index_to_mocker_json(idx));
        }
    }
    let Ok(invalid) = repo
        .invalid_recordings(ctx.workspace_id, &[trace_id.to_owned()])
        .await
    else {
        return Vec::new();
    };
    out.retain(|m| {
        let service = m["appId"].as_str().unwrap_or_default();
        let segment = m["segmentId"]
            .as_str()
            .or(m["spanId"].as_str())
            .unwrap_or_default();
        !invalidated(&invalid, service, trace_id, segment)
    });
    out
}

/// Hydrate a page of `RollingCaseIndexRecord` rows with full payloads from DuckLake `traces`.
pub async fn hydrate_rolling_entry_points(
    state: &ArexState,
    bound: &BoundWorkspace,
    idx_rows: &[RollingCaseIndexRecord],
) -> Vec<Value> {
    if idx_rows.is_empty() {
        return Vec::new();
    }
    let ctx = WorkspaceContext::from_bound(bound);
    let mut by_trace_cache: HashMap<(String, String), Vec<Value>> = HashMap::new();
    let mut out = Vec::with_capacity(idx_rows.len());
    for idx in idx_rows {
        let key = (idx.trace_id.clone(), idx.service_name.as_str().to_string());
        let trace_mockers = if let Some(cached) = by_trace_cache.get(&key) {
            cached.clone()
        } else {
            let loaded = load_rolling_mockers_for_trace_inner(
                state,
                &ctx,
                &idx.trace_id,
                Some(idx.service_name.as_str()),
                false,
            )
            .await;
            by_trace_cache.insert(key, loaded.clone());
            loaded
        };
        if let Some(mut found) = trace_mockers
            .into_iter()
            .find(|m| m.get("id").and_then(Value::as_str) == Some(idx.record_id.as_str()))
        {
            if let Some(obj) = found.as_object_mut() {
                obj.insert("tags".to_string(), idx.tags.clone());
            }
            out.push(found);
        } else {
            out.push(lean_rolling_index_to_mocker_json(idx));
        }
    }
    out
}

pub fn is_lean_rolling_placeholder(mocker: &Value) -> bool {
    let req_body_null = mocker
        .pointer("/targetRequest/body")
        .is_none_or(Value::is_null);
    let resp_body_null = mocker
        .pointer("/targetResponse/body")
        .is_none_or(Value::is_null);
    let req_attrs_empty = mocker
        .pointer("/targetRequest/attributes")
        .and_then(Value::as_object)
        .is_none_or(serde_json::Map::is_empty);
    let resp_attrs_empty = mocker
        .pointer("/targetResponse/attributes")
        .and_then(Value::as_object)
        .is_none_or(serde_json::Map::is_empty);
    req_body_null && resp_body_null && req_attrs_empty && resp_attrs_empty
}

pub fn lean_rolling_index_to_mocker_json(idx: &RollingCaseIndexRecord) -> Value {
    let cat = lookup_mock_category(&idx.category).unwrap_or(CategoryType {
        name: idx.category.clone(),
        entry_point: true,
        skip_comparison: false,
    });
    json!({
        "id": idx.record_id,
        "recordId": idx.record_id,
        "appId": idx.service_name.as_str(),
        "traceId": idx.trace_id,
        "spanId": idx.span_id,
        "sessionId": idx.session_id,
        "categoryType": cat,
        "operationName": idx.operation_name,
        "creationTime": idx.creation_time,
        "createTime": idx.creation_time,
        "recordEnvironment": idx.record_environment,
        "recordVersion": idx.record_version,
        "tags": idx.tags,
        "targetRequest": {"body": Value::Null, "attributes": {}},
        "targetResponse": {"body": Value::Null, "attributes": {}},
    })
}

/// Query dependency operations & counts in DuckLake `traces` for `app_id`.
pub async fn query_lake_mocker_ops(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: &str,
    begin_ms: Option<i64>,
    end_ms: Option<i64>,
) -> Vec<(String, String, usize)> {
    let now = Utc::now();
    let from_dt = begin_ms
        .and_then(DateTime::from_timestamp_millis)
        .map(|dt| dt - ChronoDuration::hours(1))
        .unwrap_or_else(|| now - ChronoDuration::days(7));
    let to_dt = end_ms
        .and_then(DateTime::from_timestamp_millis)
        .map(|dt| dt + ChronoDuration::hours(1))
        .unwrap_or_else(|| now + ChronoDuration::hours(1))
        .max(from_dt);

    let (Ok(window), Some(engine)) = (
        QueryWindow::try_new(from_dt, to_dt),
        workspace_query_engine(state, &bound.workspace_auth).await,
    ) else {
        return Vec::new();
    };
    let Some(res) = handle_typed_lake_result(
        "mocker_dep_ops",
        engine.mocker_dep_ops(app_id, window).await,
    ) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for row in &res.rows {
        let cat = row.first().and_then(Value::as_str).unwrap_or("").trim();
        let op = row.get(1).and_then(Value::as_str).unwrap_or("").trim();
        let cnt = row
            .get(2)
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(0) as usize;
        if !cat.is_empty() && !op.is_empty() && cnt > 0 {
            out.push((cat.to_string(), op.to_string(), cnt));
        }
    }
    out
}

/// Lookup a single mocker by `span_id` from DuckLake `traces`, verifying `rolling_case_index` visibility.
pub async fn query_rolling_mocker_by_span_id(
    state: &ArexState,
    bound: &BoundWorkspace,
    span_id: &str,
) -> Option<Value> {
    let now = Utc::now();
    let from_dt = now - ChronoDuration::days(14);
    let to_dt = now + ChronoDuration::hours(1);
    let window = QueryWindow::try_new(from_dt, to_dt).ok()?;
    let engine = workspace_query_engine(state, &bound.workspace_auth).await?;
    let res = handle_typed_lake_result(
        "mocker_by_span",
        engine.mocker_by_span(span_id, window).await,
    )?;
    let row = res.rows.first()?;
    let mocker = map_ducklake_mocker_row(row)?;
    let trace_id = mocker.get("traceId").and_then(Value::as_str)?;

    let repo = state.repo.as_ref()?;
    let visible = repo
        .count_rolling_case_index(
            bound.workspace_id,
            &RollingCaseQuery {
                trace_id: Some(trace_id.to_string()),
                limit: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap_or(0);
    if visible <= 0 {
        return None;
    }
    Some(mocker)
}

/// Query traces belonging to `session_id` from DuckLake `traces` + `rolling_case_index`.
pub async fn query_session_traces(
    state: &ArexState,
    bound: &BoundWorkspace,
    session_id: &str,
) -> Vec<Value> {
    let now = Utc::now();
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let typed_res = match (
        QueryWindow::try_new(
            now - ChronoDuration::days(14),
            now + ChronoDuration::hours(1),
        ),
        workspace_query_engine(state, &bound.workspace_auth).await,
    ) {
        (Ok(window), Some(engine)) => handle_typed_lake_result(
            "session_traces",
            engine.session_traces(session_id, window).await,
        ),
        _ => None,
    };
    if let Some(res) = typed_res {
        for r in &res.rows {
            if let Some(tid) = r.first().and_then(Value::as_str).filter(|s| !s.is_empty()) {
                seen.insert(tid.to_string());
                out.push(json!({
                    "traceId": tid,
                    "startTime": r.get(1),
                    "spanCount": r.get(2).and_then(Value::as_i64).unwrap_or(1),
                }));
            }
        }
    }
    out
}

/// `GET /api/recorder/logs` implementation against DuckLake `logs`.
pub async fn query_recorder_logs(
    state: &ArexState,
    bound: &BoundWorkspace,
    params: &BTreeMap<String, String>,
) -> Response {
    let mut trace_id = params
        .get("trace_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut source = params
        .get("source")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut exact_service_name: Option<String> = None;
    let mut exact_logger_name: Option<String> = None;
    let mut map_filters: BTreeMap<String, String> = BTreeMap::new();

    for (raw_k, raw_v) in params {
        let Some(f_key) = raw_k.strip_prefix("f.") else {
            continue;
        };
        let norm_k = normalize_telemetry_key(f_key);
        if REJECT_AS_LOG_FILTER_KEYS.contains(&norm_k.as_str()) {
            return envelope_err(
                RESPONSE_CODE_PARAM_INVALID,
                format!("filter key `{f_key}` is reserved; pass phase parameter directly"),
            );
        }
        if matches!(norm_k.as_str(), "timestamp" | "body" | "span_id")
            || HIGH_CARDINALITY_DENY_KEYS.contains(&norm_k.as_str())
        {
            return envelope_err(
                RESPONSE_CODE_PARAM_INVALID,
                format!("non-filterable column or high-cardinality key `{f_key}`"),
            );
        }
        if norm_k == "trace_id" {
            if let Some(ref existing) = trace_id {
                if existing != raw_v.trim() {
                    return envelope_err(
                        RESPONSE_CODE_PARAM_INVALID,
                        "conflicting trace_id filter",
                    );
                }
            } else {
                trace_id = Some(raw_v.trim().to_string());
            }
        } else if norm_k == "source" || norm_k == "sp_source" {
            if let Some(ref existing) = source {
                if existing != raw_v.trim() {
                    return envelope_err(RESPONSE_CODE_PARAM_INVALID, "conflicting source filter");
                }
            } else {
                source = Some(raw_v.trim().to_string());
            }
        } else if norm_k == "service_name" {
            exact_service_name = Some(raw_v.trim().to_string());
        } else if norm_k == "logger_name" {
            exact_logger_name = Some(raw_v.trim().to_string());
        } else {
            map_filters.insert(norm_k, raw_v.trim().to_string());
        }
    }

    if trace_id.is_none() && source.is_none() {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "either trace_id or source is required",
        );
    }

    let win = match resolve_telemetry_window(
        params.get("since").map(String::as_str),
        params.get("until").map(String::as_str),
    ) {
        Ok(win) => win,
        Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
    };
    let since_iso = format_iso_utc(win.since);
    let until_iso = format_iso_utc(win.reported_until);
    let window = match QueryWindow::try_new(win.since, win.sql_until) {
        Ok(w) => w,
        Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
    };

    let title_filter = params
        .get("title")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let severity_filter = params
        .get("severity")
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty());
    let replay_id_filter = params
        .get("replay_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plan_id_filter = params
        .get("plan_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plan_item_id_filter = params
        .get("plan_item_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mode_filter = params
        .get("mode")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut out_rows = Vec::new();
    let typed_res = if let Some(engine) = workspace_query_engine(state, &bound.workspace_auth).await
    {
        if let Some(ref tid) = trace_id {
            handle_typed_lake_result("logs_by_trace", engine.logs_by_trace(tid, window).await)
        } else if let Some(ref src) = source {
            handle_typed_lake_result("logs_by_source", engine.logs_by_source(src, window).await)
        } else {
            None
        }
    } else {
        None
    };
    if let Some(res) = typed_res {
        for r in &res.rows {
            let ts = r.first().and_then(Value::as_str).unwrap_or("");
            let sev = r.get(1).and_then(Value::as_str).unwrap_or("INFO");
            let body_txt = r.get(2).and_then(Value::as_str).unwrap_or("");
            let col_tid = r.get(3).and_then(Value::as_str).unwrap_or("");
            let col_sid = r.get(4).and_then(Value::as_str).unwrap_or("");
            let col_logger = r.get(5).and_then(Value::as_str).unwrap_or("");
            let col_svc = r.get(6).and_then(Value::as_str).unwrap_or("");
            let col_env = r.get(7).and_then(Value::as_str).unwrap_or("");
            let raw_attrs = r.get(8).and_then(Value::as_str).unwrap_or("{}");
            let raw_res_attrs = r.get(9).and_then(Value::as_str).unwrap_or("{}");

            let mut merged_attrs = parse_duck_map_text(raw_res_attrs);
            for (k, v) in parse_duck_map_text(raw_attrs) {
                merged_attrs.insert(k, v);
            }
            if !col_env.is_empty() {
                merged_attrs
                    .entry("deployment_environment".to_string())
                    .or_insert_with(|| col_env.to_string());
            }

            let row_tid = if !col_tid.is_empty() {
                col_tid.to_string()
            } else {
                merged_attrs.get("trace_id").cloned().unwrap_or_default()
            };
            if let Some(ref want_tid) = trace_id {
                if &row_tid != want_tid {
                    continue;
                }
            }

            let row_source = merged_attrs
                .get("sp_source")
                .or_else(|| merged_attrs.get("sp_log_source"))
                .or_else(|| merged_attrs.get("source"))
                .cloned()
                .unwrap_or_default();
            if let Some(ref want_src) = source {
                if !row_source.eq_ignore_ascii_case(want_src) {
                    continue;
                }
            }

            let row_svc = if !col_svc.is_empty() {
                col_svc.to_string()
            } else {
                merged_attrs
                    .get("service_name")
                    .or_else(|| merged_attrs.get("sp_app_id"))
                    .cloned()
                    .unwrap_or_default()
            };
            if let Some(ref want_svc) = exact_service_name {
                if &row_svc != want_svc {
                    continue;
                }
            }

            let row_logger = if !col_logger.is_empty() {
                col_logger.to_string()
            } else {
                merged_attrs
                    .get("logger_name")
                    .or_else(|| merged_attrs.get("sp_title"))
                    .cloned()
                    .unwrap_or_default()
            };
            if let Some(ref want_logger) = exact_logger_name {
                if &row_logger != want_logger {
                    continue;
                }
            }
            if let Some(ref want_title) = title_filter {
                if !row_logger.to_ascii_lowercase().contains(want_title) {
                    continue;
                }
            }
            if let Some(ref want_sev) = severity_filter {
                if !sev.eq_ignore_ascii_case(want_sev) {
                    continue;
                }
            }
            if !map_filters
                .iter()
                .all(|(fk, fv)| merged_attrs.get(fk).map(String::as_str) == Some(fv.as_str()))
            {
                continue;
            }

            let row_replay_id = merged_attrs
                .get("sp_replay_id")
                .or_else(|| merged_attrs.get("replay_id"))
                .map(String::as_str)
                .filter(|s| !s.is_empty());
            let row_plan_id = merged_attrs
                .get("sp_plan_id")
                .or_else(|| merged_attrs.get("plan_id"))
                .map(String::as_str)
                .filter(|s| !s.is_empty());
            let row_plan_item_id = merged_attrs
                .get("sp_plan_item_id")
                .or_else(|| merged_attrs.get("plan_item_id"))
                .map(String::as_str)
                .filter(|s| !s.is_empty());

            let effective_mode = merged_attrs
                .get("sp_mode")
                .or_else(|| merged_attrs.get("mode"))
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(if row_replay_id.is_some() {
                    "replay"
                } else {
                    "record"
                });

            // Phase filter semantics:
            // - `replay_id=X` keeps baseline (`row_replay_id.is_none()`) + rows with `row_replay_id == Some(X)`.
            // - `mode=replay` keeps only `effective_mode == "replay"`.
            if let Some(want_rid) = replay_id_filter {
                if let Some(actual_rid) = row_replay_id {
                    if actual_rid != want_rid {
                        continue;
                    }
                }
            }
            if let Some(want_pid) = plan_id_filter {
                if row_plan_id != Some(want_pid) {
                    continue;
                }
            }
            if let Some(want_iid) = plan_item_id_filter {
                if row_plan_item_id != Some(want_iid) {
                    continue;
                }
            }
            if let Some(ref want_mode) = mode_filter {
                if !effective_mode.eq_ignore_ascii_case(want_mode) {
                    continue;
                }
            }

            let mut obj = serde_json::Map::new();
            obj.insert("timestamp".to_string(), json!(ts));
            obj.insert("severity".to_string(), json!(sev));
            obj.insert("body".to_string(), json!(body_txt));
            if !row_logger.is_empty() {
                obj.insert("logger_name".to_string(), json!(row_logger));
            }
            if !row_svc.is_empty() {
                obj.insert("service_name".to_string(), json!(row_svc));
            }
            if !row_source.is_empty() {
                obj.insert("sp_source".to_string(), json!(row_source));
                obj.insert("source".to_string(), json!(row_source));
            }
            if !row_tid.is_empty() {
                obj.insert("trace_id".to_string(), json!(row_tid));
            }
            if !col_sid.is_empty() {
                obj.insert("span_id".to_string(), json!(col_sid));
            }
            if let Some(rid) = row_replay_id {
                obj.insert("sp_replay_id".to_string(), json!(rid));
                obj.insert("replay_id".to_string(), json!(rid));
            }
            if let Some(pid) = row_plan_id {
                obj.insert("sp_plan_id".to_string(), json!(pid));
                obj.insert("plan_id".to_string(), json!(pid));
            }
            if let Some(iid) = row_plan_item_id {
                obj.insert("sp_plan_item_id".to_string(), json!(iid));
                obj.insert("plan_item_id".to_string(), json!(iid));
            }
            obj.insert("effective_mode".to_string(), json!(effective_mode));
            obj.insert(
                "attributes".to_string(),
                serde_json::to_value(&merged_attrs).unwrap_or_else(|_| json!({})),
            );
            out_rows.push(Value::Object(obj));
        }
    }

    let lookup_type = if trace_id.is_some() {
        "trace"
    } else {
        "source"
    };
    let lookup_val = trace_id
        .as_deref()
        .or(source.as_deref())
        .unwrap_or_default();

    (
        StatusCode::OK,
        Json(json!({
            "lookup": {
                "type": lookup_type,
                "value": lookup_val,
                "windows": [{"since": since_iso, "until": until_iso}],
                "filters": params,
            },
            "rows": out_rows,
            "warnings": [],
        })),
    )
        .into_response()
}

/// `GET /api/recorder/metrics` implementation against DuckLake `logs` (`sp.signal = 'metric'`).
pub async fn query_recorder_metrics(
    state: &ArexState,
    bound: &BoundWorkspace,
    params: &BTreeMap<String, String>,
) -> Response {
    let Some(metric_name) = params
        .get("metric_name")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "metric_name is required");
    };

    let win = match resolve_telemetry_window(
        params.get("since").map(String::as_str),
        params.get("until").map(String::as_str),
    ) {
        Ok(win) => win,
        Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
    };
    let since_iso = format_iso_utc(win.since);
    let until_iso = format_iso_utc(win.reported_until);
    let window = match QueryWindow::try_new(win.since, win.sql_until) {
        Ok(w) => w,
        Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
    };

    let mut exact_service_name: Option<String> = None;
    let mut exact_metric_type: Option<String> = None;
    let mut map_filters: BTreeMap<String, String> = BTreeMap::new();

    for (raw_k, raw_v) in params {
        if matches!(raw_k.as_str(), "metric_name" | "since" | "until") {
            continue;
        }
        let clean_k = raw_k.strip_prefix("f.").unwrap_or(raw_k.as_str());
        let norm_k = normalize_telemetry_key(clean_k);
        if matches!(
            norm_k.as_str(),
            "value" | "count" | "sum" | "timestamp" | "trace_id" | "span_id"
        ) || HIGH_CARDINALITY_DENY_KEYS.contains(&norm_k.as_str())
        {
            return envelope_err(
                RESPONSE_CODE_PARAM_INVALID,
                format!("non-filterable metric key `{raw_k}`"),
            );
        }
        if norm_k == "service_name" {
            exact_service_name = Some(raw_v.trim().to_string());
        } else if norm_k == "metric_type" {
            exact_metric_type = Some(raw_v.trim().to_string());
        } else {
            map_filters.insert(norm_k, raw_v.trim().to_string());
        }
    }

    let mut out_rows = Vec::new();
    let typed_res = match workspace_query_engine(state, &bound.workspace_auth).await {
        Some(engine) => handle_typed_lake_result(
            "metrics_by_name",
            engine.metrics_by_name(metric_name, window).await,
        ),
        None => None,
    };
    if let Some(res) = typed_res {
        for r in &res.rows {
            let ts = r.first().and_then(Value::as_str).unwrap_or("");
            let m_name = r.get(1).and_then(Value::as_str).unwrap_or(metric_name);
            let m_type = r.get(2).and_then(Value::as_str).unwrap_or("sum");
            let val = r
                .get(3)
                .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
                .unwrap_or(0.0);
            let unit = r.get(4).and_then(Value::as_str).unwrap_or("");
            let col_svc = r.get(5).and_then(Value::as_str).unwrap_or("");
            let raw_attrs = r.get(6).and_then(Value::as_str).unwrap_or("{}");
            let raw_res = r.get(7).and_then(Value::as_str).unwrap_or("{}");

            let mut merged = parse_duck_map_text(raw_res);
            for (k, v) in parse_duck_map_text(raw_attrs) {
                merged.insert(k, v);
            }
            let svc = if !col_svc.is_empty() {
                col_svc.to_string()
            } else {
                merged.get("service_name").cloned().unwrap_or_default()
            };
            for env_k in INTERNAL_METRIC_ENVELOPE_KEYS {
                merged.remove(*env_k);
            }

            if let Some(ref want_svc) = exact_service_name {
                if &svc != want_svc {
                    continue;
                }
            }
            if let Some(ref want_mt) = exact_metric_type {
                if !m_type.eq_ignore_ascii_case(want_mt) {
                    continue;
                }
            }
            if !map_filters
                .iter()
                .all(|(fk, fv)| merged.get(fk).map(String::as_str) == Some(fv.as_str()))
            {
                continue;
            }

            out_rows.push(json!({
                "timestamp": ts,
                "metric_name": m_name,
                "metric_type": m_type,
                "metric_unit": unit,
                "service_name": svc,
                "attributes": merged,
                "value": val,
            }));
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "lookup": {
                "metric_name": metric_name,
                "windows": [{"since": since_iso, "until": until_iso}],
                "filters": params,
            },
            "rows": out_rows,
            "warnings": [],
        })),
    )
        .into_response()
}

/// `GET /api/recorder/logs/schema` and `GET /api/recorder/metrics/schema`.
pub async fn query_recorder_schema(
    state: &ArexState,
    bound: &BoundWorkspace,
    is_metrics: bool,
    params: &BTreeMap<String, String>,
) -> Response {
    let since_opt = params
        .get("since")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let until_opt = params
        .get("until")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if since_opt.is_some() != until_opt.is_some() {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "since and until must be provided together",
        );
    }

    let observed_keys = if let (Some(s_raw), Some(u_raw)) = (since_opt, until_opt) {
        let win = match resolve_telemetry_window(Some(s_raw), Some(u_raw)) {
            Ok(w) => w,
            Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
        };
        let window = match QueryWindow::try_new(win.since, win.sql_until) {
            Ok(w) => w,
            Err(msg) => return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg),
        };
        let mut keys = BTreeSet::new();
        let typed_res = match workspace_query_engine(state, &bound.workspace_auth).await {
            Some(engine) => handle_typed_lake_result(
                "observed_attribute_keys",
                engine.observed_attribute_keys(is_metrics, window).await,
            ),
            None => None,
        };
        if let Some(res) = typed_res {
            for r in &res.rows {
                for cell in [r.first(), r.get(1)].into_iter().flatten() {
                    if let Some(txt) = cell.as_str() {
                        for k in parse_duck_map_text(txt).into_keys() {
                            if is_metrics && INTERNAL_METRIC_ENVELOPE_KEYS.contains(&k.as_str()) {
                                continue;
                            }
                            keys.insert(k);
                        }
                    }
                }
            }
        }
        Some(keys.into_iter().collect::<Vec<_>>())
    } else {
        None
    };

    let mut out = if is_metrics {
        let mut deny = HIGH_CARDINALITY_DENY_KEYS
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>();
        deny.push("trace_id".to_string());
        deny.sort();
        json!({
            "dataset": "metrics",
            "identity": {
                "keys": ["metric_name"],
                "match": "all",
                "closed_sets": {}
            },
            "promoted_columns": [
                {"name": "timestamp", "type": "TIMESTAMP", "filterable": false},
                {"name": "metric_name", "type": "VARCHAR", "filterable": false},
                {"name": "metric_type", "type": "VARCHAR", "filterable": true},
                {"name": "metric_unit", "type": "VARCHAR", "filterable": false},
                {"name": "service_name", "type": "VARCHAR", "filterable": true},
                {"name": "value", "type": "DOUBLE", "filterable": false}
            ],
            "reject_as_filter": [],
            "forbidden_high_cardinality_keys": deny,
            "map_column": {"name": "attributes", "type": "MAP<VARCHAR, VARCHAR>"},
            "reserved_operators": [],
            "warnings": []
        })
    } else {
        json!({
            "dataset": "logs",
            "identity": {
                "keys": ["trace_id", "source"],
                "match": "any",
                "closed_sets": {
                    "source": ["agent", "app", "backend"],
                    "severity": ["DEBUG", "ERROR", "FATAL", "INFO", "TRACE", "WARN"]
                }
            },
            "promoted_columns": [
                {"name": "timestamp", "type": "TIMESTAMP", "filterable": false},
                {"name": "severity", "type": "VARCHAR", "filterable": false},
                {"name": "body", "type": "VARCHAR", "filterable": false},
                {"name": "logger_name", "type": "VARCHAR", "filterable": true},
                {"name": "service_name", "type": "VARCHAR", "filterable": true},
                {"name": "sp_source", "type": "VARCHAR", "filterable": false},
                {"name": "trace_id", "type": "VARCHAR", "filterable": false},
                {"name": "span_id", "type": "VARCHAR", "filterable": false},
                {"name": "sp_replay_id", "type": "VARCHAR", "filterable": false},
                {"name": "sp_plan_id", "type": "VARCHAR", "filterable": false},
                {"name": "sp_plan_item_id", "type": "VARCHAR", "filterable": false}
            ],
            "reject_as_filter": REJECT_AS_LOG_FILTER_KEYS,
            "forbidden_high_cardinality_keys": HIGH_CARDINALITY_DENY_KEYS,
            "map_column": {"name": "attributes", "type": "MAP<VARCHAR, VARCHAR>"},
            "reserved_operators": [
                {"key": "title", "applies_to": "logger_name", "semantics": "case-insensitive substring match"},
                {"key": "severity", "applies_to": "severity", "semantics": "case-insensitive exact match"}
            ],
            "warnings": []
        })
    };

    if let Some(obs) = observed_keys {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("observed_keys".to_string(), json!(obs));
        }
    }

    (StatusCode::OK, Json(out)).into_response()
}

async fn workspace_query_engine(
    state: &ArexState,
    workspace_auth: &WorkspaceAuth,
) -> Option<std::sync::Arc<softprobe_runtime::query::QueryEngine>> {
    state
        .thelake
        .workspace_for_auth(workspace_auth)
        .await
        .ok()
        .map(|ws| ws.query().clone())
}

fn handle_typed_lake_result(
    op_name: &str,
    res: Result<softprobe_runtime::query::QueryResult>,
) -> Option<softprobe_runtime::query::QueryResult> {
    match res {
        Ok(res) => Some(res),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("does not exist") || msg.contains("not found in FROM clause") {
                None
            } else {
                tracing::debug!("DuckLake typed query `{}` skipped: {}", op_name, msg);
                None
            }
        }
    }
}

fn map_ducklake_mocker_row(row: &[Value]) -> Option<Value> {
    let record_id = row.first()?.as_str()?.to_string();
    let trace_id = row.get(1)?.as_str()?.to_string();
    let span_id = row.get(2).and_then(Value::as_str).unwrap_or("").to_string();
    let parent_span_id = row.get(3).and_then(Value::as_str).unwrap_or("").to_string();
    let app_id = row.get(4).and_then(Value::as_str).unwrap_or("").to_string();
    let session_id = row.get(5).and_then(Value::as_str).unwrap_or("").to_string();
    let span_kind = row.get(6).and_then(Value::as_str).unwrap_or("").to_string();
    let cat_str = row.get(7).and_then(Value::as_str).unwrap_or("Servlet");
    let op_name = row.get(8).and_then(Value::as_str).unwrap_or("").to_string();
    let rec_env = row.get(9).and_then(Value::as_i64).unwrap_or(0);
    let rec_ver = row.get(10).and_then(Value::as_str).unwrap_or("");
    let creation_time = row.get(11).and_then(Value::as_i64).unwrap_or(0);
    let tags_str = row.get(12).and_then(Value::as_str).unwrap_or("");
    let seg_str = row.get(13).and_then(Value::as_str).unwrap_or("");
    let req_raw = row.get(14).and_then(Value::as_str).unwrap_or("");
    let resp_raw = row.get(15).and_then(Value::as_str).unwrap_or("");

    let cat = lookup_mock_category(cat_str).unwrap_or(CategoryType {
        name: cat_str.to_string(),
        entry_point: false,
        skip_comparison: false,
    });
    let tags = serde_json::from_str::<Value>(tags_str)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let target_req = decode_stored_target_json(req_raw);
    let target_resp = decode_stored_target_json(resp_raw);

    Some(json!({
        "id": record_id,
        "recordId": record_id,
        "appId": app_id,
        "traceId": trace_id,
        "spanId": span_id,
        "parentSpanId": if parent_span_id.is_empty() { Value::Null } else { json!(parent_span_id) },
        "sessionId": if session_id.is_empty() { Value::Null } else { json!(session_id) },
        "segmentId": if seg_str.is_empty() { Value::Null } else { json!(seg_str) },
        "spanKind": span_kind,
        "categoryType": cat,
        "operationName": op_name,
        "recordEnvironment": rec_env,
        "recordVersion": if rec_ver.is_empty() { Value::Null } else { json!(rec_ver) },
        "creationTime": creation_time,
        "createTime": creation_time,
        "tags": tags,
        "targetRequest": target_req,
        "targetResponse": target_resp,
    }))
}

fn decode_stored_target_json(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({"body": Value::Null, "attributes": {}});
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        if parsed.is_object()
            && (parsed.get("body").is_some() || parsed.get("attributes").is_some())
        {
            return parsed;
        }
    }
    json!({
        "body": raw,
        "attributes": {},
        "type": "java.lang.String",
    })
}

pub fn mocker_json_to_sp_mocker(val: &Value) -> Option<SpMocker> {
    let cat_name = val
        .get("categoryType")
        .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))?;
    let cat = lookup_mock_category(cat_name).unwrap_or(CategoryType {
        name: cat_name.to_string(),
        entry_point: false,
        skip_comparison: false,
    });
    let target_request = val
        .get("targetRequest")
        .and_then(|v| serde_json::from_value::<TargetPayload>(v.clone()).ok())
        .unwrap_or_default();
    let target_response = val
        .get("targetResponse")
        .and_then(|v| serde_json::from_value::<TargetPayload>(v.clone()).ok())
        .unwrap_or_default();

    Some(SpMocker {
        id: val.get("id").and_then(Value::as_str).map(str::to_string),
        category_type: cat,
        trace_id: val
            .get("traceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        replay_id: None,
        app_id: val.get("appId").and_then(Value::as_str).map(str::to_string),
        span_id: val
            .get("spanId")
            .and_then(Value::as_str)
            .map(str::to_string),
        parent_span_id: val
            .get("parentSpanId")
            .and_then(Value::as_str)
            .map(str::to_string),
        segment_id: val
            .get("segmentId")
            .and_then(Value::as_str)
            .map(str::to_string),
        span_kind: val
            .get("spanKind")
            .and_then(Value::as_str)
            .map(str::to_string),
        creation_time: val.get("creationTime").and_then(Value::as_i64),
        operation_name: val
            .get("operationName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        record_environment: val
            .get("recordEnvironment")
            .and_then(Value::as_i64)
            .map(|n| n as i32),
        record_version: val
            .get("recordVersion")
            .and_then(Value::as_str)
            .map(str::to_string),
        target_request,
        target_response,
    })
}

struct ResolvedTelemetryWindow {
    since: DateTime<Utc>,
    reported_until: DateTime<Utc>,
    sql_until: DateTime<Utc>,
}

fn resolve_telemetry_window(
    since: Option<&str>,
    until: Option<&str>,
) -> std::result::Result<ResolvedTelemetryWindow, String> {
    let now = Utc::now();
    let s = match since.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|_| "invalid since timestamp".to_string())?,
        None => now - ChronoDuration::hours(2),
    };
    let until_trimmed = until.map(str::trim).filter(|s| !s.is_empty());
    let u = match until_trimmed {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|_| "invalid until timestamp".to_string())?,
        None => now + ChronoDuration::minutes(5),
    };
    if s >= u {
        return Err("since must be < until".to_string());
    }
    // Whole-second ISO-8601 strings (`%Y-%m-%dT%H:%M:%SZ`) truncate subseconds of `now`,
    // and wide heuristic windows (`> 180m`, matching `ReplayLogLookupService.DEFAULT_MAX_SCAN_MINUTES`)
    // poll async OTLP flushes with a frozen `until`. Keep `reported_until` verbatim for the
    // response envelope while covering the full final second and `+1m` live margin in SQL.
    let mut sql_until = if until_trimmed.is_some_and(|raw| !raw.contains('.')) {
        u + ChronoDuration::seconds(1)
    } else {
        u
    };
    if (u - s) > ChronoDuration::minutes(180)
        && (now - u).num_seconds().abs() <= 300
        && now + ChronoDuration::minutes(1) > sql_until
    {
        sql_until = now + ChronoDuration::minutes(1);
    }
    Ok(ResolvedTelemetryWindow {
        since: s,
        reported_until: u,
        sql_until,
    })
}

fn normalize_telemetry_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace(['.', '-'], "_")
}

fn parse_duck_map_text(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" || trimmed == "NULL" {
        return out;
    }
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
        for (k, v) in map {
            let val_s = match v {
                Value::String(s) => s,
                Value::Null => continue,
                other => other.to_string(),
            };
            out.insert(normalize_telemetry_key(&k), val_s);
        }
        return out;
    }
    // DuckDB MAP<VARCHAR, VARCHAR> cast to VARCHAR uses `{k=v, k2=v2}` or `{'k': 'v'}`.
    let inner = trimmed
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(trimmed);
    for pair in split_top_level_commas(inner) {
        let p = pair.trim();
        if let Some((k, v)) = p.split_once(": ").or_else(|| p.split_once('=')) {
            let clean_k = k.trim().trim_matches('\'').trim_matches('"');
            let clean_v = v.trim().trim_matches('\'').trim_matches('"');
            if !clean_k.is_empty() {
                out.insert(normalize_telemetry_key(clean_k), clean_v.to_string());
            }
        }
    }
    out
}

fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut in_single = false;
    let mut in_double = false;
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b',' if !in_single && !in_double => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&s[start..]);
    parts
}

fn find_service_name_in_kvs(kvs: &[KeyValue]) -> Option<String> {
    for key in [
        "service.name",
        "service_name",
        "sp.app.id",
        "appId",
        "app_id",
    ] {
        if let Some(val) = find_kv_str(kvs, key).filter(|s| !s.trim().is_empty()) {
            return Some(val);
        }
    }
    None
}

fn is_replay_artifact(attrs: &[KeyValue]) -> bool {
    find_kv_i64(attrs, "sp_record_environment") == Some(2)
        || ["sp_replay_id", "record_replay_id"]
            .iter()
            .any(|key| find_kv_str(attrs, key).is_some_and(|id| !id.trim().is_empty()))
}

fn find_kv_str(kvs: &[KeyValue], key: &str) -> Option<String> {
    let kv = kvs.iter().find(|kv| kv.key == key)?;
    match kv.value.as_ref()?.value.as_ref()? {
        any_value::Value::StringValue(s) => Some(s.clone()),
        any_value::Value::IntValue(i) => Some(i.to_string()),
        any_value::Value::BoolValue(b) => Some(b.to_string()),
        any_value::Value::DoubleValue(d) => Some(d.to_string()),
        _ => None,
    }
}

fn find_kv_i64(kvs: &[KeyValue], key: &str) -> Option<i64> {
    let kv = kvs.iter().find(|kv| kv.key == key)?;
    match kv.value.as_ref()?.value.as_ref()? {
        any_value::Value::IntValue(i) => Some(*i),
        any_value::Value::StringValue(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn upsert_kv_str(kvs: &mut Vec<KeyValue>, key: &str, val: &str) {
    if let Some(existing) = kvs.iter_mut().find(|kv| kv.key == key) {
        existing.value = Some(AnyValue {
            value: Some(any_value::Value::StringValue(val.to_string())),
        });
    } else {
        kvs.push(KeyValue {
            key: key.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(val.to_string())),
            }),
        });
    }
}

fn upsert_kv_i64(kvs: &mut Vec<KeyValue>, key: &str, val: i64) {
    if let Some(existing) = kvs.iter_mut().find(|kv| kv.key == key) {
        existing.value = Some(AnyValue {
            value: Some(any_value::Value::IntValue(val)),
        });
    } else {
        kvs.push(KeyValue {
            key: key.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::IntValue(val)),
            }),
        });
    }
}

fn convert_otlp_logs_request(
    request: ExportLogsServiceRequest,
) -> std::result::Result<Vec<LogData>, String> {
    let mut logs = Vec::new();
    for rl in request.resource_logs {
        let mut res_attrs = LogData::extract_resource_attributes(&rl);
        if res_attrs
            .get("service.name")
            .is_none_or(|s| s.trim().is_empty())
        {
            if let Some(svc) = ["service_name", "sp.app.id", "appId", "app_id"]
                .iter()
                .find_map(|k| res_attrs.get(*k).map(String::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                res_attrs.insert("service.name".to_string(), svc);
            }
        }
        for sl in rl.scope_logs {
            let scope_name = sl
                .scope
                .as_ref()
                .map(|s| s.name.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            for lr in sl.log_records {
                let mut ld = LogData::from_otlp(lr, &res_attrs).map_err(|e| e.to_string())?;
                LogData::promote_scope_logger_name(&mut ld.attributes, scope_name.as_deref());
                logs.push(ld);
            }
        }
    }
    Ok(logs)
}

fn convert_proto_metrics_to_logs(
    req: ExportMetricsServiceRequest,
    workspace_auth: &WorkspaceAuth,
) -> (Vec<LogData>, i64) {
    let mut out = Vec::new();
    let mut rejected_data_points: i64 = 0;
    let now = Utc::now();
    for rm in req.resource_metrics {
        let svc = rm
            .resource
            .as_ref()
            .and_then(|r| find_service_name_in_kvs(&r.attributes))
            .unwrap_or_else(|| "unknown".to_string());
        for sm in rm.scope_metrics {
            for m in sm.metrics {
                let name = m.name.clone();
                let unit = m.unit.clone();
                match m.data {
                    Some(MetricDataVariant::Sum(sum)) => {
                        for dp in sum.data_points {
                            let val = match dp.value {
                                Some(NumberPointValue::AsDouble(d)) => d,
                                Some(NumberPointValue::AsInt(i)) => i as f64,
                                None => 0.0,
                            };
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "sum",
                                metric_unit: &unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                    Some(MetricDataVariant::Gauge(g)) => {
                        for dp in g.data_points {
                            let val = match dp.value {
                                Some(NumberPointValue::AsDouble(d)) => d,
                                Some(NumberPointValue::AsInt(i)) => i as f64,
                                None => 0.0,
                            };
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "gauge",
                                metric_unit: &unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                    Some(MetricDataVariant::Histogram(h)) => {
                        for dp in h.data_points {
                            let val = dp.sum.unwrap_or(dp.count as f64);
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "histogram",
                                metric_unit: &unit,
                                value: val,
                                count: Some(dp.count as i64),
                                labels,
                            }));
                        }
                    }
                    Some(MetricDataVariant::ExponentialHistogram(eh)) => {
                        rejected_data_points += eh.data_points.len() as i64;
                    }
                    Some(MetricDataVariant::Summary(s)) => {
                        rejected_data_points += s.data_points.len() as i64;
                    }
                    None => {}
                }
            }
        }
    }
    (out, rejected_data_points)
}

fn convert_json_metrics_to_logs(rm_arr: &[Value], workspace_auth: &WorkspaceAuth) -> Vec<LogData> {
    let mut out = Vec::new();
    let now = Utc::now();
    for rm in rm_arr {
        let svc = rm
            .pointer("/resource/attributes")
            .and_then(Value::as_array)
            .and_then(|arr| {
                [
                    "service.name",
                    "service_name",
                    "sp.app.id",
                    "appId",
                    "app_id",
                ]
                .iter()
                .find_map(|target_key| {
                    arr.iter().find_map(|kv| {
                        (kv.get("key").and_then(Value::as_str) == Some(*target_key))
                            .then(|| kv.pointer("/value/stringValue").and_then(Value::as_str))
                            .flatten()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                })
            })
            .unwrap_or("sp-agent")
            .to_string();

        let Some(sm_arr) = rm.get("scopeMetrics").and_then(Value::as_array) else {
            continue;
        };
        for sm in sm_arr {
            let Some(m_arr) = sm.get("metrics").and_then(Value::as_array) else {
                continue;
            };
            for m in m_arr {
                let name = m.get("name").and_then(Value::as_str).unwrap_or("unknown");
                let unit = m.get("unit").and_then(Value::as_str).unwrap_or("");
                for (kind_key, kind_name) in [
                    ("sum", "sum"),
                    ("gauge", "gauge"),
                    ("histogram", "histogram"),
                ] {
                    if let Some(dps) = m
                        .get(kind_key)
                        .and_then(|k| k.get("dataPoints"))
                        .and_then(Value::as_array)
                    {
                        for dp in dps {
                            let val = dp
                                .get("asDouble")
                                .and_then(Value::as_f64)
                                .or_else(|| {
                                    dp.get("asInt")
                                        .and_then(|v| {
                                            v.as_i64().or_else(|| v.as_str()?.parse().ok())
                                        })
                                        .map(|i| i as f64)
                                })
                                .or_else(|| dp.get("sum").and_then(Value::as_f64))
                                .unwrap_or(1.0);
                            let mut labels = HashMap::new();
                            if let Some(attrs) = dp.get("attributes").and_then(Value::as_array) {
                                for kv in attrs {
                                    if let (Some(k), Some(v)) = (
                                        kv.get("key").and_then(Value::as_str),
                                        kv.pointer("/value/stringValue").and_then(Value::as_str),
                                    ) {
                                        labels.insert(k.to_string(), v.to_string());
                                    }
                                }
                            }
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: now,
                                workspace_auth,
                                service_name: &svc,
                                metric_name: name,
                                metric_type: kind_name,
                                metric_unit: unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                }
            }
        }
    }
    out
}

fn ts_from_nano(ns: u64, fallback: DateTime<Utc>) -> DateTime<Utc> {
    if ns > 0 && ns <= i64::MAX as u64 {
        DateTime::from_timestamp_nanos(ns as i64)
    } else {
        fallback
    }
}

fn kvs_to_hashmap(kvs: &[KeyValue]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for kv in kvs {
        if let Some(val) = find_kv_str(std::slice::from_ref(kv), &kv.key) {
            map.insert(kv.key.clone(), val);
        }
    }
    map
}

fn decode_otlp_traces_json(body: &[u8]) -> serde_json::Result<ExportTraceServiceRequest> {
    let mut root: Value = serde_json::from_slice(body)?;
    if let Some(rs_arr) = root.get_mut("resourceSpans").and_then(Value::as_array_mut) {
        for rs in rs_arr {
            if let Some(attrs) = rs.pointer_mut("/resource/attributes") {
                normalize_json_kvs(attrs);
            }
            if let Some(ss_arr) = rs.get_mut("scopeSpans").and_then(Value::as_array_mut) {
                for ss in ss_arr {
                    if let Some(attrs) = ss.pointer_mut("/scope/attributes") {
                        normalize_json_kvs(attrs);
                    }
                    if let Some(spans) = ss.get_mut("spans").and_then(Value::as_array_mut) {
                        for sp in spans {
                            if let Some(sp_obj) = sp.as_object_mut() {
                                normalize_proto3_id_field(sp_obj, "traceId", 16, false);
                                normalize_proto3_id_field(sp_obj, "spanId", 8, false);
                                normalize_proto3_id_field(sp_obj, "parentSpanId", 8, true);
                                normalize_u64_str_field(sp_obj, "startTimeUnixNano");
                                normalize_u64_str_field(sp_obj, "endTimeUnixNano");
                                normalize_span_kind_field(sp_obj);
                                normalize_span_status_field(sp_obj);
                            }
                            if let Some(attrs) = sp.get_mut("attributes") {
                                normalize_json_kvs(attrs);
                            }
                            if let Some(evs) = sp.get_mut("events").and_then(Value::as_array_mut) {
                                for ev in evs {
                                    if let Some(ev_obj) = ev.as_object_mut() {
                                        normalize_u64_str_field(ev_obj, "timeUnixNano");
                                    }
                                    if let Some(attrs) = ev.get_mut("attributes") {
                                        normalize_json_kvs(attrs);
                                    }
                                }
                            }
                            if let Some(links) = sp.get_mut("links").and_then(Value::as_array_mut) {
                                for lk in links {
                                    if let Some(lk_obj) = lk.as_object_mut() {
                                        normalize_proto3_id_field(lk_obj, "traceId", 16, false);
                                        normalize_proto3_id_field(lk_obj, "spanId", 8, false);
                                    }
                                    if let Some(attrs) = lk.get_mut("attributes") {
                                        normalize_json_kvs(attrs);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let normalized = serde_json::to_vec(&root)?;
    softprobe_runtime::api::ingest::decode_otlp_traces_json(&normalized)
}

fn json_to_otlp_any_value(val: &Value) -> Option<AnyValue> {
    let mut unwrapped = val;
    if let Some(map) = unwrapped.as_object() {
        if map.len() == 1 {
            if let Some(inner) = map.get("value") {
                unwrapped = inner;
            }
        }
    }
    let map = unwrapped.as_object()?;
    if map.is_empty() {
        return Some(AnyValue {
            value: Some(any_value::Value::StringValue(String::new())),
        });
    }
    if let Some(s) = map.get("stringValue").and_then(Value::as_str) {
        return Some(AnyValue {
            value: Some(any_value::Value::StringValue(s.to_string())),
        });
    }
    if let Some(b) = map.get("boolValue").and_then(Value::as_bool) {
        return Some(AnyValue {
            value: Some(any_value::Value::BoolValue(b)),
        });
    }
    if let Some(iv) = map.get("intValue") {
        let n = iv
            .as_i64()
            .or_else(|| iv.as_str().and_then(|s| s.trim().parse::<i64>().ok()))?;
        return Some(AnyValue {
            value: Some(any_value::Value::IntValue(n)),
        });
    }
    if let Some(dv) = map.get("doubleValue") {
        let n = dv
            .as_f64()
            .or_else(|| dv.as_str().and_then(|s| s.trim().parse::<f64>().ok()))?;
        return Some(AnyValue {
            value: Some(any_value::Value::DoubleValue(n)),
        });
    }
    if let Some(bv) = map.get("bytesValue") {
        let bytes = match bv {
            Value::String(raw) => {
                let encoded = raw.trim();
                STANDARD
                    .decode(encoded)
                    .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                    .or_else(|_| URL_SAFE.decode(encoded))
                    .or_else(|_| URL_SAFE_NO_PAD.decode(encoded))
                    .ok()?
            }
            Value::Array(arr) => arr
                .iter()
                .map(|v| v.as_u64().and_then(|b| u8::try_from(b).ok()))
                .collect::<Option<Vec<u8>>>()?,
            _ => return None,
        };
        return Some(AnyValue {
            value: Some(any_value::Value::BytesValue(bytes)),
        });
    }
    if let Some(arr) = map.get("arrayValue").and_then(Value::as_object) {
        let values = arr
            .get("values")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(json_to_otlp_any_value).collect())
            .unwrap_or_default();
        return Some(AnyValue {
            value: Some(any_value::Value::ArrayValue(
                opentelemetry_proto::tonic::common::v1::ArrayValue { values },
            )),
        });
    }
    if let Some(kvlist) = map.get("kvlistValue").and_then(Value::as_object) {
        let values = kvlist
            .get("values")
            .map(json_to_otlp_kvs)
            .unwrap_or_default();
        return Some(AnyValue {
            value: Some(any_value::Value::KvlistValue(
                opentelemetry_proto::tonic::common::v1::KeyValueList { values },
            )),
        });
    }
    None
}

fn json_to_otlp_kvs(val: &Value) -> Vec<KeyValue> {
    let Some(items) = val.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let key = obj.get("key").and_then(Value::as_str)?.to_string();
            let value = obj
                .get("value")
                .and_then(json_to_otlp_any_value)
                .or_else(|| {
                    Some(AnyValue {
                        value: Some(any_value::Value::StringValue(String::new())),
                    })
                });
            Some(KeyValue { key, value })
        })
        .collect()
}

fn json_u64_field(obj: &serde_json::Map<String, Value>, key: &str) -> u64 {
    obj.get(key)
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_i64().map(|i| i.max(0) as u64))
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })
        .unwrap_or(0)
}

fn json_hex_id_field(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    expected_bytes: usize,
) -> Vec<u8> {
    let Some(raw) = obj.get(key).and_then(Value::as_str).map(str::trim) else {
        return Vec::new();
    };
    if raw.is_empty() {
        return Vec::new();
    }
    let decoded = if raw.len() == expected_bytes * 2 && raw.chars().all(|c| c.is_ascii_hexdigit()) {
        hex::decode(raw).unwrap_or_default()
    } else {
        STANDARD
            .decode(raw)
            .or_else(|_| STANDARD_NO_PAD.decode(raw))
            .or_else(|_| URL_SAFE.decode(raw))
            .or_else(|_| URL_SAFE_NO_PAD.decode(raw))
            .unwrap_or_default()
    };
    if decoded.iter().all(|b| *b == 0) {
        Vec::new()
    } else {
        decoded
    }
}

fn decode_otlp_logs_value(mut root: Value) -> serde_json::Result<ExportLogsServiceRequest> {
    use opentelemetry_proto::tonic::common::v1::InstrumentationScope;
    use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
    use opentelemetry_proto::tonic::resource::v1::Resource;

    let mut resource_logs = Vec::new();
    if let Some(rl_arr) = root.get_mut("resourceLogs").and_then(Value::as_array_mut) {
        for rl in rl_arr {
            let resource = rl.get("resource").map(|res| Resource {
                attributes: res
                    .get("attributes")
                    .map(json_to_otlp_kvs)
                    .unwrap_or_default(),
                dropped_attributes_count: res
                    .get("droppedAttributesCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32,
                ..Default::default()
            });
            let mut scope_logs = Vec::new();
            if let Some(sl_arr) = rl.get_mut("scopeLogs").and_then(Value::as_array_mut) {
                for sl in sl_arr {
                    let scope = sl.get("scope").map(|sc| InstrumentationScope {
                        name: sc
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        version: sc
                            .get("version")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        attributes: sc
                            .get("attributes")
                            .map(json_to_otlp_kvs)
                            .unwrap_or_default(),
                        dropped_attributes_count: sc
                            .get("droppedAttributesCount")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32,
                    });
                    let mut log_records = Vec::new();
                    if let Some(lrs) = sl.get_mut("logRecords").and_then(Value::as_array_mut) {
                        for lr in lrs {
                            let Some(lr_obj) = lr.as_object_mut() else {
                                continue;
                            };
                            normalize_log_severity_number(lr_obj);
                            let body = lr_obj.get("body").and_then(|b| {
                                if b.is_null()
                                    || b.as_object().is_some_and(serde_json::Map::is_empty)
                                {
                                    None
                                } else {
                                    json_to_otlp_any_value(b)
                                }
                            });
                            log_records.push(LogRecord {
                                time_unix_nano: json_u64_field(lr_obj, "timeUnixNano"),
                                observed_time_unix_nano: json_u64_field(
                                    lr_obj,
                                    "observedTimeUnixNano",
                                ),
                                severity_number: lr_obj
                                    .get("severityNumber")
                                    .and_then(Value::as_i64)
                                    .unwrap_or(0)
                                    as i32,
                                severity_text: lr_obj
                                    .get("severityText")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_string(),
                                body,
                                attributes: lr_obj
                                    .get("attributes")
                                    .map(json_to_otlp_kvs)
                                    .unwrap_or_default(),
                                dropped_attributes_count: lr_obj
                                    .get("droppedAttributesCount")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0)
                                    as u32,
                                flags: lr_obj.get("flags").and_then(Value::as_u64).unwrap_or(0)
                                    as u32,
                                trace_id: json_hex_id_field(lr_obj, "traceId", 16),
                                span_id: json_hex_id_field(lr_obj, "spanId", 8),
                                ..Default::default()
                            });
                        }
                    }
                    scope_logs.push(ScopeLogs {
                        scope,
                        log_records,
                        schema_url: sl
                            .get("schemaUrl")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    });
                }
            }
            resource_logs.push(ResourceLogs {
                resource,
                scope_logs,
                schema_url: rl
                    .get("schemaUrl")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            });
        }
    }
    Ok(ExportLogsServiceRequest { resource_logs })
}

fn normalize_proto3_id_field(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
    expected_bytes: usize,
    clear_if_all_zero: bool,
) {
    let Some(val) = obj.get_mut(field) else {
        return;
    };
    let Some(raw) = val.as_str() else {
        return;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let hex_len = expected_bytes * 2;
    if trimmed.len() == hex_len && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        if clear_if_all_zero && trimmed.chars().all(|c| c == '0') {
            *val = Value::String(String::new());
        } else {
            *val = Value::String(trimmed.to_ascii_lowercase());
        }
        return;
    }
    if let Ok(bytes) = STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed))
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
    {
        if clear_if_all_zero && bytes.iter().all(|b| *b == 0) {
            *val = Value::String(String::new());
        } else {
            *val = Value::String(hex::encode(bytes));
        }
    }
}

fn normalize_u64_str_field(obj: &mut serde_json::Map<String, Value>, field: &str) {
    if let Some(val) = obj.get_mut(field) {
        if let Some(u) = val.as_u64() {
            *val = Value::String(u.to_string());
        } else if let Some(i) = val.as_i64() {
            *val = Value::String(i.max(0).to_string());
        }
    }
}

fn normalize_span_kind_field(obj: &mut serde_json::Map<String, Value>) {
    let Some(val) = obj.get_mut("kind") else {
        return;
    };
    if let Some(s) = val.as_str() {
        let code = match s.trim().to_ascii_uppercase().as_str() {
            "SPAN_KIND_INTERNAL" | "INTERNAL" | "1" => 1,
            "SPAN_KIND_SERVER" | "SERVER" | "2" => 2,
            "SPAN_KIND_CLIENT" | "CLIENT" | "3" => 3,
            "SPAN_KIND_PRODUCER" | "PRODUCER" | "4" => 4,
            "SPAN_KIND_CONSUMER" | "CONSUMER" | "5" => 5,
            _ => 0,
        };
        *val = Value::Number(code.into());
    }
}

fn normalize_span_status_field(obj: &mut serde_json::Map<String, Value>) {
    let Some(code_val) = obj
        .get_mut("status")
        .and_then(Value::as_object_mut)
        .and_then(|st| st.get_mut("code"))
    else {
        return;
    };
    if let Some(s) = code_val.as_str() {
        let code = match s.trim().to_ascii_uppercase().as_str() {
            "STATUS_CODE_OK" | "OK" | "1" => 1,
            "STATUS_CODE_ERROR" | "ERROR" | "2" => 2,
            _ => 0,
        };
        *code_val = Value::Number(code.into());
    }
}

fn normalize_log_severity_number(obj: &mut serde_json::Map<String, Value>) {
    let Some(val) = obj.get_mut("severityNumber") else {
        return;
    };
    if let Some(s) = val.as_str() {
        let num = if let Ok(parsed) = s.trim().parse::<i32>() {
            parsed
        } else {
            let up = s.trim().to_ascii_uppercase();
            if up.contains("FATAL") {
                21
            } else if up.contains("ERROR") {
                17
            } else if up.contains("WARN") {
                13
            } else if up.contains("INFO") {
                9
            } else if up.contains("DEBUG") {
                5
            } else if up.contains("TRACE") {
                1
            } else {
                0
            }
        };
        *val = Value::Number(num.into());
    }
}

fn normalize_json_kvs(attrs: &mut Value) {
    let Some(items) = attrs.as_array_mut() else {
        return;
    };
    for item in items {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let value = obj.entry("value").or_insert(Value::Null);
        normalize_json_any_val(value);
    }
}

fn normalize_json_any_val(val: &mut Value) {
    if let Some(inner) = val
        .as_object_mut()
        .filter(|map| map.len() == 1)
        .and_then(|map| map.remove("value"))
    {
        *val = inner;
    }
    if val.is_null() || val.as_object().is_some_and(serde_json::Map::is_empty) {
        *val = json!({"stringValue": ""});
        return;
    }
    let Some(map) = val.as_object_mut() else {
        return;
    };
    if let Some(bytes_value) = map.get_mut("bytesValue") {
        let bytes = match bytes_value {
            Value::String(raw) => {
                let encoded = raw.trim();
                STANDARD
                    .decode(encoded)
                    .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                    .or_else(|_| URL_SAFE.decode(encoded))
                    .or_else(|_| URL_SAFE_NO_PAD.decode(encoded))
                    .ok()
            }
            Value::Array(raw) => raw
                .iter()
                .map(|value| value.as_u64().and_then(|byte| u8::try_from(byte).ok()))
                .collect(),
            _ => None,
        };
        if let Some(bytes) = bytes {
            *bytes_value = Value::String(STANDARD.encode(bytes));
        }
    }
    if let Some(items) = map
        .get_mut("arrayValue")
        .and_then(|array| array.get_mut("values"))
        .and_then(Value::as_array_mut)
    {
        for item in items {
            normalize_json_any_val(item);
        }
    }
    if let Some(items) = map
        .get_mut("kvlistValue")
        .and_then(|list| list.get_mut("values"))
    {
        normalize_json_kvs(items);
    }
}

#[cfg(test)]
mod otlp_json_tests {
    use super::*;

    #[test]
    fn pi_tool_and_finish_reasons_survive_the_http_json_bridge() {
        let body = json!({
            "resourceSpans": [{"scopeSpans": [{"spans": [{
                "traceId": "1202030405060708090a0b0c0d0e0f10",
                "spanId": "1202030405060708",
                "name": "pi.generation",
                "attributes": [
                    {"key": "gen_ai.response.finish_reasons",
                     "value": {"arrayValue": {"values": [{"stringValue": "toolUse"}]}}},
                    {"key": "sp.tool.call_names",
                     "value": {"arrayValue": {"values": [{"value": {"stringValue": "travel_search"}}]}}}
                ]
            }]}]}]
        });

        let decoded = decode_otlp_traces_json(body.to_string().as_bytes()).unwrap();
        let attributes = &decoded.resource_spans[0].scope_spans[0].spans[0].attributes;
        for (attribute, expected) in attributes.iter().zip(["toolUse", "travel_search"]) {
            let Some(any_value::Value::ArrayValue(array)) = attribute
                .value
                .as_ref()
                .and_then(|value| value.value.as_ref())
            else {
                panic!("Expected {} to be an array", attribute.key);
            };
            assert_eq!(
                array.values[0].value,
                Some(any_value::Value::StringValue(expected.into()))
            );
        }
        assert_eq!(attributes.len(), 2);
    }

    #[test]
    fn structured_log_body_keeps_base64_and_legacy_byte_arrays() {
        let body = json!({
            "resourceLogs": [{"scopeLogs": [{"logRecords": [{
                "body": {"kvlistValue": {"values": [{"key": "telemetry", "value": {
                    "arrayValue": {"values": [{"bytesValue": "AAEC"}, {"bytesValue": [3, 4]}]}
                }}]}}
            }]}]}]
        });

        let decoded = decode_otlp_logs_value(body).unwrap();
        let record = &decoded.resource_logs[0].scope_logs[0].log_records[0];
        let Some(any_value::Value::KvlistValue(fields)) =
            record.body.as_ref().and_then(|body| body.value.as_ref())
        else {
            panic!("Expected a structured log body");
        };
        let Some(any_value::Value::ArrayValue(array)) = fields.values[0]
            .value
            .as_ref()
            .and_then(|value| value.value.as_ref())
        else {
            panic!("Expected the log body field to be an array");
        };
        assert_eq!(
            array
                .values
                .iter()
                .map(|item| item.value.clone())
                .collect::<Vec<_>>(),
            [
                Some(any_value::Value::BytesValue(vec![0, 1, 2])),
                Some(any_value::Value::BytesValue(vec![3, 4]))
            ]
        );
    }

    #[tokio::test]
    async fn promotion_cache_never_caches_failed_workspace_and_retries_until_success() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let ptr_tag = 0xDEAD_BEEF_0001_usize;
        let schema = format!("test_schema_{}", Uuid::new_v4().simple());
        let ws_id = format!("ws_{}", Uuid::new_v4().simple());
        let manifest_hash = promotion_manifest_hash(EMBEDDED_SOFTPROBE_PROMOTION_YAML);
        let cache_key = (
            ptr_tag,
            schema.clone(),
            ws_id.clone(),
            manifest_hash.clone(),
        );
        let shared_key = (ptr_tag, schema.clone(), manifest_hash);
        let attempts = std::sync::Arc::new(AtomicUsize::new(0));

        // First call fails: MUST return Err and MUST NOT populate either cache.
        let attempts_1 = attempts.clone();
        let first = run_cached_promotion(
            cache_key.clone(),
            shared_key.clone(),
            true,
            |_| async move {
                attempts_1.fetch_add(1, Ordering::SeqCst);
                Err(anyhow!("simulated catalog failure"))
            },
        )
        .await;
        assert!(first.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert!(
            !PROMOTED_WORKSPACES_IN_PROCESS
                .lock()
                .unwrap()
                .contains(&cache_key),
            "failed workspace must NEVER be cached"
        );
        assert!(
            !PROMOTED_SHARED_SCOPES_IN_PROCESS
                .lock()
                .unwrap()
                .contains(&shared_key),
            "failed shared scope must NEVER be cached"
        );

        // Second call succeeds: MUST re-invoke apply_fn (proving failure was not cached) and THEN cache.
        let attempts_2 = attempts.clone();
        let second = run_cached_promotion(
            cache_key.clone(),
            shared_key.clone(),
            true,
            |already_shared| async move {
                assert!(!already_shared);
                attempts_2.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(second.is_ok());
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(PROMOTED_WORKSPACES_IN_PROCESS
            .lock()
            .unwrap()
            .contains(&cache_key));
        assert!(PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap()
            .contains(&shared_key));

        // Third call hits the cache and does NOT re-run apply_fn.
        let attempts_3 = attempts.clone();
        let third = run_cached_promotion(
            cache_key.clone(),
            shared_key.clone(),
            true,
            |_| async move {
                attempts_3.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await;
        assert!(third.is_ok());
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // Clean up static test keys.
        PROMOTED_WORKSPACES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&cache_key);
        PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&shared_key);
    }

    #[tokio::test]
    async fn protobuf_ok_response_emits_valid_otlp_protobuf_for_traces_logs_and_metrics() {
        let trace_resp = protobuf_ok_response(&ExportTraceServiceResponse {
            partial_success: None,
        });
        assert_eq!(trace_resp.status(), StatusCode::OK);
        assert_eq!(
            trace_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/x-protobuf")
        );
        let trace_bytes = axum::body::to_bytes(trace_resp.into_body(), 1024)
            .await
            .unwrap();
        let decoded_trace = ExportTraceServiceResponse::decode(trace_bytes.as_ref()).unwrap();
        assert!(decoded_trace.partial_success.is_none());

        let log_resp = protobuf_ok_response(&ExportLogsServiceResponse {
            partial_success: None,
        });
        assert_eq!(log_resp.status(), StatusCode::OK);
        assert_eq!(
            log_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/x-protobuf")
        );
        let log_bytes = axum::body::to_bytes(log_resp.into_body(), 1024)
            .await
            .unwrap();
        let decoded_log = ExportLogsServiceResponse::decode(log_bytes.as_ref()).unwrap();
        assert!(decoded_log.partial_success.is_none());

        let metrics_resp = protobuf_ok_response(&ExportMetricsServiceResponse {
            partial_success: None,
        });
        assert_eq!(metrics_resp.status(), StatusCode::OK);
        assert_eq!(
            metrics_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/x-protobuf")
        );
        let metrics_bytes = axum::body::to_bytes(metrics_resp.into_body(), 1024)
            .await
            .unwrap();
        let decoded_metrics = ExportMetricsServiceResponse::decode(metrics_bytes.as_ref()).unwrap();
        assert!(decoded_metrics.partial_success.is_none());
    }

    #[tokio::test]
    async fn legacy_compat_modules_preserve_flat_logs_and_base64_trace_unwrapping_parity() {
        // Wave 1 legacy flat logs compat parity
        let payload = json!([
            {
                "timestamp": "2026-12-19T00:00:00Z",
                "level": "warn",
                "message": "legacy agent log",
                "sp.log_source": "agent",
                "sp.title": "com.acme.Demo",
                "traceId": "11111111111111111111111111111111",
                "spanId": "2222222222222222"
            },
            "not-an-object"
        ]);
        let (logs, rejected) = convert_agent_flat_logs_json(&payload, Some("orders-app"));
        assert_eq!(logs.len(), 1);
        assert_eq!(rejected, 1);
        assert_eq!(logs[0].body, "legacy agent log");
        assert_eq!(logs[0].severity_text, "WARN");
        assert_eq!(
            logs[0].attributes.get("sp.source").map(String::as_str),
            Some("agent")
        );
        assert_eq!(
            logs[0].attributes.get("logger_name").map(String::as_str),
            Some("com.acme.Demo")
        );
        assert_eq!(
            logs[0]
                .resource_attributes
                .get("service.name")
                .map(String::as_str),
            Some("orders-app")
        );

        let resp = agent_flat_logs_response(1, 1);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("X-Sp-Log-Batch")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
        assert_eq!(
            resp.headers()
                .get("X-Sp-Log-Rejected")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );

        // Wave 2 legacy trace Base64 & dotted attr compat parity
        let encoded = STANDARD.encode(r#"{"orderId":"ORD-42"}"#);
        assert_eq!(
            decode_servlet_request_body_for_replay(&encoded),
            r#"{"orderId":"ORD-42"}"#
        );
        let wrapper_target = json!({
            "type": "io.arex.inst.httpclient.HttpResponseWrapper",
            "body": json!({"content": STANDARD.encode("{\"ok\":true}")}).to_string()
        });
        assert_eq!(
            unwrap_mocker_body_for_display("HttpClient", "response", &wrapper_target),
            "{\"ok\":true}"
        );

        let mut attrs = vec![KeyValue {
            key: "sp.category.type".to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue("Servlet".to_string())),
            }),
        }];
        normalize_dotted_mocker_attrs(&mut attrs);
        assert_eq!(attrs[0].key, "sp_category_type");
    }

    #[test]
    fn proto_metrics_conversion_counts_rejected_summary_and_exp_histogram_datapoints() {
        use opentelemetry_proto::tonic::metrics::v1::{
            ExponentialHistogram, ExponentialHistogramDataPoint, Gauge, Metric, NumberDataPoint,
            ResourceMetrics, ScopeMetrics, Summary, SummaryDataPoint,
        };
        let req = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: None,
                scope_metrics: vec![ScopeMetrics {
                    scope: None,
                    metrics: vec![
                        Metric {
                            name: "ok.gauge".to_string(),
                            data: Some(MetricDataVariant::Gauge(Gauge {
                                data_points: vec![NumberDataPoint {
                                    value: Some(NumberPointValue::AsDouble(42.0)),
                                    ..Default::default()
                                }],
                            })),
                            ..Default::default()
                        },
                        Metric {
                            name: "skip.summary".to_string(),
                            data: Some(MetricDataVariant::Summary(Summary {
                                data_points: vec![SummaryDataPoint::default()],
                            })),
                            ..Default::default()
                        },
                        Metric {
                            name: "skip.exphist".to_string(),
                            data: Some(MetricDataVariant::ExponentialHistogram(
                                ExponentialHistogram {
                                    data_points: vec![
                                        ExponentialHistogramDataPoint::default(),
                                        ExponentialHistogramDataPoint::default(),
                                    ],
                                    ..Default::default()
                                },
                            )),
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let auth = WorkspaceAuth {
            workspace_id: "ws-1".to_string(),
            bucket_name: "local".to_string(),
            dataset_id: "default".to_string(),
            agent_id: None,
            agent_name: None,
        };
        let (logs, rejected) = convert_proto_metrics_to_logs(req, &auth);
        assert_eq!(logs.len(), 1);
        assert_eq!(rejected, 3);
    }

    #[tokio::test]
    async fn promotion_cache_refreshes_both_caches_when_manifest_hash_changes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let ptr_tag = 0xDEAD_BEEF_0002_usize;
        let schema = format!("test_schema_hash_{}", Uuid::new_v4().simple());
        let ws_id = format!("ws_hash_{}", Uuid::new_v4().simple());
        let hash_v1 = promotion_manifest_hash("version: 1\ncolumns: []\n");
        let hash_v2 = promotion_manifest_hash("version: 2\ncolumns: [{name: db_operation}]\n");
        assert_ne!(hash_v1, hash_v2);

        let ws_v1 = (ptr_tag, schema.clone(), ws_id.clone(), hash_v1.clone());
        let shared_v1 = (ptr_tag, schema.clone(), hash_v1);
        let ws_v2 = (ptr_tag, schema.clone(), ws_id, hash_v2.clone());
        let shared_v2 = (ptr_tag, schema, hash_v2);

        let runs = std::sync::Arc::new(AtomicUsize::new(0));
        let r1 = runs.clone();
        run_cached_promotion(
            ws_v1.clone(),
            shared_v1.clone(),
            true,
            |already| async move {
                assert!(!already);
                r1.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 1);

        // Same manifest hash hits cache -> 0 additional runs
        let r2 = runs.clone();
        run_cached_promotion(ws_v1.clone(), shared_v1.clone(), true, |_| async move {
            r2.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 1);

        // Updated manifest hash misses BOTH workspace and shared scope caches!
        let r3 = runs.clone();
        run_cached_promotion(
            ws_v2.clone(),
            shared_v2.clone(),
            true,
            |already| async move {
                assert!(
                    !already,
                    "shared scope cache must miss when manifest_hash changes"
                );
                r3.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 2);

        PROMOTED_WORKSPACES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&ws_v1);
        PROMOTED_WORKSPACES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&ws_v2);
        PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&shared_v1);
        PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .unwrap()
            .remove(&shared_v2);
    }

    #[test]
    fn merged_promotion_manifest_is_byte_identical_to_generator_and_has_db_operation() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let output = std::process::Command::new("python3")
            .arg(root.join("scripts/merge_telemetry_manifests.py"))
            .arg(root.join("manifests/llm-v1.yaml"))
            .arg(root.join("manifests/mocker-v1.yaml"))
            .output()
            .expect("run merge_telemetry_manifests.py");
        assert!(
            output.status.success(),
            "merge script failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let generated = String::from_utf8(output.stdout).expect("utf8 manifest");
        assert_eq!(
            generated, EMBEDDED_SOFTPROBE_PROMOTION_YAML,
            "config/softprobe-promotion.yaml drifted from manifests/ generator"
        );
        assert!(
            generated.contains("name: db_operation"),
            "merged manifest missing db_operation"
        );
        assert!(
            generated.contains("key: db.operation.name"),
            "merged manifest missing db.operation.name"
        );
        assert!(
            !generated.contains("name: ingest_provenance"),
            "merged manifest must not collide with reserved ingest_provenance column"
        );
    }

    #[test]
    fn embedded_thelake_sha_is_recorded_and_matches_active_dependency_source() {
        let sha = crate::EMBEDDED_THELAKE_SHA;
        assert_eq!(
            sha.len(),
            40,
            "EMBEDDED_THELAKE_SHA must be a 40-char git SHA, got `{sha}`"
        );
        assert!(
            sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
            "EMBEDDED_THELAKE_SHA must be lowercase hex, got `{sha}`"
        );

        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let cargo_toml =
            std::fs::read_to_string(manifest_dir.join("Cargo.toml")).expect("read Cargo.toml");
        let runtime_line = cargo_toml
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("softprobe_runtime") && line.contains('='))
            .expect("softprobe_runtime dependency in Cargo.toml");

        if let Some(after_path) = runtime_line.split("path").nth(1) {
            let quoted = after_path
                .split('"')
                .nth(1)
                .expect("path dependency string");
            let dep_dir = manifest_dir.join(quoted);
            let out = std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&dep_dir)
                .output()
                .expect("git rev-parse HEAD in thelake path dependency");
            assert!(out.status.success(), "git rev-parse HEAD failed");
            let expected = String::from_utf8(out.stdout).unwrap().trim().to_string();
            assert_eq!(
                sha, expected,
                "EMBEDDED_THELAKE_SHA must exactly match thelake path dependency HEAD"
            );
        } else {
            let cargo_lock =
                std::fs::read_to_string(manifest_dir.join("Cargo.lock")).expect("read Cargo.lock");
            let expected = cargo_lock
                .split("[[package]]")
                .find(|block| block.contains("name = \"thelake\""))
                .and_then(|block| {
                    block.lines().find_map(|line| {
                        let t = line.trim();
                        t.strip_prefix("source = \"git+")
                            .and_then(|s| s.strip_suffix('"'))
                            .and_then(|s| s.rsplit_once('#'))
                            .map(|(_, rev)| rev.to_string())
                    })
                })
                .expect("thelake git revision in Cargo.lock");
            assert_eq!(
                sha, expected,
                "EMBEDDED_THELAKE_SHA must match Cargo.lock git revision"
            );
        }
    }

    fn build_nonuniform_over_1mib_target(tag: &str) -> String {
        let mut s = String::with_capacity(1_180_000);
        s.push_str(&format!("HEAD:{tag}:v1|"));
        for idx in 0..64_000u32 {
            let mixed = idx.wrapping_mul(2654435761) ^ 0xA5A5_5A5A;
            s.push_str(&format!("blk{idx:05x}={mixed:08x};"));
        }
        s.push_str(&format!("|TAIL:{tag}:END"));
        assert!(
            s.len() > 1_100_000,
            "expected >1 MiB payload, got {}",
            s.len()
        );
        s
    }

    #[test]
    fn authorized_recording_preserves_sp_mode_and_over_1mib_nonuniform_raw_targets_byte_for_byte() {
        use opentelemetry_proto::tonic::trace::v1::{span::Event as OtlpEvent, Span as OtlpSpan};

        let mut attrs = vec![
            KeyValue {
                key: "sp.mode".to_string(),
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("full-replay".to_string())),
                }),
            },
            KeyValue {
                key: "sp.category.type".to_string(),
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("Servlet".to_string())),
                }),
            },
        ];
        normalize_dotted_mocker_attrs(&mut attrs);
        assert!(
            attrs.iter().any(|kv| kv.key == "sp.mode"),
            "dotted sp.mode must NEVER be stripped or renamed"
        );
        assert!(
            attrs.iter().any(|kv| kv.key == "sp_category_type"),
            "legacy dotted category attr must still normalize for AuthorizedRecording"
        );

        let big_req_ev = build_nonuniform_over_1mib_target("REQ-EVENT");
        let big_resp_ev = build_nonuniform_over_1mib_target("RESP-EVENT");

        // 1) Duplicate partial Events + sp_target_req / sp_target_resp: second Event's >1 MiB payload
        //    survives exact byte-for-byte without injecting competing body into headers-only Event.
        let mut span = OtlpSpan {
            name: "POST /big".to_string(),
            attributes: vec![
                KeyValue {
                    key: "sp_target_req".to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(
                            "SMALL_ATTR_MUST_NOT_OVERWRITE_EVENT".to_string(),
                        )),
                    }),
                },
                KeyValue {
                    key: "sp_target_resp".to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(
                            "SMALL_RESP_ATTR_MUST_NOT_OVERWRITE_EVENT".to_string(),
                        )),
                    }),
                },
            ],
            events: vec![
                OtlpEvent {
                    time_unix_nano: 1,
                    name: "http.request".to_string(),
                    attributes: vec![KeyValue {
                        key: "http.request.headers".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue(
                                r#"{"x-hdr":"keep"}"#.to_string(),
                            )),
                        }),
                    }],
                    dropped_attributes_count: 0,
                },
                OtlpEvent {
                    time_unix_nano: 2,
                    name: "http.request".to_string(),
                    attributes: vec![KeyValue {
                        key: "http.request.body".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue(big_req_ev.clone())),
                        }),
                    }],
                    dropped_attributes_count: 0,
                },
                OtlpEvent {
                    time_unix_nano: 3,
                    name: "http.response".to_string(),
                    attributes: vec![KeyValue {
                        key: "http.response.body".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue(big_resp_ev.clone())),
                        }),
                    }],
                    dropped_attributes_count: 0,
                },
            ],
            ..Default::default()
        };
        sync_target_attributes_and_events(
            &span.attributes,
            &mut span.events,
            span.start_time_unix_nano,
        );
        assert!(
            span.events[0]
                .attributes
                .iter()
                .all(|kv| kv.key != "http.request.body"),
            "headers-only partial Event must not get competing body injected"
        );
        let extract_ev_body = |ev: &OtlpEvent, key: &str| -> Option<String> {
            ev.attributes
                .iter()
                .find(|kv| kv.key == key)
                .and_then(|kv| kv.value.as_ref())
                .and_then(|v| match &v.value {
                    Some(any_value::Value::StringValue(s)) => Some(s.clone()),
                    _ => None,
                })
        };
        assert_eq!(
            extract_ev_body(&span.events[1], "http.request.body").as_deref(),
            Some(big_req_ev.as_str()),
            "exact full-string equality for >1 MiB request Event Target"
        );
        assert_eq!(
            extract_ev_body(&span.events[2], "http.response.body").as_deref(),
            Some(big_resp_ev.as_str()),
            "exact full-string equality for >1 MiB response Event Target"
        );

        // 2) Attribute-only sp_target_request_json / sp_target_response_json (>1 MiB nonuniform)
        //    synthesizes exact byte-for-byte Events when no Events exist.
        let big_req_json =
            serde_json::json!({ "body": build_nonuniform_over_1mib_target("REQ-JSON") })
                .to_string();
        let big_resp_json =
            serde_json::json!({ "body": build_nonuniform_over_1mib_target("RESP-JSON") })
                .to_string();
        let mut attr_only_span = OtlpSpan {
            name: "POST /big-attr-only".to_string(),
            attributes: vec![
                KeyValue {
                    key: "sp_target_request_json".to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(big_req_json.clone())),
                    }),
                },
                KeyValue {
                    key: "sp_target_response_json".to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(big_resp_json.clone())),
                    }),
                },
            ],
            events: Vec::new(),
            ..Default::default()
        };
        sync_target_attributes_and_events(
            &attr_only_span.attributes,
            &mut attr_only_span.events,
            attr_only_span.start_time_unix_nano,
        );
        let synced_req = attr_only_span
            .events
            .iter()
            .find(|ev| ev.name == "http.request")
            .and_then(|ev| extract_ev_body(ev, "http.request.body"));
        let synced_resp = attr_only_span
            .events
            .iter()
            .find(|ev| ev.name == "http.response")
            .and_then(|ev| extract_ev_body(ev, "http.response.body"));
        assert_eq!(synced_req.as_deref(), Some(big_req_json.as_str()));
        assert_eq!(synced_resp.as_deref(), Some(big_resp_json.as_str()));
    }

    #[test]
    fn observation_rejects_sp_rec_and_sp_internal_across_all_five_otlp_containers() {
        use prost::Message;

        let containers: &[(&str, &str, Value)] = &[
            (
                "resource",
                "sp.internal.token",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "sp.internal.token", "value": { "stringValue": "x" } }] },
                        "scopeSpans": [{ "spans": [{ "traceId": "11111111111111111111111111111111", "spanId": "2222222222222222", "name": "GET /r" }] }]
                    }]
                }),
            ),
            (
                "scope",
                "sp.rec.scope_flag",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "svc" } }] },
                        "scopeSpans": [{
                            "scope": { "name": "bad-scope", "attributes": [{ "key": "sp.rec.scope_flag", "value": { "stringValue": "1" } }] },
                            "spans": [{ "traceId": "11111111111111111111111111111111", "spanId": "2222222222222222", "name": "GET /sc" }]
                        }]
                    }]
                }),
            ),
            (
                "span",
                "sp.rec.category",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "svc" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "11111111111111111111111111111111",
                                "spanId": "2222222222222222",
                                "name": "GET /sp",
                                "attributes": [{ "key": "sp.rec.category", "value": { "stringValue": "Servlet" } }]
                            }]
                        }]
                    }]
                }),
            ),
            (
                "event",
                "sp.internal.event_secret",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "svc" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "11111111111111111111111111111111",
                                "spanId": "2222222222222222",
                                "name": "GET /ev",
                                "events": [{
                                    "name": "http.request",
                                    "attributes": [{ "key": "sp.internal.event_secret", "value": { "stringValue": "s" } }]
                                }]
                            }]
                        }]
                    }]
                }),
            ),
            (
                "link",
                "sp.rec.link_ref",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "svc" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "11111111111111111111111111111111",
                                "spanId": "2222222222222222",
                                "name": "GET /lk",
                                "links": [{
                                    "traceId": "33333333333333333333333333333333",
                                    "spanId": "4444444444444444",
                                    "attributes": [{ "key": "sp.rec.link_ref", "value": { "stringValue": "ref" } }]
                                }]
                            }]
                        }]
                    }]
                }),
            ),
        ];

        for (container, expected_key, payload) in containers {
            let decoded_json =
                decode_otlp_traces_json(payload.to_string().as_bytes()).expect("decode json");
            assert_eq!(
                find_forbidden_observation_attr(&decoded_json).as_deref(),
                Some(*expected_key),
                "JSON observation guard failed for container `{container}`"
            );

            // Protobuf round-trip must also detect the forbidden key identically.
            let proto_bytes = decoded_json.encode_to_vec();
            let decoded_proto =
                ExportTraceServiceRequest::decode(proto_bytes.as_slice()).expect("decode proto");
            assert_eq!(
                find_forbidden_observation_attr(&decoded_proto).as_deref(),
                Some(*expected_key),
                "Protobuf observation guard failed for container `{container}`"
            );
        }
    }
}
