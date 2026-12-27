//! Portable `ReplayCaseDocument` YAML serialization and `ReplayCaseStore` persistence
//! (`LocalFileCaseStore` for zero-Postgres `.blackbox/cases/*.yaml` and `UnavailableCaseStore`
//! fail-closed store in cloud mode when no extension is registered).

use crate::auth::DEFAULT_LOCAL_WORKSPACE_UUID;
use crate::cel_eval::{validate_case_assertion, CelAssertionSpec};
use crate::domain::{
    validate_record_id, CompareResult, EntryCapture, MockStub, PolicyKind, ReplayPlan,
    ReplayPlanItem, ReplayPlanStatus, ReplayPolicy, ServiceName, TargetPayload, TestCase,
    TestCaseFilter, TestCasePayload, TestCaseSource, WorkspaceId,
};
use crate::payload_resolver::HttpPayloadCaptureMeta;
use crate::repo::ArexRepository;
use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use tracing::warn;
use uuid::Uuid;

pub const REPLAY_CASE_API_VERSION: &str = "blackbox.softprobe.ai/v1";
pub const REPLAY_CASE_KIND: &str = "ReplayCase";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Validate that a case identifier or YAML filename stem is safe as a single portable filename.
pub fn validate_safe_case_id(raw: &str) -> Result<String> {
    let trimmed = validate_record_id("id", raw, 255).map_err(|e| anyhow!("{e}"))?;
    if trimmed.starts_with('.')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        bail!(
            "invalid replay case id `{trimmed}`: must match [A-Za-z0-9._-] without `.` prefixes, `..`, whitespace, or path separators"
        );
    }
    Ok(trimmed)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseDocument {
    #[serde(default = "default_api_version")]
    pub api_version: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub metadata: ReplayCaseMetadata,
    pub request: ReplayCaseRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<ReplayCaseResponse>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mocks: Vec<ReplayCaseMock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assertions: Option<ReplayCaseAssertions>,
}

fn default_api_version() -> String {
    REPLAY_CASE_API_VERSION.to_string()
}

fn default_kind() -> String {
    REPLAY_CASE_KIND.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseMetadata {
    pub name: String,
    pub service: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<TestCaseSource>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suite_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_capture: Option<HttpPayloadCaptureMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseRequest {
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseResponse {
    #[serde(default = "default_status_ok")]
    pub status: u16,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

fn default_status_ok() -> u16 {
    200
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseMock {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub category: String,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u32>,
    #[serde(default, skip_serializing_if = "ReplayCaseMockMatch::is_empty")]
    pub request_match: ReplayCaseMockMatch,
    #[serde(default)]
    pub response: ReplayCaseMockResponse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_capture: Option<HttpPayloadCaptureMeta>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseMockMatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, Value>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub payload_type: Option<String>,
}

impl ReplayCaseMockMatch {
    fn is_empty(&self) -> bool {
        self.path.is_none()
            && self.body.is_none()
            && self.attributes.is_empty()
            && self.payload_type.is_none()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseMockResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, Value>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub payload_type: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseAssertions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compare: Option<ReplayCaseCompareRules>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cel: Vec<ReplayCaseCelEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseCompareRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignore_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub time_tolerances: Vec<ReplayCaseTimeTolerance>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseTimeTolerance {
    pub tolerance_ms: i64,
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ReplayCaseCelEntry {
    Expr(String),
    Spec(CelAssertionSpec),
}

impl ReplayCaseDocument {
    pub fn from_test_case(
        tc: &TestCase,
        policies: &[ReplayPolicy],
        cel: &[CelAssertionSpec],
    ) -> Self {
        let mocks = tc
            .payload
            .mocks
            .iter()
            .map(|stub| {
                let mut req_attrs = stub.target_request.attributes.clone();
                let path = req_attrs
                    .remove("path")
                    .and_then(|v| v.as_str().map(str::to_string));
                let mut resp_attrs = stub.target_response.attributes.clone();
                let status = resp_attrs
                    .get("httpStatus")
                    .or_else(|| resp_attrs.get("statusCode"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u16);
                if status.is_some() {
                    resp_attrs.remove("httpStatus");
                }
                ReplayCaseMock {
                    id: Some(stub.id.clone()),
                    category: stub.category.clone(),
                    operation: stub.operation_name.clone(),
                    sequence: Some(stub.sequence),
                    request_match: ReplayCaseMockMatch {
                        path,
                        body: stub.target_request.body.clone(),
                        attributes: req_attrs,
                        payload_type: stub.target_request.payload_type.clone(),
                    },
                    response: ReplayCaseMockResponse {
                        status,
                        body: stub.target_response.body.clone(),
                        attributes: resp_attrs,
                        payload_type: stub.target_response.payload_type.clone(),
                    },
                    payload_capture: stub.payload_capture.clone(),
                }
            })
            .collect();

        let mut ignore_paths = Vec::new();
        let mut time_tolerances = Vec::new();
        for pol in policies {
            match pol.kind {
                PolicyKind::IgnoreRule => {
                    if let Some(paths) = pol.payload.get("paths").and_then(Value::as_array) {
                        for p in paths.iter().filter_map(Value::as_str) {
                            ignore_paths.push(p.to_string());
                        }
                    }
                }
                PolicyKind::TimeTolerance => {
                    if let Some(tol) = pol.payload.get("toleranceMs").and_then(Value::as_i64) {
                        let paths = pol
                            .payload
                            .get("paths")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        time_tolerances.push(ReplayCaseTimeTolerance {
                            tolerance_ms: tol,
                            paths,
                        });
                    }
                }
                PolicyKind::MockRule | PolicyKind::RecordingFallback => {}
            }
        }

        let cel_entries: Vec<ReplayCaseCelEntry> = cel
            .iter()
            .map(|c| {
                if c.id.trim().is_empty() && c.message.is_none() {
                    ReplayCaseCelEntry::Expr(c.expression.clone())
                } else {
                    ReplayCaseCelEntry::Spec(c.clone())
                }
            })
            .collect();

        let assertions =
            if ignore_paths.is_empty() && time_tolerances.is_empty() && cel_entries.is_empty() {
                None
            } else {
                let compare = if ignore_paths.is_empty() && time_tolerances.is_empty() {
                    None
                } else {
                    Some(ReplayCaseCompareRules {
                        ignore_paths,
                        time_tolerances,
                    })
                };
                Some(ReplayCaseAssertions {
                    compare,
                    cel: cel_entries,
                })
            };

        let expected_title = format!("{} {}", tc.payload.entry.method, tc.payload.entry.path);
        let title =
            (!tc.title.trim().is_empty() && tc.title != expected_title).then(|| tc.title.clone());
        let description = (!tc.description.trim().is_empty()).then(|| tc.description.clone());

        Self {
            api_version: default_api_version(),
            kind: default_kind(),
            metadata: ReplayCaseMetadata {
                name: tc.id.clone(),
                service: tc.service_name.as_str().to_string(),
                title,
                description,
                operation_name: tc.operation_name.clone(),
                source_trace_id: tc.source_trace_id.clone(),
                source_session_id: tc.source_session_id.clone(),
                source: Some(tc.source),
                labels: tc.labels.clone(),
                suite_name: tc.suite_name.clone(),
                environment: tc.environment,
                version: tc.version.clone(),
                payload_capture: tc.payload.entry.payload_capture.clone(),
            },
            request: ReplayCaseRequest {
                method: tc.payload.entry.method.clone(),
                path: tc.payload.entry.path.clone(),
                headers: tc.payload.entry.headers.clone(),
                body: tc.payload.entry.request_body.clone(),
                segment_id: tc.payload.entry.segment_id.clone(),
            },
            response: Some(ReplayCaseResponse {
                status: tc.payload.entry.recorded_status,
                headers: tc.payload.entry.recorded_headers.clone(),
                body: tc.payload.entry.recorded_body.clone(),
            }),
            mocks,
            assertions,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.api_version.trim() != REPLAY_CASE_API_VERSION {
            bail!(
                "unsupported ReplayCase apiVersion `{}` (expected `{REPLAY_CASE_API_VERSION}`)",
                self.api_version
            );
        }
        if self.kind.trim() != REPLAY_CASE_KIND {
            bail!(
                "unsupported ReplayCase kind `{}` (expected `{REPLAY_CASE_KIND}`)",
                self.kind
            );
        }
        let _ = validate_safe_case_id(&self.metadata.name)?;
        let _ = ServiceName::parse(&self.metadata.service).map_err(|e| anyhow!("{e}"))?;
        if self.request.method.trim().is_empty() {
            bail!("request.method must not be empty");
        }
        if self.request.path.trim().is_empty() {
            bail!("request.path must not be empty");
        }
        if let Some(assertions) = &self.assertions {
            for entry in &assertions.cel {
                let expr = match entry {
                    ReplayCaseCelEntry::Expr(s) => s.as_str(),
                    ReplayCaseCelEntry::Spec(spec) => spec.expression.as_str(),
                };
                validate_case_assertion(expr)
                    .map_err(|err| anyhow!("invalid CEL assertion `{expr}`: {err}"))?;
            }
        }
        Ok(())
    }

    pub fn into_test_case(
        &self,
        workspace_id: WorkspaceId,
    ) -> Result<(TestCase, Vec<ReplayPolicy>, Vec<CelAssertionSpec>)> {
        self.validate()?;
        let id = validate_safe_case_id(&self.metadata.name)?;
        let service_name =
            ServiceName::parse(&self.metadata.service).map_err(|e| anyhow!("{e}"))?;
        let method = self.request.method.trim().to_ascii_uppercase();
        let path = self.request.path.trim().to_string();
        let default_title = format!("{method} {path}");
        let operation_name = self
            .metadata
            .operation_name
            .clone()
            .or_else(|| Some(default_title.clone()));
        let title = self
            .metadata
            .title
            .clone()
            .unwrap_or_else(|| default_title.clone());

        let (recorded_status, recorded_headers, recorded_body) = match &self.response {
            Some(r) => (r.status, r.headers.clone(), r.body.clone()),
            None => (200, BTreeMap::new(), None),
        };

        let mocks: Vec<MockStub> = self
            .mocks
            .iter()
            .enumerate()
            .map(|(idx, m)| {
                let mut req_attrs = m.request_match.attributes.clone();
                if let Some(p) = &m.request_match.path {
                    req_attrs
                        .entry("path".to_string())
                        .or_insert_with(|| Value::String(p.clone()));
                }
                let mut resp_attrs = m.response.attributes.clone();
                if let Some(status) = m.response.status {
                    resp_attrs
                        .entry("httpStatus".to_string())
                        .or_insert_with(|| json!(status));
                }
                let op = if !m.operation.trim().is_empty() {
                    m.operation.trim().to_string()
                } else {
                    m.request_match
                        .path
                        .clone()
                        .unwrap_or_else(|| "/".to_string())
                };
                MockStub {
                    id: m.id.clone().unwrap_or_else(|| format!("stub-{}", idx + 1)),
                    category: m.category.clone(),
                    operation_name: op,
                    sequence: m.sequence.unwrap_or((idx + 1) as u32),
                    target_request: TargetPayload {
                        body: m.request_match.body.clone(),
                        attributes: req_attrs,
                        payload_type: m
                            .request_match
                            .payload_type
                            .clone()
                            .or_else(|| Some("java.lang.String".to_string())),
                    },
                    target_response: TargetPayload {
                        body: m.response.body.clone(),
                        attributes: resp_attrs,
                        payload_type: m
                            .response
                            .payload_type
                            .clone()
                            .or_else(|| Some("java.lang.String".to_string())),
                    },
                    payload_capture: m.payload_capture.clone(),
                }
            })
            .collect();

        let source = self.metadata.source.unwrap_or_else(|| {
            if self.metadata.source_trace_id.is_some() {
                TestCaseSource::Pinned
            } else {
                TestCaseSource::Synthetic
            }
        });
        let now = Utc::now();
        let tc = TestCase {
            workspace_id,
            id: id.clone(),
            service_name: service_name.clone(),
            operation_name: operation_name.clone(),
            title,
            description: self.metadata.description.clone().unwrap_or_default(),
            labels: self.metadata.labels.clone(),
            suite_name: self.metadata.suite_name.clone(),
            source,
            source_trace_id: self.metadata.source_trace_id.clone(),
            source_session_id: self.metadata.source_session_id.clone(),
            environment: self.metadata.environment,
            version: self.metadata.version.clone(),
            payload: TestCasePayload {
                entry: EntryCapture {
                    agent: None,
                    method,
                    path,
                    headers: self.request.headers.clone(),
                    request_body: self.request.body.clone(),
                    recorded_status,
                    recorded_headers,
                    recorded_body,
                    segment_id: self.request.segment_id.clone(),
                    payload_capture: self.metadata.payload_capture.clone(),
                },
                mocks,
            },
            created_at: now,
            updated_at: now,
        };

        let mut policies = Vec::new();
        let mut cel_specs = Vec::new();
        if let Some(assertions) = &self.assertions {
            if let Some(compare) = &assertions.compare {
                if !compare.ignore_paths.is_empty() {
                    policies.push(ReplayPolicy {
                        workspace_id,
                        id: format!("case-ignore-{id}"),
                        service_name: service_name.clone(),
                        kind: PolicyKind::IgnoreRule,
                        operation_name: operation_name.clone(),
                        payload: json!({ "paths": compare.ignore_paths }),
                        updated_at: now,
                    });
                }
                for (tidx, tol) in compare.time_tolerances.iter().enumerate() {
                    policies.push(ReplayPolicy {
                        workspace_id,
                        id: format!("case-time-{id}-{tidx}"),
                        service_name: service_name.clone(),
                        kind: PolicyKind::TimeTolerance,
                        operation_name: operation_name.clone(),
                        payload: json!({
                            "toleranceMs": tol.tolerance_ms,
                            "paths": tol.paths,
                        }),
                        updated_at: now,
                    });
                }
            }
            for (cidx, entry) in assertions.cel.iter().enumerate() {
                let spec = match entry {
                    ReplayCaseCelEntry::Expr(expr) => CelAssertionSpec {
                        id: format!("assert-{}", cidx + 1),
                        expression: expr.clone(),
                        message: None,
                    },
                    ReplayCaseCelEntry::Spec(spec) => spec.clone(),
                };
                cel_specs.push(spec);
            }
        }

        Ok((tc, policies, cel_specs))
    }
}

#[derive(Debug, Clone)]
pub struct LoadedReplayCase {
    pub path: PathBuf,
    pub document: ReplayCaseDocument,
    pub test_case: TestCase,
    pub policies: Vec<ReplayPolicy>,
    pub cel: Vec<CelAssertionSpec>,
}

pub fn load_replay_case_file(path: &Path, workspace_id: WorkspaceId) -> Result<LoadedReplayCase> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("read replay case YAML {}", path.display()))?;
    let document: ReplayCaseDocument = serde_yaml::from_str(&raw)
        .with_context(|| format!("parse replay case YAML {}", path.display()))?;
    let (test_case, policies, cel) = document
        .into_test_case(workspace_id)
        .with_context(|| format!("validate replay case {}", path.display()))?;
    Ok(LoadedReplayCase {
        path: path.to_path_buf(),
        document,
        test_case,
        policies,
        cel,
    })
}

fn is_non_hidden_yaml_file(path: &Path) -> bool {
    let is_hidden = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with('.'));
    !is_hidden
        && path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| matches!(ext, "yaml" | "yml"))
}

pub fn load_replay_cases_from_paths(
    paths: &[PathBuf],
    workspace_id: WorkspaceId,
) -> Result<Vec<LoadedReplayCase>> {
    let mut files = Vec::new();
    for path in paths {
        if path.is_dir() {
            let mut entries = Vec::new();
            for entry in fs::read_dir(path)
                .with_context(|| format!("read replay cases directory {}", path.display()))?
            {
                let entry = entry?;
                let p = entry.path();
                if is_non_hidden_yaml_file(&p) {
                    entries.push(p);
                }
            }
            entries.sort();
            files.extend(entries);
        } else if path.is_file() {
            files.push(path.to_path_buf());
        } else {
            bail!("replay case path does not exist: {}", path.display());
        }
    }

    let mut out = Vec::with_capacity(files.len());
    for file in files {
        out.push(load_replay_case_file(&file, workspace_id)?);
    }
    Ok(out)
}

pub fn write_replay_case_file(path: &Path, doc: &ReplayCaseDocument) -> Result<()> {
    doc.validate()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create directory {}", parent.display()))?;
    }
    let rendered = serde_yaml::to_string(doc).context("serialize ReplayCase YAML")?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("case.yaml");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));
    if let Err(err) = fs::write(&tmp_path, &rendered) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err)
            .with_context(|| format!("write temporary replay case {}", tmp_path.display()));
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err).with_context(|| format!("commit replay case {}", path.display()));
    }
    Ok(())
}

/// Abstract case, policy, plan, and compare persistence shared across Postgres and local YAML files.
pub trait ReplayCaseStore: Send + Sync {
    fn get_test_case(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<TestCase>>>;

    fn list_test_cases(
        &self,
        workspace_id: WorkspaceId,
        filter: &TestCaseFilter,
    ) -> BoxFuture<'_, Result<Vec<TestCase>>>;

    fn upsert_test_case<'a>(&'a self, input: &'a TestCase) -> BoxFuture<'a, Result<TestCase>>;

    fn delete_test_case(&self, workspace_id: WorkspaceId, id: &str) -> BoxFuture<'_, Result<bool>>;

    fn get_case_assertions(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<(Vec<ReplayPolicy>, Vec<CelAssertionSpec>)>>;

    fn upsert_replay_policy<'a>(
        &'a self,
        policy: &'a ReplayPolicy,
    ) -> BoxFuture<'a, Result<ReplayPolicy>>;

    fn list_replay_policies<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        kind: Option<PolicyKind>,
    ) -> BoxFuture<'a, Result<Vec<ReplayPolicy>>>;

    fn delete_replay_policy(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<bool>>;

    fn upsert_replay_plan<'a>(&'a self, plan: &'a ReplayPlan) -> BoxFuture<'a, Result<ReplayPlan>>;

    fn update_replay_plan_status(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
        status: ReplayPlanStatus,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>>;

    fn get_replay_plan(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>>;

    fn list_replay_plans<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<ReplayPlan>>>;

    fn upsert_replay_plan_item<'a>(
        &'a self,
        item: &'a ReplayPlanItem,
    ) -> BoxFuture<'a, Result<ReplayPlanItem>>;

    fn list_replay_plan_items(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
    ) -> BoxFuture<'_, Result<Vec<ReplayPlanItem>>>;

    fn insert_compare_result<'a>(
        &'a self,
        result: &'a CompareResult,
    ) -> BoxFuture<'a, Result<CompareResult>>;

    fn list_compare_results<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        plan_id: Option<&'a str>,
        case_id: Option<&'a str>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<CompareResult>>>;
}

/// Hosted PostgreSQL backend delegating to [`ArexRepository`].
#[derive(Clone)]
pub struct PostgresCaseStore {
    repo: ArexRepository,
}

impl PostgresCaseStore {
    pub fn new(repo: ArexRepository) -> Self {
        Self { repo }
    }
}

impl ReplayCaseStore for PostgresCaseStore {
    fn get_test_case(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<TestCase>>> {
        let id = id.to_string();
        Box::pin(async move { self.repo.get_test_case(workspace_id, &id).await })
    }

    fn list_test_cases(
        &self,
        workspace_id: WorkspaceId,
        filter: &TestCaseFilter,
    ) -> BoxFuture<'_, Result<Vec<TestCase>>> {
        let filter = filter.clone();
        Box::pin(async move { self.repo.list_test_cases(workspace_id, &filter).await })
    }

    fn upsert_test_case<'a>(&'a self, input: &'a TestCase) -> BoxFuture<'a, Result<TestCase>> {
        Box::pin(async move { self.repo.upsert_test_case(input).await })
    }

    fn delete_test_case(&self, workspace_id: WorkspaceId, id: &str) -> BoxFuture<'_, Result<bool>> {
        let id = id.to_string();
        Box::pin(async move { self.repo.delete_test_case(workspace_id, &id).await })
    }

    fn get_case_assertions(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<(Vec<ReplayPolicy>, Vec<CelAssertionSpec>)>> {
        let id = id.to_string();
        Box::pin(async move {
            let Some(doc_rec) = self
                .repo
                .get_test_case_document(workspace_id, &id, None)
                .await?
            else {
                return Ok((Vec::new(), Vec::new()));
            };
            let Some(arex_spec) = doc_rec.payload.get("arexSpec") else {
                return Ok((Vec::new(), Vec::new()));
            };

            let mut cel_specs = Vec::new();
            if let Some(raw_assertions) = arex_spec
                .get("assertionRules")
                .and_then(|ar| ar.get("assertions"))
                .filter(|v| !v.is_null())
            {
                cel_specs = serde_json::from_value::<Vec<CelAssertionSpec>>(raw_assertions.clone())
                    .with_context(|| {
                        format!(
                            "parse test_case_document `{id}` arexSpec.assertionRules.assertions"
                        )
                    })?;
                for spec in &cel_specs {
                    validate_case_assertion(&spec.expression).map_err(|err| {
                        anyhow!(
                            "invalid CEL assertion `{}` on test_case_document `{id}`: {err}",
                            spec.expression
                        )
                    })?;
                }
            }

            let mut policies = Vec::new();
            if let Some(raw_compare) = arex_spec.get("compareRules").filter(|v| !v.is_null()) {
                let compare: ReplayCaseCompareRules = serde_json::from_value(raw_compare.clone())
                    .with_context(|| {
                    format!("parse test_case_document `{id}` arexSpec.compareRules")
                })?;
                let service_name = doc_rec.service_name.clone();
                let now = doc_rec.updated_at;
                if !compare.ignore_paths.is_empty() {
                    policies.push(ReplayPolicy {
                        workspace_id,
                        id: format!("case-ignore-{id}"),
                        service_name: service_name.clone(),
                        kind: PolicyKind::IgnoreRule,
                        operation_name: None,
                        payload: json!({ "paths": compare.ignore_paths }),
                        updated_at: now,
                    });
                }
                for (tidx, tol) in compare.time_tolerances.iter().enumerate() {
                    policies.push(ReplayPolicy {
                        workspace_id,
                        id: format!("case-time-{id}-{tidx}"),
                        service_name: service_name.clone(),
                        kind: PolicyKind::TimeTolerance,
                        operation_name: None,
                        payload: json!({
                            "toleranceMs": tol.tolerance_ms,
                            "paths": tol.paths,
                        }),
                        updated_at: now,
                    });
                }
            }

            Ok((policies, cel_specs))
        })
    }

    fn upsert_replay_policy<'a>(
        &'a self,
        policy: &'a ReplayPolicy,
    ) -> BoxFuture<'a, Result<ReplayPolicy>> {
        Box::pin(async move { self.repo.upsert_replay_policy(policy).await })
    }

    fn list_replay_policies<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        kind: Option<PolicyKind>,
    ) -> BoxFuture<'a, Result<Vec<ReplayPolicy>>> {
        Box::pin(async move {
            self.repo
                .list_replay_policies(workspace_id, service_name, kind)
                .await
        })
    }

    fn delete_replay_policy(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<bool>> {
        let id = id.to_string();
        Box::pin(async move { self.repo.delete_replay_policy(workspace_id, &id).await })
    }

    fn upsert_replay_plan<'a>(&'a self, plan: &'a ReplayPlan) -> BoxFuture<'a, Result<ReplayPlan>> {
        Box::pin(async move { self.repo.upsert_replay_plan(plan).await })
    }

    fn update_replay_plan_status(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
        status: ReplayPlanStatus,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        let plan_id = plan_id.to_string();
        Box::pin(async move {
            self.repo
                .update_replay_plan_status(workspace_id, &plan_id, status)
                .await
        })
    }

    fn get_replay_plan(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        let id = id.to_string();
        Box::pin(async move { self.repo.get_replay_plan(workspace_id, &id).await })
    }

    fn list_replay_plans<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<ReplayPlan>>> {
        Box::pin(async move {
            self.repo
                .list_replay_plans(workspace_id, service_name, limit)
                .await
        })
    }

    fn upsert_replay_plan_item<'a>(
        &'a self,
        item: &'a ReplayPlanItem,
    ) -> BoxFuture<'a, Result<ReplayPlanItem>> {
        Box::pin(async move { self.repo.upsert_replay_plan_item(item).await })
    }

    fn list_replay_plan_items(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
    ) -> BoxFuture<'_, Result<Vec<ReplayPlanItem>>> {
        let plan_id = plan_id.to_string();
        Box::pin(async move {
            self.repo
                .list_replay_plan_items(workspace_id, &plan_id)
                .await
        })
    }

    fn insert_compare_result<'a>(
        &'a self,
        result: &'a CompareResult,
    ) -> BoxFuture<'a, Result<CompareResult>> {
        Box::pin(async move { self.repo.insert_compare_result(result).await })
    }

    fn list_compare_results<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        plan_id: Option<&'a str>,
        case_id: Option<&'a str>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<CompareResult>>> {
        Box::pin(async move {
            self.repo
                .list_compare_results(workspace_id, plan_id, case_id, limit)
                .await
        })
    }
}

/// Fail-closed store returned in cloud mode when no Postgres/extension store backs replay cases.
#[derive(Clone, Copy, Default)]
pub struct UnavailableCaseStore;

fn cloud_db_required_err() -> anyhow::Error {
    anyhow!("AREX_DATABASE_URL is required in cloud mode")
}

impl ReplayCaseStore for UnavailableCaseStore {
    fn get_test_case(&self, _: WorkspaceId, _: &str) -> BoxFuture<'_, Result<Option<TestCase>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn list_test_cases(
        &self,
        _: WorkspaceId,
        _: &TestCaseFilter,
    ) -> BoxFuture<'_, Result<Vec<TestCase>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn upsert_test_case<'a>(&'a self, _: &'a TestCase) -> BoxFuture<'a, Result<TestCase>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn delete_test_case(&self, _: WorkspaceId, _: &str) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn get_case_assertions(
        &self,
        _: WorkspaceId,
        _: &str,
    ) -> BoxFuture<'_, Result<(Vec<ReplayPolicy>, Vec<CelAssertionSpec>)>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn upsert_replay_policy<'a>(
        &'a self,
        _: &'a ReplayPolicy,
    ) -> BoxFuture<'a, Result<ReplayPolicy>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn list_replay_policies<'a>(
        &'a self,
        _: WorkspaceId,
        _: Option<&'a ServiceName>,
        _: Option<PolicyKind>,
    ) -> BoxFuture<'a, Result<Vec<ReplayPolicy>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn delete_replay_policy(&self, _: WorkspaceId, _: &str) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn upsert_replay_plan<'a>(&'a self, _: &'a ReplayPlan) -> BoxFuture<'a, Result<ReplayPlan>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn update_replay_plan_status(
        &self,
        _: WorkspaceId,
        _: &str,
        _: ReplayPlanStatus,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn get_replay_plan(
        &self,
        _: WorkspaceId,
        _: &str,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn list_replay_plans<'a>(
        &self,
        _: WorkspaceId,
        _: Option<&'a ServiceName>,
        _: usize,
    ) -> BoxFuture<'a, Result<Vec<ReplayPlan>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn upsert_replay_plan_item<'a>(
        &'a self,
        _: &'a ReplayPlanItem,
    ) -> BoxFuture<'a, Result<ReplayPlanItem>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn list_replay_plan_items(
        &self,
        _: WorkspaceId,
        _: &str,
    ) -> BoxFuture<'_, Result<Vec<ReplayPlanItem>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn insert_compare_result<'a>(
        &'a self,
        _: &'a CompareResult,
    ) -> BoxFuture<'a, Result<CompareResult>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }

    fn list_compare_results<'a>(
        &'a self,
        _: WorkspaceId,
        _: Option<&'a str>,
        _: Option<&'a str>,
        _: usize,
    ) -> BoxFuture<'a, Result<Vec<CompareResult>>> {
        Box::pin(async { Err(cloud_db_required_err()) })
    }
}

#[derive(Default)]
struct LocalRuntimeState {
    plans: HashMap<(WorkspaceId, String), ReplayPlan>,
    plan_items: HashMap<(WorkspaceId, String), Vec<ReplayPlanItem>>,
    compare_results: Vec<CompareResult>,
}

/// Zero-Postgres local store backed by portable `.blackbox/cases/*.yaml` files
/// plus in-memory plan/compare run tracking and optional `policies.yaml` persistence.
#[derive(Clone)]
pub struct LocalFileCaseStore {
    cases_dir: PathBuf,
    policies_path: PathBuf,
    primary_workspace_id: WorkspaceId,
    cases_lock: Arc<Mutex<()>>,
    policies_lock: Arc<Mutex<()>>,
    state: Arc<RwLock<LocalRuntimeState>>,
}

impl LocalFileCaseStore {
    pub fn new(cases_dir: impl Into<PathBuf>, policies_path: impl Into<PathBuf>) -> Self {
        Self {
            cases_dir: cases_dir.into(),
            policies_path: policies_path.into(),
            primary_workspace_id: WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID)
                .expect("valid default local workspace UUID"),
            cases_lock: Arc::new(Mutex::new(())),
            policies_lock: Arc::new(Mutex::new(())),
            state: Arc::new(RwLock::new(LocalRuntimeState::default())),
        }
    }

    pub fn with_workspace_id(mut self, workspace_id: WorkspaceId) -> Self {
        self.primary_workspace_id = workspace_id;
        self
    }

    pub fn cases_dir(&self) -> &Path {
        &self.cases_dir
    }

    fn cases_dir_for_workspace(&self, workspace_id: WorkspaceId) -> PathBuf {
        if workspace_id == self.primary_workspace_id {
            self.cases_dir.clone()
        } else {
            self.cases_dir
                .join(".workspaces")
                .join(workspace_id.to_string())
        }
    }

    fn policies_path_for_workspace(&self, workspace_id: WorkspaceId) -> PathBuf {
        if workspace_id == self.primary_workspace_id {
            self.policies_path.clone()
        } else {
            self.policies_path
                .parent()
                .unwrap_or(&self.cases_dir)
                .join(".workspaces")
                .join(workspace_id.to_string())
                .join("policies.yaml")
        }
    }
}

fn collect_yaml_files(dir: &Path) -> Result<Vec<PathBuf>> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).with_context(|| format!("read cases dir {}", dir.display()))? {
        let entry = entry?;
        let path = entry.path();
        if is_non_hidden_yaml_file(&path) {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

fn raw_yaml_matches_case_id(path: &Path, safe_id: &str) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(doc_val) = serde_yaml::from_str::<serde_yaml::Value>(&raw) else {
        return false;
    };
    doc_val
        .get("metadata")
        .and_then(|m| m.get("name"))
        .and_then(|n| n.as_str())
        .is_some_and(|n| n.trim() == safe_id)
}

fn scan_valid_case_entries(
    dir: &Path,
    workspace_id: WorkspaceId,
) -> Result<Vec<(PathBuf, ReplayCaseDocument, TestCase)>> {
    let files = collect_yaml_files(dir)?;
    let mut out = Vec::with_capacity(files.len());
    for path in files {
        match load_replay_case_file(&path, workspace_id) {
            Ok(loaded) => out.push((loaded.path, loaded.document, loaded.test_case)),
            Err(err) => {
                warn!(
                    "ignoring invalid or unreadable replay case file {}: {err:#}",
                    path.display()
                );
            }
        }
    }
    Ok(out)
}

fn load_target_case_file(
    dir: &Path,
    workspace_id: WorkspaceId,
    safe_id: &str,
) -> Result<Option<LoadedReplayCase>> {
    for ext in ["yaml", "yml"] {
        let direct = dir.join(format!("{safe_id}.{ext}"));
        if direct.is_file() {
            let loaded = load_replay_case_file(&direct, workspace_id)?;
            if loaded.test_case.id == safe_id {
                return Ok(Some(loaded));
            }
        }
    }
    for path in collect_yaml_files(dir)? {
        if raw_yaml_matches_case_id(&path, safe_id) {
            let loaded = load_replay_case_file(&path, workspace_id)?;
            if loaded.test_case.id == safe_id {
                return Ok(Some(loaded));
            }
        }
    }
    Ok(None)
}

fn read_policies_sync(path: &Path) -> Result<Vec<ReplayPolicy>> {
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let raw =
        fs::read_to_string(path).with_context(|| format!("read policies {}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_yaml::from_str::<Vec<ReplayPolicy>>(&raw)
        .with_context(|| format!("parse policies {}", path.display()))
}

fn write_policies_sync(path: &Path, policies: &[ReplayPolicy]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create policies dir {}", parent.display()))?;
    }
    let rendered = serde_yaml::to_string(policies).context("serialize policies YAML")?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("policies.yaml");
    let tmp = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));
    if let Err(err) = fs::write(&tmp, rendered) {
        let _ = fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("write temporary policies {}", tmp.display()));
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("commit policies {}", path.display()));
    }
    Ok(())
}

impl ReplayCaseStore for LocalFileCaseStore {
    fn get_test_case(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<TestCase>>> {
        let id = id.to_string();
        Box::pin(async move {
            let safe_id = validate_safe_case_id(&id)?;
            let dir = self.cases_dir_for_workspace(workspace_id);
            let _guard = self.cases_lock.lock().await;
            let loaded = tokio::task::spawn_blocking(move || {
                load_target_case_file(&dir, workspace_id, &safe_id)
            })
            .await
            .context("join local replay case read")??;
            Ok(loaded.map(|l| l.test_case))
        })
    }

    fn list_test_cases(
        &self,
        workspace_id: WorkspaceId,
        filter: &TestCaseFilter,
    ) -> BoxFuture<'_, Result<Vec<TestCase>>> {
        let filter = filter.clone();
        Box::pin(async move {
            let limit = if filter.limit == 0 {
                100
            } else {
                filter.limit.clamp(1, 1000)
            };
            let needle = filter
                .query
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase);

            let dir = self.cases_dir_for_workspace(workspace_id);
            let _guard = self.cases_lock.lock().await;
            let entries =
                tokio::task::spawn_blocking(move || scan_valid_case_entries(&dir, workspace_id))
                    .await
                    .context("join local replay case scan")??;

            let mut out = Vec::new();
            for (_, _, tc) in entries {
                if let Some(svc) = &filter.service_name {
                    if &tc.service_name != svc {
                        continue;
                    }
                }
                if let Some(suite) = &filter.suite_name {
                    if tc.suite_name.as_deref() != Some(suite.as_str()) {
                        continue;
                    }
                }
                if let Some(op) = &filter.operation_name {
                    if tc.operation_name.as_deref() != Some(op.as_str()) {
                        continue;
                    }
                }
                if let Some(src) = filter.source {
                    if tc.source != src {
                        continue;
                    }
                }
                if let Some(tid) = &filter.source_trace_id {
                    if tc.source_trace_id.as_deref() != Some(tid.as_str()) {
                        continue;
                    }
                }
                if !filter.labels.is_empty()
                    && !filter.labels.iter().all(|lbl| tc.labels.contains(lbl))
                {
                    continue;
                }
                if let Some(q) = &needle {
                    let hay = format!(
                        "{} {} {} {}",
                        tc.id,
                        tc.title,
                        tc.description,
                        tc.operation_name.as_deref().unwrap_or("")
                    )
                    .to_ascii_lowercase();
                    if !hay.contains(q) {
                        continue;
                    }
                }
                out.push(tc);
                if out.len() >= limit {
                    break;
                }
            }
            Ok(out)
        })
    }

    fn upsert_test_case<'a>(&'a self, input: &'a TestCase) -> BoxFuture<'a, Result<TestCase>> {
        Box::pin(async move {
            let safe_id = validate_safe_case_id(&input.id)?;
            let mut normalized = input.clone();
            normalized.id = safe_id.clone();

            let dir = self.cases_dir_for_workspace(input.workspace_id);
            let _guard = self.cases_lock.lock().await;
            let saved = normalized.clone();
            tokio::task::spawn_blocking(move || -> Result<()> {
                let mut existing_path: Option<PathBuf> = None;
                let mut existing_assertions: Option<ReplayCaseAssertions> = None;
                for (path, doc, tc) in scan_valid_case_entries(&dir, saved.workspace_id)? {
                    if tc.id == safe_id {
                        existing_path = Some(path);
                        existing_assertions = doc.assertions;
                        break;
                    }
                }

                let target_path =
                    existing_path.unwrap_or_else(|| dir.join(format!("{safe_id}.yaml")));
                let mut doc = ReplayCaseDocument::from_test_case(&saved, &[], &[]);
                if existing_assertions.is_some() {
                    doc.assertions = existing_assertions;
                }
                write_replay_case_file(&target_path, &doc)
            })
            .await
            .context("join local replay case upsert")??;
            Ok(normalized)
        })
    }

    fn delete_test_case(&self, workspace_id: WorkspaceId, id: &str) -> BoxFuture<'_, Result<bool>> {
        let id = id.to_string();
        Box::pin(async move {
            let safe_id = validate_safe_case_id(&id)?;
            let dir = self.cases_dir_for_workspace(workspace_id);
            let _guard = self.cases_lock.lock().await;
            tokio::task::spawn_blocking(move || -> Result<bool> {
                if let Some(loaded) = load_target_case_file(&dir, workspace_id, &safe_id)? {
                    fs::remove_file(&loaded.path)
                        .with_context(|| format!("remove replay case {}", loaded.path.display()))?;
                    return Ok(true);
                }
                Ok(false)
            })
            .await
            .context("join local replay case delete")?
        })
    }

    fn get_case_assertions(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<(Vec<ReplayPolicy>, Vec<CelAssertionSpec>)>> {
        let id = id.to_string();
        Box::pin(async move {
            let safe_id = validate_safe_case_id(&id)?;
            let dir = self.cases_dir_for_workspace(workspace_id);
            let _guard = self.cases_lock.lock().await;
            let loaded = tokio::task::spawn_blocking(move || {
                load_target_case_file(&dir, workspace_id, &safe_id)
            })
            .await
            .context("join local replay case assertion read")??;
            Ok(loaded
                .map(|l| (l.policies, l.cel))
                .unwrap_or_else(|| (Vec::new(), Vec::new())))
        })
    }

    fn upsert_replay_policy<'a>(
        &'a self,
        policy: &'a ReplayPolicy,
    ) -> BoxFuture<'a, Result<ReplayPolicy>> {
        Box::pin(async move {
            let policies_path = self.policies_path_for_workspace(policy.workspace_id);
            let mut saved = policy.clone();
            saved.updated_at = Utc::now();
            let to_save = saved.clone();
            let _guard = self.policies_lock.lock().await;
            tokio::task::spawn_blocking(move || -> Result<ReplayPolicy> {
                let mut policies = read_policies_sync(&policies_path)?;
                if let Some(slot) = policies
                    .iter_mut()
                    .find(|p| p.workspace_id == to_save.workspace_id && p.id == to_save.id)
                {
                    *slot = to_save.clone();
                } else {
                    policies.push(to_save.clone());
                }
                write_policies_sync(&policies_path, &policies)?;
                Ok(to_save)
            })
            .await
            .context("join local policy upsert")?
        })
    }

    fn list_replay_policies<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        kind: Option<PolicyKind>,
    ) -> BoxFuture<'a, Result<Vec<ReplayPolicy>>> {
        let svc_filter = service_name.cloned();
        Box::pin(async move {
            let policies_path = self.policies_path_for_workspace(workspace_id);
            let _guard = self.policies_lock.lock().await;
            let policies = tokio::task::spawn_blocking(move || read_policies_sync(&policies_path))
                .await
                .context("join local policy read")??;
            Ok(policies
                .into_iter()
                .filter(|p| {
                    p.workspace_id == workspace_id
                        && svc_filter.as_ref().is_none_or(|svc| &p.service_name == svc)
                        && kind.is_none_or(|k| p.kind == k)
                })
                .collect())
        })
    }

    fn delete_replay_policy(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<bool>> {
        let id = id.to_string();
        Box::pin(async move {
            let policies_path = self.policies_path_for_workspace(workspace_id);
            let _guard = self.policies_lock.lock().await;
            tokio::task::spawn_blocking(move || -> Result<bool> {
                let mut policies = read_policies_sync(&policies_path)?;
                let before = policies.len();
                policies.retain(|p| !(p.workspace_id == workspace_id && p.id == id));
                let deleted = policies.len() != before;
                if deleted {
                    write_policies_sync(&policies_path, &policies)?;
                }
                Ok(deleted)
            })
            .await
            .context("join local policy delete")?
        })
    }

    fn upsert_replay_plan<'a>(&'a self, plan: &'a ReplayPlan) -> BoxFuture<'a, Result<ReplayPlan>> {
        Box::pin(async move {
            let mut saved = plan.clone();
            saved.updated_at = Utc::now();
            self.state
                .write()
                .await
                .plans
                .insert((saved.workspace_id, saved.id.clone()), saved.clone());
            Ok(saved)
        })
    }

    fn update_replay_plan_status(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
        status: ReplayPlanStatus,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        let plan_id = plan_id.to_string();
        Box::pin(async move {
            let mut guard = self.state.write().await;
            if let Some(plan) = guard.plans.get_mut(&(workspace_id, plan_id)) {
                plan.status = status;
                plan.updated_at = Utc::now();
                return Ok(Some(plan.clone()));
            }
            Ok(None)
        })
    }

    fn get_replay_plan(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> BoxFuture<'_, Result<Option<ReplayPlan>>> {
        let id = id.to_string();
        Box::pin(async move {
            let guard = self.state.read().await;
            Ok(guard.plans.get(&(workspace_id, id)).cloned())
        })
    }

    fn list_replay_plans<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        service_name: Option<&'a ServiceName>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<ReplayPlan>>> {
        Box::pin(async move {
            let guard = self.state.read().await;
            let mut rows: Vec<ReplayPlan> = guard
                .plans
                .values()
                .filter(|p| {
                    p.workspace_id == workspace_id
                        && service_name.is_none_or(|svc| &p.service_name == svc)
                })
                .cloned()
                .collect();
            rows.sort_by_key(|a| std::cmp::Reverse(a.created_at));
            rows.truncate(limit.clamp(1, 500));
            Ok(rows)
        })
    }

    fn upsert_replay_plan_item<'a>(
        &'a self,
        item: &'a ReplayPlanItem,
    ) -> BoxFuture<'a, Result<ReplayPlanItem>> {
        Box::pin(async move {
            let mut saved = item.clone();
            saved.updated_at = Utc::now();
            let mut guard = self.state.write().await;
            let items = guard
                .plan_items
                .entry((saved.workspace_id, saved.plan_id.clone()))
                .or_default();
            if let Some(slot) = items.iter_mut().find(|existing| existing.id == saved.id) {
                *slot = saved.clone();
            } else {
                items.push(saved.clone());
            }
            Ok(saved)
        })
    }

    fn list_replay_plan_items(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
    ) -> BoxFuture<'_, Result<Vec<ReplayPlanItem>>> {
        let plan_id = plan_id.to_string();
        Box::pin(async move {
            let guard = self.state.read().await;
            Ok(guard
                .plan_items
                .get(&(workspace_id, plan_id))
                .cloned()
                .unwrap_or_default())
        })
    }

    fn insert_compare_result<'a>(
        &'a self,
        result: &'a CompareResult,
    ) -> BoxFuture<'a, Result<CompareResult>> {
        Box::pin(async move {
            let saved = result.clone();
            self.state.write().await.compare_results.push(saved.clone());
            Ok(saved)
        })
    }

    fn list_compare_results<'a>(
        &'a self,
        workspace_id: WorkspaceId,
        plan_id: Option<&'a str>,
        case_id: Option<&'a str>,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<CompareResult>>> {
        Box::pin(async move {
            let guard = self.state.read().await;
            let mut rows: Vec<CompareResult> = guard
                .compare_results
                .iter()
                .filter(|r| {
                    r.workspace_id == workspace_id
                        && plan_id.is_none_or(|p| r.plan_id == p)
                        && case_id.is_none_or(|c| r.case_id == c)
                })
                .cloned()
                .collect();
            rows.sort_by_key(|a| std::cmp::Reverse(a.created_at));
            rows.truncate(limit.clamp(1, 1000));
            Ok(rows)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;
    use tempfile::TempDir;

    #[test]
    fn yaml_round_trip_preserves_assertions_and_mocks() {
        let yaml = r#"
apiVersion: blackbox.softprobe.ai/v1
kind: ReplayCase
metadata:
  name: checkout-flight-search
  sourceTraceId: 4bf92f3577b34da6a3ce929d0e0e4736
  service: travel-ota
request:
  method: POST
  path: /api/flights/search
  headers:
    content-type: application/json
  body: '{"origin":"SFO","destination":"NRT"}'
response:
  status: 200
  body: '{"offers":[{"id":"OF-1"}]}'
mocks:
  - category: HttpClient
    operation: POST https://spair.softprobe.ai/ndc/v21.3/AirShopping
    requestMatch:
      path: /ndc/v21.3/AirShopping
    response:
      status: 200
      body: '{"offers":[{"id":"OF-1"}]}'
assertions:
  compare:
    ignorePaths: ["$.requestId", "$.timestamp"]
  cel:
    - "response.status == 200"
    - "size(response.body.offers) > 0"
"#;
        let doc: ReplayCaseDocument = serde_yaml::from_str(yaml).expect("parse ReplayCase YAML");
        let ws = WorkspaceId::from_str("00000000-0000-4000-8000-000000000001").unwrap();
        let (tc, policies, cel) = doc.into_test_case(ws).expect("convert ReplayCase");
        assert_eq!(tc.id, "checkout-flight-search");
        assert_eq!(tc.service_name.as_str(), "travel-ota");
        assert_eq!(tc.payload.mocks.len(), 1);
        assert_eq!(policies.len(), 1);
        assert_eq!(cel.len(), 2);

        let rt = ReplayCaseDocument::from_test_case(&tc, &policies, &cel);
        assert_eq!(rt.metadata.name, "checkout-flight-search");
        assert_eq!(rt.assertions.as_ref().unwrap().cel.len(), 2);
    }

    #[tokio::test]
    async fn local_file_case_store_crud_and_policy_persistence() {
        let dir = TempDir::new().unwrap();
        let cases_dir = dir.path().join(".blackbox/cases");
        let policies_path = dir.path().join(".blackbox/policies.yaml");
        let store = LocalFileCaseStore::new(&cases_dir, &policies_path);
        let ws = WorkspaceId::from_str("00000000-0000-4000-8000-000000000001").unwrap();
        let ws_other = WorkspaceId::from_str("00000000-0000-4000-8000-000000000002").unwrap();

        for bad_id in ["../escape", "bad case", "bad:id", ".hidden", "nested/id"] {
            let err = validate_safe_case_id(bad_id).unwrap_err().to_string();
            assert!(
                err.contains("[A-Za-z0-9._-]"),
                "unexpected err for {bad_id}: {err}"
            );
        }

        let now = Utc::now();
        let tc = TestCase {
            workspace_id: ws,
            id: "ota-search".to_string(),
            service_name: ServiceName::parse("travel-ota").unwrap(),
            operation_name: Some("POST /api/flights/search".to_string()),
            title: "Search".to_string(),
            description: "Local search".to_string(),
            labels: vec!["smoke".to_string()],
            suite_name: Some("ota".to_string()),
            source: TestCaseSource::Pinned,
            source_trace_id: Some("4bf92f3577b34da6a3ce929d0e0e4736".to_string()),
            source_session_id: None,
            environment: Some(0),
            version: None,
            payload: TestCasePayload {
                entry: EntryCapture {
                    agent: None,
                    method: "POST".to_string(),
                    path: "/api/flights/search".to_string(),
                    headers: BTreeMap::new(),
                    request_body: Some(r#"{"origin":"SFO"}"#.to_string()),
                    recorded_status: 200,
                    recorded_headers: BTreeMap::new(),
                    recorded_body: Some(r#"{"offers":[]}"#.to_string()),
                    segment_id: None,
                    payload_capture: None,
                },
                mocks: Vec::new(),
            },
            created_at: now,
            updated_at: now,
        };
        store.upsert_test_case(&tc).await.unwrap();
        assert!(cases_dir.join("ota-search.yaml").is_file());

        // Workspace isolation: a second workspace cannot see or delete primary workspace cases/policies.
        assert!(store
            .get_test_case(ws_other, "ota-search")
            .await
            .unwrap()
            .is_none());
        assert!(store
            .list_test_cases(ws_other, &TestCaseFilter::default())
            .await
            .unwrap()
            .is_empty());
        assert!(!store
            .delete_test_case(ws_other, "ota-search")
            .await
            .unwrap());

        let loaded = store
            .get_test_case(ws, "ota-search")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.id, "ota-search");
        assert_eq!(loaded.payload.entry.method, "POST");

        // Unrelated corrupt YAML file does not break list_test_cases, while invalid CEL on a targeted case errors strictly.
        fs::write(cases_dir.join("corrupt-unrelated.yaml"), ":::[broken").unwrap();
        fs::write(
            cases_dir.join("bad-cel.yaml"),
            r#"
apiVersion: blackbox.softprobe.ai/v1
kind: ReplayCase
metadata:
  name: bad-cel
  service: travel-ota
request:
  method: GET
  path: /health
assertions:
  cel:
    - "invalid_root_var == 1"
"#,
        )
        .unwrap();
        let listed = store
            .list_test_cases(ws, &TestCaseFilter::default())
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "ota-search");
        assert!(store.get_case_assertions(ws, "bad-cel").await.is_err());

        store
            .upsert_replay_policy(&ReplayPolicy {
                workspace_id: ws,
                id: "pol-1".to_string(),
                service_name: ServiceName::parse("travel-ota").unwrap(),
                kind: PolicyKind::IgnoreRule,
                operation_name: None,
                payload: json!({"paths": ["$.timestamp"]}),
                updated_at: now,
            })
            .await
            .unwrap();
        assert!(store
            .list_replay_policies(ws_other, None, None)
            .await
            .unwrap()
            .is_empty());

        let reloaded = LocalFileCaseStore::new(&cases_dir, &policies_path);
        let pols = reloaded.list_replay_policies(ws, None, None).await.unwrap();
        assert_eq!(pols.len(), 1);
        assert!(reloaded.delete_test_case(ws, "ota-search").await.unwrap());
        assert!(!cases_dir.join("ota-search.yaml").exists());
        assert!(UnavailableCaseStore.get_test_case(ws, "x").await.is_err());
    }
}
