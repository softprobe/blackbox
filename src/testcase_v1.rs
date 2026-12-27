//! Unified `arex.test-case/v1` CRUD, baseline export & fork with `SensitivePolicy`
//! redaction, single-case & suite execution with Google CEL assertions, CTRF/JUnit
//! import & export, and issue-tracker coverage & defect filing.

use crate::auth::BoundWorkspace;
use crate::cel_eval::{
    evaluate_case_assertions, validate_case_assertion, AssertionEvalContext, CelAssertionSpec,
    OutboundCallObservation,
};
use crate::compare::compare_bodies;
use crate::domain::{validate_target_endpoint, MockStub, ServiceName, TargetPayload};
use crate::mocker::{lookup_mock_category, RegisterReplaySessionInput};
use crate::repo_control::{
    PinnedMockerQuery, PinnedMockerRecord, TestCaseDocumentRecord, TestCaseLinkRecord,
    TestRunResultRecord,
};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;
use std::time::Instant;
use uuid::Uuid;

pub const SCHEMA_VERSION_V1: &str = "arex.test-case/v1";
const VALID_KINDS: &[&str] = &["AREX", "EXTERNAL_AUTOMATED", "MANUAL"];
const VALID_STATUSES: &[&str] = &["DRAFT", "ACTIVE", "FLAKY", "DEPRECATED"];
const VALID_MATCH_STRATEGIES: &[&str] = &[
    "STRICT",
    "FUZZY",
    "SEQUENCE",
    "IGNORE_BODY",
    "OPERATION_ONLY",
    "EIGEN",
];
const VALID_BUG_PROVIDERS: &[&str] = &["github", "jira", "linear", "gitlab"];
const VALID_COVERAGE_PROVIDERS: &[&str] = &["github", "jira", "linear", "gitlab", "local"];
const CLOSED_BUG_STATUSES: &[&str] = &["CLOSED", "RESOLVED", "DONE"];

static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}").unwrap());
static BRACKET_TICKET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|#\d+)]").unwrap());
static ANN_TICKET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"@(?:issue|requirement)\(\s*["']?([^"')\s]+)["']?\s*\)"#).unwrap()
});
static STATUS_WORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bstatus\b").unwrap());

pub fn testcase_v1_routes() -> Router<ArexState> {
    Router::new()
        .route(
            "/api/test-cases",
            get(list_cases_v1_handler).put(upsert_case_v1_handler),
        )
        .route(
            "/api/test-cases/export-baseline",
            post(export_baseline_v1_handler),
        )
        .route("/api/test-cases/fork", post(fork_case_v1_handler))
        .route(
            "/api/test-cases/{case_id}",
            get(get_case_v1_handler).delete(delete_case_v1_handler),
        )
        .route("/api/test-runs/execute", post(execute_run_v1_handler))
        .route("/api/test-runs/import", post(import_run_v1_handler))
        .route("/api/test-runs/{run_id}/export", get(export_run_v1_handler))
        .route(
            "/api/issue-trackers/config",
            put(configure_tracker_v1_handler),
        )
        .route("/api/issue-trackers/coverage", get(get_coverage_v1_handler))
        .route("/api/issue-trackers/bugs", post(create_bug_v1_handler))
}

#[derive(Debug)]
struct V1ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl V1ApiError {
    fn validation(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "VALIDATION_ERROR",
            message: msg.into(),
        }
    }

    fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "NOT_FOUND",
            message: msg.into(),
        }
    }

    fn config_missing(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "CONFIG_MISSING",
            message: msg.into(),
        }
    }

    fn internal(err: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INTERNAL_ERROR",
            message: err.to_string(),
        }
    }

    fn service_unavailable(err: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "SERVICE_UNAVAILABLE",
            message: err.to_string(),
        }
    }
}

impl IntoResponse for V1ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "error": {
                    "code": self.code,
                    "message": self.message,
                }
            })),
        )
            .into_response()
    }
}

fn short_id(prefix: &str) -> String {
    let hex = Uuid::new_v4().simple().to_string();
    format!("{prefix}-{}", &hex[..12])
}

fn stable_hash_hex(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for (idx, p) in parts.iter().enumerate() {
        if idx > 0 {
            h.update(b"::");
        }
        h.update(p.as_bytes());
    }
    hex::encode(h.finalize())
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ListCasesV1Query {
    #[serde(default)]
    app_id: String,
    suite_path: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    tag: Option<String>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn list_cases_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<ListCasesV1Query>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&q.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    if let Some(ref k) = q.kind {
        if !k.trim().is_empty() && !VALID_KINDS.contains(&k.trim()) {
            return Err(V1ApiError::validation(format!("Invalid kind: {k}")));
        }
    }
    if let Some(ref st) = q.status {
        if !st.trim().is_empty() && !VALID_STATUSES.contains(&st.trim()) {
            return Err(V1ApiError::validation(format!("Invalid status: {st}")));
        }
    }

    let tags: Vec<String> = q
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()])
        .unwrap_or_default();

    let rows = repo
        .list_test_case_documents(
            bound.workspace_id,
            service_name.as_str(),
            q.suite_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            q.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            q.status.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            &tags,
        )
        .await
        .map_err(V1ApiError::internal)?;

    let total = rows.len();
    let page = q.page.unwrap_or(1).max(1);
    let page_size = q.page_size.unwrap_or(50).clamp(1, 200);
    let items: Vec<Value> = rows
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .map(|r| {
            json!({
                "id": r.id,
                "appId": r.service_name.as_str(),
                "suitePath": r.suite_path,
                "title": r.title,
                "kind": r.kind,
                "origin": r.origin,
                "status": r.status,
                "priority": r.priority,
                "tags": r.tags,
                "updatedAt": r.updated_at,
            })
        })
        .collect();

    Ok(Json(json!({
        "appId": service_name.as_str(),
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": items,
    })))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CaseAppQuery {
    app_id: Option<String>,
}

async fn get_case_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(case_id): Path<String>,
    Query(q): Query<CaseAppQuery>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let cid = case_id.trim();
    if cid.is_empty() {
        return Err(V1ApiError::validation("caseId is required"));
    }
    let app_filter = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let doc = repo
        .get_test_case_document(bound.workspace_id, cid, app_filter)
        .await
        .map_err(V1ApiError::internal)?
        .ok_or_else(|| V1ApiError::not_found(format!("TestCase not found: {cid}")))?;

    let bug_links = repo
        .list_test_case_links(
            bound.workspace_id,
            doc.service_name.as_str(),
            Some("LINKED_BUG"),
            None,
        )
        .await
        .unwrap_or_default();
    let case_bugs: Vec<Value> = bug_links
        .into_iter()
        .filter(|l| l.case_id == doc.id)
        .map(link_to_json)
        .collect();

    let mut out = doc.payload;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("updatedAt".to_string(), json!(doc.updated_at));
        if !case_bugs.is_empty() {
            obj.insert("bugLinks".to_string(), json!(case_bugs));
        }
    }
    Ok(Json(out))
}

async fn delete_case_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(case_id): Path<String>,
    Query(q): Query<CaseAppQuery>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let raw_app = q.app_id.as_deref().unwrap_or_default();
    let service_name =
        ServiceName::parse(raw_app).map_err(|_| V1ApiError::validation("appId is required"))?;
    let cid = case_id.trim();
    if cid.is_empty() {
        return Err(V1ApiError::validation("caseId is required"));
    }

    let deleted = repo
        .delete_test_case_document(bound.workspace_id, service_name.as_str(), cid)
        .await
        .map_err(V1ApiError::internal)?;
    if deleted {
        let _ = repo
            .replace_test_case_links(bound.workspace_id, &service_name, cid, None, &[])
            .await;
        let _ = repo
            .delete_pinned_mockers(
                bound.workspace_id,
                Some("Pinned"),
                Some(service_name.as_str()),
                None,
                Some(cid),
                None,
                None,
            )
            .await;
    }

    Ok(Json(json!({
        "deleted": deleted,
        "id": cid,
    })))
}

async fn upsert_case_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Result<Json<Value>, V1ApiError> {
    let saved = validate_and_persist_v1_case(&state, &bound, body).await?;
    Ok(Json(saved))
}

async fn validate_and_persist_v1_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    mut body: Value,
) -> Result<Value, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let Some(obj) = body.as_object_mut() else {
        return Err(V1ApiError::validation(
            "TestCase payload must be a JSON object",
        ));
    };

    let schema_ver = obj
        .get("schemaVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if schema_ver != SCHEMA_VERSION_V1 {
        return Err(V1ApiError::validation(format!(
            "Unsupported schemaVersion (expected \"{SCHEMA_VERSION_V1}\")"
        )));
    }

    let raw_app = obj.get("appId").and_then(Value::as_str).unwrap_or_default();
    let service_name =
        ServiceName::parse(raw_app).map_err(|_| V1ApiError::validation("appId is required"))?;

    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if !VALID_KINDS.contains(&kind.as_str()) {
        return Err(V1ApiError::validation(
            "Invalid kind (must be AREX, EXTERNAL_AUTOMATED, or MANUAL)",
        ));
    }

    let status = match obj.get("status").and_then(Value::as_str).map(str::trim) {
        Some(s) if !s.is_empty() => {
            if !VALID_STATUSES.contains(&s) {
                return Err(V1ApiError::validation(
                    "Invalid status (must be DRAFT, ACTIVE, FLAKY, or DEPRECATED)",
                ));
            }
            s.to_string()
        }
        _ => "ACTIVE".to_string(),
    };

    let case_id = match obj.get("id").and_then(Value::as_str).map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => short_id("tc"),
    };

    if let Some(existing) = repo
        .get_test_case_document(bound.workspace_id, &case_id, None)
        .await
        .map_err(V1ApiError::internal)?
    {
        if existing.service_name != service_name {
            return Err(V1ApiError::validation(format!(
                "Case id already belongs to another application: {case_id}"
            )));
        }
    }

    if let Some(arex_spec) = obj.get_mut("arexSpec").and_then(Value::as_object_mut) {
        if let Some(deps) = arex_spec.get("dependencies").and_then(Value::as_array) {
            for dep in deps {
                if let Some(ms) = dep.get("matchStrategy").and_then(Value::as_str) {
                    if !ms.trim().is_empty() && !VALID_MATCH_STRATEGIES.contains(&ms.trim()) {
                        return Err(V1ApiError::validation(format!(
                            "Invalid dependency matchStrategy '{ms}'"
                        )));
                    }
                }
            }
        }
        if let Some(ar_obj) = arex_spec
            .get_mut("assertionRules")
            .and_then(Value::as_object_mut)
        {
            if let Some(assertions) = ar_obj.get_mut("assertions").and_then(Value::as_array_mut) {
                for (idx, item) in assertions.iter_mut().enumerate() {
                    let Some(a_obj) = item.as_object_mut() else {
                        continue;
                    };
                    let aid = match a_obj.get("id").and_then(Value::as_str).map(str::trim) {
                        Some(s) if !s.is_empty() => s.to_string(),
                        _ => {
                            let gen_id = format!("assert-{}", idx + 1);
                            a_obj.insert("id".to_string(), json!(gen_id));
                            gen_id
                        }
                    };
                    let expr = a_obj
                        .get("expression")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if let Err(err) = validate_case_assertion(expr) {
                        return Err(V1ApiError::validation(format!(
                            "Invalid CEL assertion [{aid}]: {err}"
                        )));
                    }
                }
            }
        }
    }

    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            obj.get("arexSpec")
                .and_then(|s| s.get("input"))
                .and_then(|i| {
                    i.get("operationName")
                        .and_then(Value::as_str)
                        .or_else(|| i.get("path").and_then(Value::as_str))
                })
                .map(str::to_string)
                .unwrap_or_else(|| case_id.clone())
        });

    let suite_path = obj
        .get("suitePath")
        .and_then(Value::as_str)
        .map(|s| s.trim().trim_matches('/').to_string())
        .filter(|s| !s.is_empty());
    let origin = obj
        .get("origin")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let parent_case_id = obj
        .get("parentCaseId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let priority = obj
        .get("priority")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let description_md = obj
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tags: Vec<String> = obj
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let req_links = parse_external_links(
        obj.get("requirementLinks"),
        bound.workspace_id,
        &service_name,
        &case_id,
        "VERIFIES_REQ",
    );

    obj.insert("id".to_string(), json!(case_id));
    obj.insert("appId".to_string(), json!(service_name.as_str()));
    obj.insert("status".to_string(), json!(status));
    obj.insert("title".to_string(), json!(title));

    let doc_rec = TestCaseDocumentRecord {
        workspace_id: bound.workspace_id,
        id: case_id.clone(),
        service_name: service_name.clone(),
        suite_path,
        kind: kind.clone(),
        origin,
        parent_case_id,
        status,
        priority,
        title,
        description_md,
        tags,
        payload: body.clone(),
        updated_at: Utc::now(),
    };

    let saved = repo
        .upsert_test_case_document(&doc_rec)
        .await
        .map_err(V1ApiError::internal)?;

    repo.replace_test_case_links(
        bound.workspace_id,
        &service_name,
        &case_id,
        Some("VERIFIES_REQ"),
        &req_links,
    )
    .await
    .map_err(V1ApiError::internal)?;

    let _ = repo
        .delete_pinned_mockers(
            bound.workspace_id,
            Some("Pinned"),
            Some(service_name.as_str()),
            None,
            Some(&case_id),
            None,
            None,
        )
        .await;

    if kind == "AREX" {
        let pinned_records =
            materialize_pinned_mockers_for_case(bound.workspace_id, &service_name, &case_id, &body);
        for pm in pinned_records {
            let _ = repo.upsert_pinned_mocker(&pm).await;
        }
    }

    let mut out = saved.payload;
    if let Some(o) = out.as_object_mut() {
        o.insert("updatedAt".to_string(), json!(saved.updated_at));
    }
    Ok(out)
}

fn parse_external_links(
    node: Option<&Value>,
    workspace_id: crate::domain::WorkspaceId,
    service_name: &ServiceName,
    case_id: &str,
    relation: &str,
) -> Vec<TestCaseLinkRecord> {
    let Some(arr) = node.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(ext_id) = item
            .get("externalId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let provider = item
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("local")
            .to_ascii_lowercase();
        let id = format!(
            "lnk-{}",
            &stable_hash_hex(&[case_id, relation, &provider, ext_id])[..24]
        );
        out.push(TestCaseLinkRecord {
            workspace_id,
            id,
            service_name: service_name.clone(),
            case_id: case_id.to_string(),
            relation: relation.to_string(),
            provider,
            external_id: ext_id.to_string(),
            url: item.get("url").and_then(Value::as_str).map(str::to_string),
            title: item
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string),
            status: item
                .get("status")
                .and_then(Value::as_str)
                .map(str::to_string),
            created_from_run_id: None,
            updated_at: Utc::now(),
        });
    }
    out
}

fn link_to_json(l: TestCaseLinkRecord) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("provider".to_string(), json!(l.provider));
    m.insert("externalId".to_string(), json!(l.external_id));
    if let Some(u) = l.url {
        m.insert("url".to_string(), json!(u));
    }
    if let Some(t) = l.title {
        m.insert("title".to_string(), json!(t));
    }
    if let Some(s) = l.status {
        m.insert("status".to_string(), json!(s));
    }
    Value::Object(m)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportBaselineV1Request {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    record_id: String,
}

async fn export_baseline_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ExportBaselineV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let record_id = req.record_id.trim();
    if record_id.is_empty() {
        return Err(V1ApiError::validation("recordId is required"));
    }

    let mockers = load_baseline_mocker_records(&state, &bound, &service_name, record_id).await?;
    if mockers.is_empty() {
        return Err(V1ApiError::not_found(format!(
            "Baseline record not found: {record_id}"
        )));
    }
    let spec = build_redacted_arex_spec(&mockers);
    let title = spec
        .get("input")
        .and_then(|i| i.get("operationName"))
        .and_then(Value::as_str)
        .map(|op| format!("Captured {op}"))
        .unwrap_or_else(|| format!("Captured {record_id}"));

    Ok(Json(json!({
        "schemaVersion": SCHEMA_VERSION_V1,
        "appId": service_name.as_str(),
        "title": title,
        "kind": "AREX",
        "origin": "CAPTURED",
        "parentCaseId": record_id,
        "status": "DRAFT",
        "arexSpec": spec,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkCaseV1Request {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    from_record_id: String,
    new_case_id: Option<String>,
    suite_path: Option<String>,
    title: Option<String>,
    description: Option<String>,
}

async fn fork_case_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ForkCaseV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let from_id = req.from_record_id.trim();
    if from_id.is_empty() {
        return Err(V1ApiError::validation("fromRecordId is required"));
    }

    let mockers = load_baseline_mocker_records(&state, &bound, &service_name, from_id).await?;
    if mockers.is_empty() {
        return Err(V1ApiError::not_found(format!(
            "Baseline record not found: {from_id}"
        )));
    }

    let new_id = req
        .new_case_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| short_id("tc"));

    let spec = build_redacted_arex_spec(&mockers);
    let default_title = spec
        .get("input")
        .and_then(|i| i.get("operationName"))
        .and_then(Value::as_str)
        .map(|op| format!("Forked {op}"))
        .unwrap_or_else(|| format!("Forked {from_id}"));
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_title);

    let candidate = json!({
        "schemaVersion": SCHEMA_VERSION_V1,
        "id": new_id,
        "appId": service_name.as_str(),
        "suitePath": req.suite_path,
        "title": title,
        "description": req.description.unwrap_or_default(),
        "kind": "AREX",
        "origin": "AI_FORKED",
        "parentCaseId": from_id,
        "status": "ACTIVE",
        "arexSpec": spec,
    });

    let saved = validate_and_persist_v1_case(&state, &bound, candidate).await?;
    Ok(Json(saved))
}

async fn load_baseline_mocker_records(
    state: &ArexState,
    bound: &BoundWorkspace,
    service_name: &ServiceName,
    record_id: &str,
) -> Result<Vec<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let rolling = crate::otlp_bridge::load_rolling_mockers_for_trace_for_service(
        state,
        bound,
        record_id,
        Some(service_name.as_str()),
    )
    .await;
    if !rolling.is_empty() {
        return Ok(rolling);
    }
    let pinned = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: Some(service_name.as_str().to_string()),
                trace_id: Some(record_id.to_string()),
                limit: 1000,
                ..Default::default()
            },
        )
        .await
        .map_err(V1ApiError::internal)?;
    Ok(pinned.into_iter().map(|r| r.payload).collect())
}

fn is_sensitive_key_name(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "set-cookie"
            | "api-key"
            | "x-api-key"
            | "apikey"
            | "password"
            | "secret"
            | "token"
            | "access_token"
            | "refresh_token"
    )
}

fn mask_email_tokens(s: &str) -> String {
    EMAIL_RE
        .replace_all(s, |caps: &regex::Captures<'_>| {
            let full = &caps[0];
            if let Some((local, domain)) = full.split_once('@') {
                let first = local.chars().next().unwrap_or('*');
                format!("{first}***@{domain}")
            } else {
                "***".to_string()
            }
        })
        .into_owned()
}

fn redact_sensitive_json(key_hint: Option<&str>, val: &Value) -> Value {
    if let Some(k) = key_hint {
        if is_sensitive_key_name(k) {
            return json!("[REDACTED]");
        }
    }
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                || (trimmed.starts_with('[') && trimmed.ends_with(']'))
            {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    let masked = redact_sensitive_json(None, &parsed);
                    if let Ok(re_str) = serde_json::to_string(&masked) {
                        return Value::String(re_str);
                    }
                }
            }
            Value::String(mask_email_tokens(s))
        }
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), redact_sensitive_json(Some(k), v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| redact_sensitive_json(key_hint, v))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn build_redacted_arex_spec(mockers: &[Value]) -> Value {
    let mut entry_opt: Option<&Value> = None;
    let mut deps: Vec<&Value> = Vec::new();
    for m in mockers {
        let is_entry = m
            .get("categoryType")
            .and_then(|c| c.get("entryPoint"))
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                m.get("categoryType")
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str)
                    .and_then(lookup_mock_category)
                    .map(|c| c.entry_point)
                    .unwrap_or(false)
            });
        if is_entry && entry_opt.is_none() {
            entry_opt = Some(m);
        } else if !is_entry {
            deps.push(m);
        }
    }

    let input = entry_opt.map(|e| {
        let req = e.get("targetRequest").unwrap_or(&Value::Null);
        let attrs = req.get("attributes").and_then(Value::as_object);
        let method = attrs
            .and_then(|a| a.get("HttpMethod"))
            .and_then(Value::as_str)
            .unwrap_or("POST");
        let path = attrs
            .and_then(|a| a.get("RequestPath"))
            .and_then(Value::as_str)
            .or_else(|| e.get("operationName").and_then(Value::as_str))
            .unwrap_or("/");
        let headers = attrs
            .and_then(|a| a.get("Headers"))
            .map(|h| match h {
                Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!({})),
                other => other.clone(),
            })
            .map(|v| redact_sensitive_json(None, &v))
            .unwrap_or_else(|| json!({}));
        let body = req
            .get("body")
            .map(|b| match b.as_str() {
                Some(raw_s) => {
                    let decoded = crate::otlp_bridge::decode_servlet_request_body_for_replay(raw_s);
                    redact_sensitive_json(None, &Value::String(decoded))
                }
                None => redact_sensitive_json(None, b),
            })
            .unwrap_or(Value::Null);
        json!({
            "category": "Servlet",
            "operationName": e.get("operationName").and_then(Value::as_str).unwrap_or(path),
            "method": method,
            "path": path,
            "headers": headers,
            "body": body,
        })
    });

    let expected_output = entry_opt.map(|e| {
        let resp = e.get("targetResponse").unwrap_or(&Value::Null);
        let status = resp
            .get("attributes")
            .and_then(|a| a.get("Status"))
            .and_then(Value::as_i64)
            .unwrap_or(200);
        let body = resp
            .get("body")
            .map(|b| match b.as_str() {
                Some(raw_s) if raw_s.starts_with('{') && raw_s.contains("\"@class\"") => {
                    if let Ok(parsed) = serde_json::from_str::<Value>(raw_s) {
                        let clean = crate::compare::unwrap_jackson_typed_value(parsed);
                        redact_sensitive_json(None, &Value::String(clean.to_string()))
                    } else {
                        redact_sensitive_json(None, b)
                    }
                }
                _ => redact_sensitive_json(None, b),
            })
            .unwrap_or(Value::Null);
        json!({
            "status": status,
            "body": body,
        })
    });

    let stubs: Vec<Value> = deps
        .into_iter()
        .enumerate()
        .map(|(idx, d)| {
            let cat = d
                .get("categoryType")
                .and_then(|c| c.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("HttpClient");
            let op = d
                .get("operationName")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let empty_obj = json!({});
            let req = redact_sensitive_json(None, d.get("targetRequest").unwrap_or(&empty_obj));
            let raw_resp = d.get("targetResponse").unwrap_or(&empty_obj);
            let resp_type = raw_resp
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let raw_body_str = raw_resp
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or_default();

            let unwrapped_resp = if resp_type.contains("HttpResponseWrapper")
                || (raw_body_str.contains("\"statusLine\"") && raw_body_str.contains("\"content\""))
            {
                if let Ok(wrapper) = serde_json::from_str::<Value>(raw_body_str) {
                    let st = wrapper
                        .get("statusCode")
                        .or_else(|| wrapper.get("status"))
                        .and_then(Value::as_i64)
                        .unwrap_or(200);
                    let mut clean_headers = serde_json::Map::new();
                    if let Some(arr) = wrapper.get("headers").and_then(Value::as_array) {
                        for h_item in arr {
                            if let (Some(hk), Some(hv)) = (
                                h_item.get("f").and_then(Value::as_str),
                                h_item.get("s").and_then(Value::as_str),
                            ) {
                                clean_headers.insert(
                                    hk.to_string(),
                                    redact_sensitive_json(Some(hk), &Value::String(hv.to_string())),
                                );
                            }
                        }
                    }
                    let decoded_inner = wrapper
                        .get("content")
                        .and_then(Value::as_str)
                        .and_then(|b64| {
                            use base64::Engine as _;
                            base64::engine::general_purpose::STANDARD
                                .decode(b64.trim())
                                .ok()
                                .and_then(|b| String::from_utf8(b).ok())
                        })
                        .or_else(|| {
                            wrapper
                                .get("body")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    json!({
                        "status": st,
                        "headers": clean_headers,
                        "body": redact_sensitive_json(None, &Value::String(decoded_inner)),
                        "attributes": raw_resp.get("attributes").cloned().unwrap_or_else(|| json!({})),
                        "javaType": if resp_type.is_empty() { "io.softprobe.inst.httpclient.common.HttpResponseWrapper" } else { resp_type },
                    })
                } else {
                    redact_sensitive_json(None, raw_resp)
                }
            } else if resp_type.contains("ResponseEntityWrapper")
                || (raw_body_str.contains("\"httpStatus\"") && raw_body_str.contains("\"headers\""))
            {
                if let Ok(wrapper) = serde_json::from_str::<Value>(raw_body_str) {
                    let st = wrapper
                        .get("httpStatus")
                        .and_then(Value::as_i64)
                        .unwrap_or(200);
                    let mut clean_headers = serde_json::Map::new();
                    if let Some(hm) = wrapper.get("headers").and_then(Value::as_object) {
                        for (hk, hv) in hm {
                            let first = hv
                                .as_array()
                                .and_then(|a| a.first())
                                .unwrap_or(hv);
                            clean_headers.insert(hk.clone(), redact_sensitive_json(Some(hk), first));
                        }
                    }
                    let inner_body = wrapper
                        .get("body")
                        .map(|b| redact_sensitive_json(None, b))
                        .unwrap_or(json!(""));
                    json!({
                        "status": st,
                        "headers": clean_headers,
                        "body": inner_body,
                        "javaType": resp_type,
                    })
                } else {
                    redact_sensitive_json(None, raw_resp)
                }
            } else {
                redact_sensitive_json(None, raw_resp)
            };

            json!({
                "stubId": d.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("stub-{}", idx + 1)),
                "category": cat,
                "operationName": op,
                "request": req,
                "response": unwrapped_resp,
            })
        })
        .collect();

    json!({
        "input": input,
        "expectedOutput": expected_output,
        "dependencies": stubs,
    })
}

fn materialize_pinned_mockers_for_case(
    workspace_id: crate::domain::WorkspaceId,
    service_name: &ServiceName,
    case_id: &str,
    case_doc: &Value,
) -> Vec<PinnedMockerRecord> {
    let mut records = Vec::new();
    let Some(deps) = case_doc
        .get("arexSpec")
        .and_then(|s| s.get("dependencies"))
        .and_then(Value::as_array)
    else {
        return records;
    };

    for (idx, dep) in deps.iter().enumerate() {
        let stub = dependency_json_to_mock_stub(dep, idx);
        let cat = lookup_mock_category(&stub.category).unwrap_or(crate::mocker::CategoryType {
            name: stub.category.clone(),
            entry_point: false,
            skip_comparison: false,
        });
        let payload = json!({
            "id": stub.id,
            "appId": service_name.as_str(),
            "traceId": case_id,
            "categoryType": cat,
            "operationName": stub.operation_name,
            "creationTime": Utc::now().timestamp_millis() + idx as i64,
            "targetRequest": stub.target_request,
            "targetResponse": stub.target_response,
        });
        records.push(PinnedMockerRecord {
            workspace_id,
            id: stub.id,
            provider: "Pinned".to_string(),
            service_name: service_name.clone(),
            category: cat.name,
            trace_id: case_id.to_string(),
            operation_name: stub.operation_name,
            span_id: None,
            parent_span_id: None,
            creation_time: Utc::now().timestamp_millis() + idx as i64,
            tags: json!({}),
            payload,
            updated_at: Utc::now(),
        });
    }
    records
}

fn dependency_json_to_mock_stub(dep: &Value, idx: usize) -> MockStub {
    let stub_id = dep
        .get("stubId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("stub-{}", idx + 1));
    let category = dep
        .get("category")
        .and_then(Value::as_str)
        .unwrap_or("HttpClient")
        .to_string();
    let operation_name = dep
        .get("operationName")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();

    let req_node = dep.get("request").unwrap_or(&Value::Null);
    let req_body = req_node
        .get("body")
        .filter(|v| !v.is_null())
        .map(stringify_json_scalar_or_obj);
    let req_type = req_node
        .get("type")
        .or_else(|| req_node.get("javaType"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let req_attrs = req_node
        .get("attributes")
        .and_then(Value::as_object)
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    let resp_node = dep.get("response").unwrap_or(&Value::Null);
    let java_type = resp_node
        .get("javaType")
        .or_else(|| resp_node.get("type"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let plain_resp_body = resp_node
        .get("body")
        .map(stringify_json_scalar_or_obj)
        .unwrap_or_default();

    let is_http_wrapper = java_type
        .as_deref()
        .is_some_and(|t| t.contains("HttpResponseWrapper"));
    let encoded_resp_body = if is_http_wrapper {
        use base64::Engine as _;
        let status = resp_node
            .get("status")
            .and_then(Value::as_i64)
            .unwrap_or(200);
        let mut hdr_pairs = Vec::new();
        if let Some(hm) = resp_node.get("headers").and_then(Value::as_object) {
            for (k, v) in hm {
                hdr_pairs.push(json!({
                    "@class": "io.softprobe.inst.httpclient.common.HttpResponseWrapper$StringTuple",
                    "f": k,
                    "s": stringify_json_scalar_or_obj(v),
                }));
            }
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(plain_resp_body.as_bytes());
        json!({
            "@class": "io.softprobe.inst.httpclient.common.HttpResponseWrapper",
            "statusCode": status,
            "statusLine": status.to_string(),
            "reason": "OK",
            "locale": Value::Null,
            "typeName": Value::Null,
            "headers": hdr_pairs,
            "content": b64,
        })
        .to_string()
    } else if java_type
        .as_deref()
        .map(|t| t.contains("ResponseEntityWrapper"))
        .unwrap_or(false)
    {
        let status = resp_node
            .get("status")
            .and_then(Value::as_i64)
            .unwrap_or(200);
        let mut multi_headers = serde_json::Map::new();
        if let Some(hm) = resp_node.get("headers").and_then(Value::as_object) {
            for (k, v) in hm {
                if v.is_array() {
                    multi_headers.insert(k.clone(), v.clone());
                } else {
                    multi_headers.insert(k.clone(), json!([stringify_json_scalar_or_obj(v)]));
                }
            }
        }
        json!({
            "httpStatus": status,
            "headers": multi_headers,
            "body": plain_resp_body,
        })
        .to_string()
    } else {
        plain_resp_body
    };

    let mut resp_attrs: BTreeMap<String, Value> = resp_node
        .get("attributes")
        .and_then(Value::as_object)
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    if is_http_wrapper {
        resp_attrs
            .entry("sp-serializer".to_string())
            .or_insert_with(|| json!("jackson-with-type/2"));
    }
    if let Some(st) = resp_node.get("status").and_then(Value::as_i64) {
        resp_attrs
            .entry("Status".to_string())
            .or_insert_with(|| json!(st));
    }

    MockStub {
        payload_capture: None,
        id: stub_id,
        category,
        operation_name,
        sequence: idx as u32 + 1,
        target_request: TargetPayload {
            body: req_body,
            attributes: req_attrs,
            payload_type: req_type,
        },
        target_response: TargetPayload {
            body: Some(encoded_resp_body),
            attributes: resp_attrs,
            payload_type: java_type.or_else(|| Some("java.lang.String".to_string())),
        },
    }
}

fn stringify_json_scalar_or_obj(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecuteRunV1Request {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    target_env: String,
    #[serde(default)]
    case_ids: Vec<String>,
    suite_path: Option<String>,
    git_sha: Option<String>,
}

async fn execute_run_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ExecuteRunV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let target_env =
        validate_target_endpoint(&req.target_env, state.auth_config.allow_private_targets)
            .map_err(V1ApiError::validation)?;

    let mut target_cases: Vec<TestCaseDocumentRecord> = Vec::new();
    let non_empty_ids: Vec<&str> = req
        .case_ids
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();

    if !non_empty_ids.is_empty() {
        for cid in non_empty_ids {
            let doc = repo
                .get_test_case_document(bound.workspace_id, cid, Some(service_name.as_str()))
                .await
                .map_err(V1ApiError::internal)?
                .ok_or_else(|| V1ApiError::not_found(format!("TestCase not found: {cid}")))?;
            if doc.kind != "AREX" {
                return Err(V1ApiError::validation(format!(
                    "Only AREX test cases can be executed via /api/test-runs/execute: {}",
                    doc.id
                )));
            }
            target_cases.push(doc);
        }
    } else if let Some(sp) = req
        .suite_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let docs = repo
            .list_test_case_documents(
                bound.workspace_id,
                service_name.as_str(),
                Some(sp),
                Some("AREX"),
                None,
                &[],
            )
            .await
            .map_err(V1ApiError::internal)?;
        target_cases = docs
            .into_iter()
            .filter(|d| d.status != "DEPRECATED")
            .collect();
    } else {
        return Err(V1ApiError::validation(
            "Either caseIds or suitePath must be provided",
        ));
    }

    if target_cases.is_empty() {
        return Err(V1ApiError::validation(
            "No executable AREX test cases found",
        ));
    }

    let run_id = short_id("tr");
    let mut results = Vec::with_capacity(target_cases.len());
    let mut passed_count = 0_usize;
    let mut failed_count = 0_usize;

    for tc in &target_cases {
        let verdict = execute_single_v1_case(
            &state,
            &bound,
            &service_name,
            &run_id,
            &target_env,
            tc,
            req.git_sha.as_deref(),
        )
        .await?;
        if verdict
            .get("passed")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            passed_count += 1;
        } else {
            failed_count += 1;
        }
        results.push(verdict);
    }

    Ok(Json(json!({
        "runId": run_id,
        "appId": service_name.as_str(),
        "passed": failed_count == 0 && passed_count > 0,
        "total": results.len(),
        "passedCount": passed_count,
        "failedCount": failed_count,
        "results": results,
    })))
}

async fn execute_single_v1_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    service_name: &ServiceName,
    run_id: &str,
    target_env: &str,
    tc: &TestCaseDocumentRecord,
    git_sha: Option<&str>,
) -> Result<Value, V1ApiError> {
    let result_id = short_id("trr");
    let replay_id = Uuid::new_v4().simple().to_string()[..16].to_string();
    let fallback_trace_hex = Uuid::new_v4().simple().to_string();
    let recorded_tid = tc
        .parent_case_id
        .as_deref()
        .filter(|s| s.len() == 32 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .unwrap_or(&fallback_trace_hex);
    let since = (Utc::now() - chrono::Duration::milliseconds(100)).to_rfc3339();
    let timer = Instant::now();

    let arex_spec = tc
        .payload
        .get("arexSpec")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let deps_arr = arex_spec
        .get("dependencies")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let stubs: Vec<MockStub> = deps_arr
        .iter()
        .enumerate()
        .map(|(i, d)| dependency_json_to_mock_stub(d, i))
        .collect();

    let mut settings = arex_spec
        .get("injectionRules")
        .map(crate::mocker::MockSettings::from_spec)
        .transpose()
        .map_err(|e| V1ApiError::validation(e.to_string()))?
        .unwrap_or_default();
    let repo = state.require_arex_repo().map_err(V1ApiError::internal)?;
    settings
        .pin(repo, bound.workspace_id, service_name)
        .await
        .map_err(V1ApiError::internal)?;
    state
        .sessions
        .register_plan_session(
            RegisterReplaySessionInput {
                workspace_id: bound.workspace_id,
                replay_id: replay_id.clone(),
                trace_id: Some(recorded_tid),
                service_name: service_name.clone(),
                case_id: tc.id.clone(),
                stubs,
                policies: &[],
                ignore_dependencies: false,
            },
            &settings,
            "",
        )
        .map_err(V1ApiError::internal)?;
    state
        .sessions
        .disable_preload_for_replay(bound.workspace_id, &replay_id);

    let input = arex_spec.get("input").cloned().unwrap_or_else(|| json!({}));
    let method_str = input
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .trim()
        .to_ascii_uppercase();
    let raw_path = input.get("path").and_then(Value::as_str).unwrap_or("/");
    let url = if raw_path.starts_with("http://") || raw_path.starts_with("https://") {
        raw_path.to_string()
    } else {
        format!(
            "{}/{}",
            target_env.trim_end_matches('/'),
            raw_path.trim_start_matches('/')
        )
    };

    let http_method = Method::from_bytes(method_str.as_bytes()).unwrap_or(Method::GET);
    let mut req_builder = state.http_client.request(http_method.clone(), &url);
    let mut has_content_type = false;

    if let Some(hdrs) = input.get("headers").and_then(Value::as_object) {
        let mut headers: BTreeMap<_, _> = hdrs
            .iter()
            .map(|(k, v)| (k.clone(), stringify_json_scalar_or_obj(v)))
            .collect();
        crate::mocker::strip_replay_headers(&mut headers);
        for (k, v) in headers {
            let lower = k.trim().to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "" | "connection"
                    | "content-length"
                    | "expect"
                    | "host"
                    | "upgrade"
                    | "accept-encoding"
                    | "traceparent"
                    | "tracestate"
                    | "sp-replay-id"
                    | "sp-schedule-replay"
                    | "sp-record-id"
                    | "arex-record-id"
            ) {
                continue;
            }
            if lower == "content-type" {
                has_content_type = true;
            }
            req_builder = req_builder.header(k.trim(), v);
        }
    }

    let signature = repo
        .replay_key(bound.workspace_id)
        .await
        .map_err(V1ApiError::internal)?
        .sign(&replay_id, recorded_tid, service_name.as_str())
        .map_err(V1ApiError::internal)?;
    req_builder = req_builder
        .header(crate::replay_signature::HEADER, signature)
        .header("arex-record-id", recorded_tid)
        .header("sp-record-id", recorded_tid)
        .header("sp-replay-id", &replay_id)
        .header("sp-capture-all-status", "true")
        .header("sp-schedule-replay", "true")
        .header("traceparent", format!("00-{recorded_tid}-{replay_id}-01"))
        .header(
            "tracestate",
            format!("sp=mode:replay;tid:{recorded_tid};rid:{replay_id}"),
        );

    if let Some(body_val) = input.get("body") {
        if !body_val.is_null() && !matches!(method_str.as_str(), "GET" | "HEAD") {
            let body_str = stringify_json_scalar_or_obj(body_val);
            if !has_content_type
                && (!body_val.is_string()
                    || body_str.trim().starts_with('{')
                    || body_str.trim().starts_with('['))
            {
                req_builder = req_builder.header("Content-Type", "application/json");
            }
            req_builder = req_builder.body(body_str);
        }
    }

    let send_res = req_builder.send().await;
    let duration_ms = timer.elapsed().as_millis() as i64;
    let until = (Utc::now() + chrono::Duration::milliseconds(100)).to_rfc3339();
    let finished_session =
        state
            .sessions
            .snapshot_session(bound.workspace_id, &replay_id, Some(recorded_tid));

    let resp = match send_res {
        Ok(r) => r,
        Err(err) => {
            let verdict = json!({
                "resultId": result_id,
                "caseId": tc.id,
                "replayId": replay_id,
                "kind": "AREX",
                "status": "ERROR",
                "passed": false,
                "failureCategory": "ENV_OR_AGENT_ERROR",
                "durationMs": duration_ms,
                "actualEntry": {
                    "status": 0,
                    "headers": {},
                    "body": "",
                    "transportError": err.to_string(),
                },
                "assertionResults": [],
                "diffSummary": {"diffCount": 0, "diffs": []},
                "unmockedCalls": [],
                "logWindow": {"traceId": tc.id, "since": since, "until": until},
                "message": err.to_string(),
            });
            persist_run_verdict(
                state,
                bound,
                service_name,
                run_id,
                tc,
                git_sha,
                duration_ms,
                &verdict,
            )
            .await?;
            return Ok(verdict);
        }
    };

    let actual_status = resp.status().as_u16() as i64;
    let mut actual_headers = BTreeMap::new();
    for (hk, hv) in resp.headers() {
        if let Ok(s) = hv.to_str() {
            actual_headers.insert(hk.as_str().to_string(), s.to_string());
        }
    }
    let actual_body = resp.text().await.unwrap_or_default();

    let mut unmocked_calls: Vec<Value> = Vec::new();
    let mut outbound_calls: Vec<OutboundCallObservation> = Vec::new();

    if let Some(sess) = finished_session {
        let missed_set: BTreeSet<String> = sess.unrecorded_dependencies.iter().cloned().collect();
        for obs in &sess.observed_dependencies {
            let key = format!("{}:{}", obs.category_type.name, obs.operation_name);
            if missed_set.contains(&key) {
                unmocked_calls.push(json!({
                    "category": obs.category_type.name,
                    "operationName": obs.operation_name,
                    "matchStrategy": "STRICT",
                    "stubTemplate": {
                        "stubId": format!("stub-{}", &Uuid::new_v4().simple().to_string()[..8]),
                        "category": obs.category_type.name,
                        "operationName": obs.operation_name,
                        "matchStrategy": "STRICT",
                        "request": obs.target_request,
                        "response": {
                            "status": 200,
                            "body": ""
                        }
                    }
                }));
            } else {
                outbound_calls.push(OutboundCallObservation {
                    category: obs.category_type.name.clone(),
                    operation_name: obs.operation_name.clone(),
                    request_body: obs.target_request.body.clone().unwrap_or_default(),
                    attributes: obs.target_request.attributes.clone(),
                });
            }
        }
    }

    let expected_output = arex_spec.get("expectedOutput");
    let expected_body_opt = expected_output
        .and_then(|eo| eo.get("body"))
        .filter(|b| !b.is_null())
        .map(stringify_json_scalar_or_obj);
    let baseline_status = expected_output
        .and_then(|eo| eo.get("status"))
        .and_then(Value::as_i64);

    let (diff_count, diff_summary) = if let Some(ref exp_body) = expected_body_opt {
        let outcome = compare_bodies(Some(exp_body), Some(&actual_body), &[], None);
        let cnt = outcome.diffs.len();
        (
            cnt,
            json!({
                "diffCount": cnt,
                "diffs": outcome.diffs,
            }),
        )
    } else {
        (0, json!({"diffCount": 0, "diffs": []}))
    };

    let assertions_specs: Vec<CelAssertionSpec> = arex_spec
        .get("assertionRules")
        .and_then(|ar| ar.get("assertions"))
        .and_then(|a| serde_json::from_value(a.clone()).ok())
        .unwrap_or_default();

    let cel_outcomes = evaluate_case_assertions(
        &assertions_specs,
        &AssertionEvalContext {
            status: actual_status,
            headers: actual_headers.clone(),
            body_raw: actual_body.clone(),
            baseline_status,
            baseline_headers: BTreeMap::new(),
            baseline_body_raw: expected_body_opt.clone(),
            calls: outbound_calls,
        },
    );

    let assertions_passed = cel_outcomes.iter().all(|o| o.passed);
    let diffs_passed = diff_count == 0;
    let implicit_pass = (!assertions_specs.is_empty() || expected_output.is_some())
        || (actual_status < 500 && unmocked_calls.is_empty());
    let passed = assertions_passed && diffs_passed && implicit_pass && unmocked_calls.is_empty();

    let failure_category = if passed {
        "NONE"
    } else if !unmocked_calls.is_empty() {
        "MOCK_MISS_OR_DRIFT"
    } else if cel_outcomes.iter().any(|o| o.error.is_some())
        || (matches!(actual_status, 400 | 415 | 422)
            && !assertions_specs
                .iter()
                .any(|a| STATUS_WORD_RE.is_match(&a.expression)))
    {
        "TEST_AUTHORING_ERROR"
    } else {
        "REAL_APPLICATION_BUG"
    };

    let body_preview = if actual_body.len() > 2048 {
        let mut end = 2048;
        while !actual_body.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...(truncated)", &actual_body[..end])
    } else {
        actual_body.clone()
    };

    let verdict = json!({
        "resultId": result_id,
        "caseId": tc.id,
        "replayId": replay_id,
        "kind": "AREX",
        "status": if passed { "PASSED" } else { "FAILED" },
        "passed": passed,
        "failureCategory": failure_category,
        "durationMs": duration_ms,
        "actualEntry": {
            "status": actual_status,
            "headers": actual_headers,
            "body": body_preview,
        },
        "assertionResults": cel_outcomes,
        "diffSummary": diff_summary,
        "unmockedCalls": unmocked_calls,
        "logWindow": {
            "traceId": tc.id,
            "since": since,
            "until": until,
        },
    });

    persist_run_verdict(
        state,
        bound,
        service_name,
        run_id,
        tc,
        git_sha,
        duration_ms,
        &verdict,
    )
    .await?;
    Ok(verdict)
}

#[allow(clippy::too_many_arguments)]
async fn persist_run_verdict(
    state: &ArexState,
    bound: &BoundWorkspace,
    service_name: &ServiceName,
    run_id: &str,
    tc: &TestCaseDocumentRecord,
    git_sha: Option<&str>,
    duration_ms: i64,
    verdict: &Value,
) -> Result<(), V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let rec = TestRunResultRecord {
        workspace_id: bound.workspace_id,
        id: verdict["resultId"].as_str().unwrap_or("trr-0").to_string(),
        run_id: run_id.to_string(),
        service_name: service_name.clone(),
        case_id: tc.id.clone(),
        replay_id: verdict
            .get("replayId")
            .and_then(Value::as_str)
            .map(str::to_string),
        kind: "AREX".to_string(),
        status: verdict["status"].as_str().unwrap_or("FAILED").to_string(),
        passed: verdict["passed"].as_bool().unwrap_or(false),
        failure_category: verdict["failureCategory"]
            .as_str()
            .unwrap_or("REAL_APPLICATION_BUG")
            .to_string(),
        git_sha: git_sha.map(str::to_string),
        duration_ms,
        payload: verdict.clone(),
        executed_at: Utc::now(),
    };
    repo.insert_test_run_result(&rec)
        .await
        .map_err(V1ApiError::internal)?;
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportRunV1Request {
    #[serde(default)]
    app_id: String,
    format: Option<String>,
    runner: Option<String>,
    git_sha: Option<String>,
    suite_path: Option<String>,
    #[serde(default)]
    content: String,
}

#[derive(Debug)]
struct ImportedEntry {
    runner: String,
    name: String,
    status: String,
    passed: bool,
    failure_category: String,
    duration_ms: i64,
    suite: Option<String>,
    file_path: Option<String>,
    message: Option<String>,
    trace: Option<String>,
    tags: Vec<String>,
}

async fn import_run_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ImportRunV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let raw_content = req.content.trim();
    if raw_content.is_empty() {
        return Err(V1ApiError::validation("Report content is required"));
    }

    let fmt = match req
        .format
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(f) if f.eq_ignore_ascii_case("ctrf") => "ctrf",
        Some(f) if f.eq_ignore_ascii_case("junit") => "junit",
        Some(other) => {
            return Err(V1ApiError::validation(format!(
                "Unsupported format: {other}"
            )))
        }
        None if raw_content.starts_with('{') => "ctrf",
        None if raw_content.starts_with('<') => "junit",
        None => {
            return Err(V1ApiError::validation(
                "Cannot detect report format; specify ctrf or junit",
            ))
        }
    };

    let entries = if fmt == "ctrf" {
        parse_ctrf_entries(raw_content, req.runner.as_deref())?
    } else {
        parse_junit_entries(raw_content, req.runner.as_deref())?
    };

    let run_id = short_id("tr");
    let mut passed_count = 0_usize;
    let mut failed_count = 0_usize;
    let mut skipped_count = 0_usize;

    for entry in &entries {
        let canonical = match entry.suite.as_deref().filter(|s| !s.is_empty()) {
            Some(s) => format!("{s} > {}", entry.name),
            None => entry.name.clone(),
        };
        let case_id = format!(
            "tc-ext-{}",
            &stable_hash_hex(&[service_name.as_str(), &entry.runner, &canonical])[..16]
        );
        let req_links_json =
            extract_requirement_links_json(&entry.name, entry.suite.as_deref(), &entry.tags);
        let suite_path = match (
            req.suite_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            entry.suite.as_deref().filter(|s| !s.is_empty()),
        ) {
            (Some(p), Some(s)) => Some(format!("{p}/{}", s.replace('.', "/"))),
            (Some(p), None) => Some(p.to_string()),
            (None, Some(s)) => Some(s.replace('.', "/")),
            (None, None) => None,
        };

        let case_json = json!({
            "schemaVersion": SCHEMA_VERSION_V1,
            "id": case_id,
            "appId": service_name.as_str(),
            "suitePath": suite_path,
            "title": entry.name,
            "kind": "EXTERNAL_AUTOMATED",
            "origin": "IMPORTED",
            "status": "ACTIVE",
            "tags": entry.tags,
            "requirementLinks": req_links_json,
            "externalSpec": {
                "runner": entry.runner,
                "canonicalName": canonical,
                "fileRef": entry.file_path,
            }
        });
        validate_and_persist_v1_case(&state, &bound, case_json).await?;

        let result_id = short_id("trr");
        let verdict = json!({
            "resultId": result_id,
            "caseId": case_id,
            "kind": "EXTERNAL_AUTOMATED",
            "status": entry.status,
            "passed": entry.passed,
            "failureCategory": entry.failure_category,
            "durationMs": entry.duration_ms,
            "message": entry.message,
            "trace": entry.trace,
            "runner": entry.runner,
            "canonicalName": canonical,
            "suite": entry.suite,
            "filePath": entry.file_path,
        });

        repo.insert_test_run_result(&TestRunResultRecord {
            workspace_id: bound.workspace_id,
            id: result_id,
            run_id: run_id.clone(),
            service_name: service_name.clone(),
            case_id,
            replay_id: None,
            kind: "EXTERNAL_AUTOMATED".to_string(),
            status: entry.status.clone(),
            passed: entry.passed,
            failure_category: entry.failure_category.clone(),
            git_sha: req.git_sha.clone(),
            duration_ms: entry.duration_ms,
            payload: verdict,
            executed_at: Utc::now(),
        })
        .await
        .map_err(V1ApiError::internal)?;

        match entry.status.as_str() {
            "PASSED" => passed_count += 1,
            "SKIPPED" | "PENDING" => skipped_count += 1,
            _ => failed_count += 1,
        }
    }

    Ok(Json(json!({
        "runId": run_id,
        "importedCases": entries.len(),
        "passedCount": passed_count,
        "failedCount": failed_count,
        "skippedCount": skipped_count,
    })))
}

fn extract_requirement_links_json(name: &str, suite: Option<&str>, tags: &[String]) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut sources: Vec<&str> = vec![name];
    if let Some(s) = suite {
        sources.push(s);
    }
    for t in tags {
        sources.push(t.as_str());
    }
    for src in sources {
        for caps in BRACKET_TICKET_RE.captures_iter(src) {
            push_req_token(&caps[1], &mut seen, &mut out);
        }
        for caps in ANN_TICKET_RE.captures_iter(src) {
            push_req_token(&caps[1], &mut seen, &mut out);
        }
    }
    out
}

fn push_req_token(raw_id: &str, seen: &mut BTreeSet<String>, out: &mut Vec<Value>) {
    let id = raw_id.trim();
    if id.is_empty() {
        return;
    }
    let provider = if id.starts_with('#') || id.to_ascii_uppercase().starts_with("GH-") {
        "github"
    } else {
        "jira"
    };
    let key = format!("{provider}:{id}");
    if seen.insert(key) {
        out.push(json!({"provider": provider, "externalId": id}));
    }
}

fn parse_ctrf_entries(
    raw: &str,
    explicit_runner: Option<&str>,
) -> Result<Vec<ImportedEntry>, V1ApiError> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|e| V1ApiError::validation(format!("Invalid CTRF JSON: {e}")))?;
    if !root.is_object() {
        return Err(V1ApiError::validation("CTRF report must be a JSON object"));
    }
    let results = root.get("results").unwrap_or(&Value::Null);
    let tool_name = results
        .get("tool")
        .and_then(|t| t.get("name"))
        .and_then(Value::as_str);
    let runner = explicit_runner
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(tool_name)
        .unwrap_or("ctrf")
        .to_string();

    let mut out = Vec::new();
    if let Some(tests) = results.get("tests").and_then(Value::as_array) {
        for t in tests {
            let name = t
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if name.is_empty() {
                continue;
            }
            let raw_st = t
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("other")
                .to_ascii_lowercase();
            let (status, passed, fail_cat) = match raw_st.as_str() {
                "passed" => ("PASSED", true, "NONE"),
                "skipped" | "pending" => ("SKIPPED", false, "NONE"),
                "failed" => ("FAILED", false, "REAL_APPLICATION_BUG"),
                _ => ("ERROR", false, "ENV_OR_AGENT_ERROR"),
            };
            let suite = match t.get("suite") {
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(Value::Array(arr)) => {
                    let parts: Vec<String> = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    if parts.is_empty() {
                        None
                    } else {
                        Some(parts.join("/"))
                    }
                }
                _ => None,
            };
            let tags: Vec<String> = t
                .get("tags")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();

            out.push(ImportedEntry {
                runner: runner.clone(),
                name: name.to_string(),
                status: status.to_string(),
                passed,
                failure_category: fail_cat.to_string(),
                duration_ms: t.get("duration").and_then(Value::as_i64).unwrap_or(0),
                suite,
                file_path: t
                    .get("filePath")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                message: t.get("message").and_then(Value::as_str).map(str::to_string),
                trace: t.get("trace").and_then(Value::as_str).map(str::to_string),
                tags,
            });
        }
    }
    Ok(out)
}

fn attr_str(e: &BytesStart<'_>, key: &[u8]) -> Option<String> {
    for a in e.attributes().flatten() {
        if a.key.as_ref() == key {
            if let Ok(val) = a.unescape_value() {
                let s = val.trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
    }
    None
}

fn parse_junit_entries(
    raw: &str,
    explicit_runner: Option<&str>,
) -> Result<Vec<ImportedEntry>, V1ApiError> {
    let upper = raw.to_ascii_uppercase();
    if upper.contains("<!DOCTYPE") || upper.contains("<!ENTITY") {
        return Err(V1ApiError::validation(
            "DOCTYPE and external XML entities are forbidden in JUnit XML",
        ));
    }
    let runner = explicit_runner
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("junit")
        .to_string();

    let mut reader = Reader::from_str(raw);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut root_seen = false;
    let mut current_suite: Option<String> = None;
    let mut current_case: Option<ImportedEntry> = None;
    let mut active_child_tag: Option<String> = None;
    let mut entries = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                if !root_seen {
                    root_seen = true;
                    if tag != "testsuite" && tag != "testsuites" {
                        return Err(V1ApiError::validation(format!(
                            "Expected <testsuite> or <testsuites>, got <{tag}>"
                        )));
                    }
                }
                match tag.as_str() {
                    "testsuite" => {
                        current_suite = attr_str(e, b"name");
                    }
                    "testcase" => {
                        current_case = start_junit_case(&runner, current_suite.as_deref(), e);
                    }
                    "failure" | "error" | "skipped" => {
                        if let Some(ref mut c) = current_case {
                            apply_junit_status_tag(c, &tag, e);
                            active_child_tag = Some(tag);
                        }
                    }
                    "property" => {
                        if let Some(ref mut c) = current_case {
                            apply_junit_property(c, e);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                if !root_seen {
                    root_seen = true;
                    if tag != "testsuite" && tag != "testsuites" {
                        return Err(V1ApiError::validation(format!(
                            "Expected <testsuite> or <testsuites>, got <{tag}>"
                        )));
                    }
                }
                match tag.as_str() {
                    "testcase" => {
                        if let Some(c) = start_junit_case(&runner, current_suite.as_deref(), e) {
                            entries.push(c);
                        }
                    }
                    "failure" | "error" | "skipped" => {
                        if let Some(ref mut c) = current_case {
                            apply_junit_status_tag(c, &tag, e);
                        }
                    }
                    "property" => {
                        if let Some(ref mut c) = current_case {
                            apply_junit_property(c, e);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref t)) => {
                if active_child_tag.is_some() {
                    if let Some(ref mut c) = current_case {
                        if let Ok(txt) = t.unescape() {
                            let s = txt.trim();
                            if !s.is_empty() {
                                c.trace = Some(s.to_string());
                            }
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                if tag == "testcase" {
                    if let Some(c) = current_case.take() {
                        entries.push(c);
                    }
                } else if matches!(tag.as_str(), "failure" | "error" | "skipped") {
                    active_child_tag = None;
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(V1ApiError::validation(
                    "DOCTYPE declarations are forbidden in JUnit XML",
                ));
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(V1ApiError::validation(format!("Invalid JUnit XML: {err}"))),
            _ => {}
        }
        buf.clear();
    }

    if !root_seen {
        return Err(V1ApiError::validation("Empty JUnit XML document"));
    }
    Ok(entries)
}

fn start_junit_case(
    runner: &str,
    suite_name: Option<&str>,
    e: &BytesStart<'_>,
) -> Option<ImportedEntry> {
    let class_name = attr_str(e, b"classname");
    let name = attr_str(e, b"name").or_else(|| class_name.clone())?;
    let duration_ms = attr_str(e, b"time")
        .and_then(|s| s.replace(',', "").parse::<f64>().ok())
        .map(|sec| (sec * 1000.0).round().max(0.0) as i64)
        .unwrap_or(0);
    Some(ImportedEntry {
        runner: runner.to_string(),
        name,
        status: "PASSED".to_string(),
        passed: true,
        failure_category: "NONE".to_string(),
        duration_ms,
        suite: class_name.or_else(|| suite_name.map(str::to_string)),
        file_path: attr_str(e, b"file"),
        message: None,
        trace: None,
        tags: Vec::new(),
    })
}

fn apply_junit_status_tag(c: &mut ImportedEntry, tag: &str, e: &BytesStart<'_>) {
    match tag {
        "failure" => {
            c.status = "FAILED".to_string();
            c.passed = false;
            c.failure_category = "REAL_APPLICATION_BUG".to_string();
            c.message = attr_str(e, b"message");
        }
        "error" => {
            c.status = "ERROR".to_string();
            c.passed = false;
            c.failure_category = "ENV_OR_AGENT_ERROR".to_string();
            c.message = attr_str(e, b"message");
        }
        "skipped" => {
            c.status = "SKIPPED".to_string();
            c.passed = false;
            c.failure_category = "NONE".to_string();
            c.message = attr_str(e, b"message");
        }
        _ => {}
    }
}

fn apply_junit_property(c: &mut ImportedEntry, e: &BytesStart<'_>) {
    let Some(p_name) = attr_str(e, b"name") else {
        return;
    };
    let Some(p_val) = attr_str(e, b"value") else {
        return;
    };
    if p_name.eq_ignore_ascii_case("issue") || p_name.eq_ignore_ascii_case("requirement") {
        c.tags.push(format!("@issue(\"{p_val}\")"));
    } else if p_name.eq_ignore_ascii_case("tag") || p_name.eq_ignore_ascii_case("tags") {
        c.tags.push(p_val);
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ExportRunQuery {
    format: Option<String>,
}

async fn export_run_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
    Query(q): Query<ExportRunQuery>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let rid = run_id.trim();
    if rid.is_empty() {
        return Err(V1ApiError::validation("runId is required"));
    }
    let fmt = match q.format.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) if f.eq_ignore_ascii_case("ctrf") => "ctrf",
        Some(f) if f.eq_ignore_ascii_case("junit") => "junit",
        Some(other) => {
            return Err(V1ApiError::validation(format!(
                "Unsupported export format: {other}"
            )))
        }
        None => "junit",
    };

    let rows = repo
        .list_test_run_results_by_run(bound.workspace_id, rid)
        .await
        .map_err(V1ApiError::internal)?;
    if rows.is_empty() {
        return Err(V1ApiError::not_found(format!("Test run not found: {rid}")));
    }

    let content = if fmt == "ctrf" {
        serialize_ctrf(&state, &bound, &rows).await
    } else {
        serialize_junit(&state, &bound, rid, &rows).await
    };

    Ok(Json(json!({
        "runId": rid,
        "format": fmt,
        "content": content,
    })))
}

async fn serialize_ctrf(
    state: &ArexState,
    bound: &BoundWorkspace,
    rows: &[TestRunResultRecord],
) -> String {
    let mut passed = 0_usize;
    let mut failed = 0_usize;
    let mut skipped = 0_usize;
    let mut other = 0_usize;
    let mut tests = Vec::with_capacity(rows.len());
    let now_ms = Utc::now().timestamp_millis();

    for row in rows {
        let tc = match state.arex_repo() {
            Some(repo) => repo
                .get_test_case_document(
                    bound.workspace_id,
                    &row.case_id,
                    Some(row.service_name.as_str()),
                )
                .await
                .ok()
                .flatten(),
            None => None,
        };
        let st = match row.status.as_str() {
            "PASSED" => {
                passed += 1;
                "passed"
            }
            "SKIPPED" | "PENDING" => {
                skipped += 1;
                "skipped"
            }
            "FAILED" => {
                failed += 1;
                "failed"
            }
            _ => {
                other += 1;
                "other"
            }
        };
        let title = tc
            .as_ref()
            .map(|d| d.title.clone())
            .unwrap_or_else(|| row.case_id.clone());
        let mut entry = serde_json::Map::new();
        entry.insert("name".to_string(), json!(title));
        entry.insert("status".to_string(), json!(st));
        entry.insert("duration".to_string(), json!(row.duration_ms));
        if let Some(sp) = tc.as_ref().and_then(|d| d.suite_path.as_ref()) {
            entry.insert("suite".to_string(), json!(sp));
        }
        tests.push(Value::Object(entry));
    }

    serde_json::to_string_pretty(&json!({
        "reportFormat": "CTRF",
        "specVersion": "0.0.0",
        "results": {
            "tool": {"name": "arex"},
            "summary": {
                "tests": rows.len(),
                "passed": passed,
                "failed": failed,
                "skipped": skipped,
                "pending": 0,
                "other": other,
                "start": now_ms,
                "stop": now_ms,
            },
            "tests": tests,
        }
    }))
    .unwrap_or_else(|_| "{}".to_string())
}

async fn serialize_junit(
    state: &ArexState,
    bound: &BoundWorkspace,
    run_id: &str,
    rows: &[TestRunResultRecord],
) -> String {
    let mut failures = 0_usize;
    let mut errors = 0_usize;
    let mut skipped = 0_usize;
    let mut total_ms = 0_i64;
    for r in rows {
        total_ms += r.duration_ms;
        match r.status.as_str() {
            "FAILED" => failures += 1,
            "ERROR" => errors += 1,
            "SKIPPED" => skipped += 1,
            _ => {}
        }
    }
    let total_sec = format!("{:.3}", total_ms as f64 / 1000.0);
    let mut xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites name=\"{}\" tests=\"{}\" failures=\"{failures}\" errors=\"{errors}\" skipped=\"{skipped}\" time=\"{total_sec}\">\n  <testsuite name=\"{}\" tests=\"{}\" failures=\"{failures}\" errors=\"{errors}\" skipped=\"{skipped}\" time=\"{total_sec}\">\n",
        escape_xml(run_id),
        rows.len(),
        escape_xml(run_id),
        rows.len()
    );

    for row in rows {
        let tc = match state.arex_repo() {
            Some(repo) => repo
                .get_test_case_document(
                    bound.workspace_id,
                    &row.case_id,
                    Some(row.service_name.as_str()),
                )
                .await
                .ok()
                .flatten(),
            None => None,
        };
        let class_name = tc
            .as_ref()
            .and_then(|d| d.suite_path.clone())
            .unwrap_or_else(|| row.service_name.as_str().to_string());
        let name = tc
            .as_ref()
            .map(|d| d.title.clone())
            .unwrap_or_else(|| row.case_id.clone());
        let sec = format!("{:.3}", row.duration_ms as f64 / 1000.0);
        let req_links = tc
            .as_ref()
            .and_then(|d| d.payload.get("requirementLinks"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        xml.push_str(&format!(
            "    <testcase classname=\"{}\" name=\"{}\" time=\"{sec}\"",
            escape_xml(&class_name),
            escape_xml(&name)
        ));

        if row.status == "PASSED" && req_links.is_empty() {
            xml.push_str("/>\n");
            continue;
        }
        xml.push_str(">\n");
        if !req_links.is_empty() {
            xml.push_str("      <properties>\n");
            for l in &req_links {
                if let Some(ext) = l.get("externalId").and_then(Value::as_str) {
                    xml.push_str(&format!(
                        "        <property name=\"requirement\" value=\"{}\"/>\n",
                        escape_xml(ext)
                    ));
                }
            }
            xml.push_str("      </properties>\n");
        }
        if row.status == "FAILED" {
            xml.push_str("      <failure message=\"Assertion failed\"/>\n");
        } else if row.status == "ERROR" {
            xml.push_str("      <error message=\"Execution error\"/>\n");
        } else if row.status == "SKIPPED" {
            xml.push_str("      <skipped/>\n");
        }
        xml.push_str("    </testcase>\n");
    }

    xml.push_str("  </testsuite>\n</testsuites>\n");
    xml
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureTrackerV1Request {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    provider: String,
    base_url: Option<String>,
    username: Option<String>,
    token: Option<String>,
    default_repository_or_project: Option<String>,
}

async fn configure_tracker_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ConfigureTrackerV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let provider = req.provider.trim().to_ascii_lowercase();
    if !VALID_BUG_PROVIDERS.contains(&provider.as_str()) {
        return Err(V1ApiError::validation(format!(
            "Unsupported issue tracker provider: {}",
            req.provider
        )));
    }
    if let Some(raw_base) = req
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        crate::domain::validate_target_endpoint(raw_base, state.auth_config.allow_private_targets)
            .map_err(V1ApiError::validation)?;
    }
    let cfg_id = format!("tracker:{}:{provider}", service_name.as_str());
    let stored_payload = json!({
        "baseUrl": req.base_url,
        "username": req.username,
        "token": req.token,
        "defaultRepositoryOrProject": req.default_repository_or_project,
    });
    repo.upsert_control_config(
        bound.workspace_id,
        &cfg_id,
        "issue_tracker",
        Some(service_name.as_str()),
        Some(&provider),
        &stored_payload,
    )
    .await
    .map_err(V1ApiError::internal)?;

    Ok(Json(json!({
        "appId": service_name.as_str(),
        "provider": provider,
        "baseUrl": req.base_url,
        "username": req.username,
        "defaultRepositoryOrProject": req.default_repository_or_project,
        "configured": true,
    })))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CoverageQuery {
    #[serde(default)]
    app_id: String,
    provider: Option<String>,
    scope: Option<String>,
    requirements: Option<String>,
}

async fn get_coverage_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CoverageQuery>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&q.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let provider = q
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_ascii_lowercase();
    if !VALID_COVERAGE_PROVIDERS.contains(&provider.as_str()) {
        return Err(V1ApiError::validation(format!(
            "Unsupported provider: {provider}"
        )));
    }

    let cases = repo
        .list_test_case_documents(
            bound.workspace_id,
            service_name.as_str(),
            None,
            None,
            None,
            &[],
        )
        .await
        .map_err(V1ApiError::internal)?;
    let active_cases: BTreeMap<String, TestCaseDocumentRecord> = cases
        .into_iter()
        .filter(|c| c.status != "DEPRECATED")
        .map(|c| (c.id.clone(), c))
        .collect();

    let req_links = repo
        .list_test_case_links(
            bound.workspace_id,
            service_name.as_str(),
            Some("VERIFIES_REQ"),
            None,
        )
        .await
        .map_err(V1ApiError::internal)?;
    let bug_links = repo
        .list_test_case_links(
            bound.workspace_id,
            service_name.as_str(),
            Some("LINKED_BUG"),
            None,
        )
        .await
        .map_err(V1ApiError::internal)?;

    let mut open_bugs_by_case: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for b in bug_links {
        let st = b.status.as_deref().unwrap_or("OPEN").to_ascii_uppercase();
        if !CLOSED_BUG_STATUSES.contains(&st.as_str()) {
            open_bugs_by_case
                .entry(b.case_id.clone())
                .or_default()
                .push(link_to_json(b));
        }
    }

    let mut req_meta: BTreeMap<String, (String, String, String, Option<String>)> = BTreeMap::new();
    let mut cases_by_req: BTreeMap<String, Vec<String>> = BTreeMap::new();

    if let Some(ref raw_reqs) = q.requirements {
        for tok in raw_reqs.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let p = if provider == "local" {
                if tok.starts_with('#') {
                    "github"
                } else if tok.contains('-') {
                    "jira"
                } else {
                    "local"
                }
            } else {
                provider.as_str()
            };
            let key = format!("{p}:{tok}");
            req_meta
                .entry(key)
                .or_insert_with(|| (p.to_string(), tok.to_string(), tok.to_string(), None));
        }
    }

    for link in req_links {
        if !active_cases.contains_key(&link.case_id) {
            continue;
        }
        if provider != "local" && !link.provider.eq_ignore_ascii_case(&provider) {
            continue;
        }
        if let Some(sc) = q.scope.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if provider == "local" && !link.external_id.starts_with(sc) {
                continue;
            }
        }
        let key = format!(
            "{}:{}",
            link.provider.to_ascii_lowercase(),
            link.external_id.trim()
        );
        req_meta.entry(key.clone()).or_insert_with(|| {
            (
                link.provider.clone(),
                link.external_id.clone(),
                link.title
                    .clone()
                    .unwrap_or_else(|| link.external_id.clone()),
                link.url.clone(),
            )
        });
        let list = cases_by_req.entry(key).or_default();
        if !list.contains(&link.case_id) {
            list.push(link.case_id);
        }
    }

    let latest_runs = repo
        .list_latest_test_run_results_by_service(bound.workspace_id, service_name.as_str())
        .await
        .map_err(V1ApiError::internal)?;
    let latest_by_case: BTreeMap<String, TestRunResultRecord> = latest_runs
        .into_iter()
        .map(|r| (r.case_id.clone(), r))
        .collect();

    let mut verified = 0_usize;
    let mut failing = 0_usize;
    let mut untested = 0_usize;
    let mut requirements = Vec::with_capacity(req_meta.len());

    for (key, (prov, ext_id, title, url)) in req_meta {
        let linked = cases_by_req.get(&key).cloned().unwrap_or_default();
        let mut any_failed = false;
        let mut any_passed = false;
        let mut case_dtos = Vec::new();
        let mut bugs = Vec::new();

        for cid in linked {
            let Some(tc) = active_cases.get(&cid) else {
                continue;
            };
            let latest_st = latest_by_case
                .get(&cid)
                .map(|r| r.status.as_str())
                .unwrap_or("UNTESTED");
            if matches!(latest_st, "FAILED" | "ERROR") {
                any_failed = true;
            } else if latest_st == "PASSED" {
                any_passed = true;
            }
            case_dtos.push(json!({
                "caseId": cid,
                "kind": tc.kind,
                "latestStatus": latest_st,
            }));
            if let Some(cb) = open_bugs_by_case.get(&cid) {
                bugs.extend(cb.iter().cloned());
            }
        }

        let cov_status = if any_failed {
            failing += 1;
            "FAILING"
        } else if any_passed {
            verified += 1;
            "VERIFIED"
        } else {
            untested += 1;
            "UNTESTED"
        };

        requirements.push(json!({
            "provider": prov,
            "externalId": ext_id,
            "title": title,
            "url": url,
            "coverageStatus": cov_status,
            "cases": case_dtos,
            "openBugs": bugs,
        }));
    }

    Ok(Json(json!({
        "appId": service_name.as_str(),
        "summary": {
            "totalRequirements": requirements.len(),
            "verified": verified,
            "failing": failing,
            "untested": untested,
        },
        "requirements": requirements,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateBugV1Request {
    #[serde(default)]
    app_id: String,
    result_id: Option<String>,
    #[serde(default)]
    case_id: String,
    #[serde(default)]
    provider: String,
    repository_or_project: Option<String>,
    title: Option<String>,
    notes: Option<String>,
    external_url: Option<String>,
}

async fn create_bug_v1_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<CreateBugV1Request>,
) -> Result<Json<Value>, V1ApiError> {
    let repo = state
        .require_arex_repo()
        .map_err(V1ApiError::service_unavailable)?;
    let service_name =
        ServiceName::parse(&req.app_id).map_err(|_| V1ApiError::validation("appId is required"))?;
    let case_id = req.case_id.trim();
    if case_id.is_empty() {
        return Err(V1ApiError::validation("caseId is required"));
    }
    let provider = req.provider.trim().to_ascii_lowercase();
    if !VALID_BUG_PROVIDERS.contains(&provider.as_str()) {
        return Err(V1ApiError::validation(format!(
            "Unsupported bug tracker provider: {provider}"
        )));
    }

    let tc = repo
        .get_test_case_document(bound.workspace_id, case_id, Some(service_name.as_str()))
        .await
        .map_err(V1ApiError::internal)?
        .ok_or_else(|| V1ApiError::not_found(format!("TestCase not found: {case_id}")))?;

    let result_rec = if let Some(rid) = req
        .result_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(
            repo.get_test_run_result(bound.workspace_id, rid)
                .await
                .map_err(V1ApiError::internal)?
                .ok_or_else(|| {
                    V1ApiError::not_found(format!("Test run result not found: {rid}"))
                })?,
        )
    } else {
        None
    };

    let bug_title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("[Arex Failure] {}", tc.title));

    let (ext_id, bug_url) = if let Some(ext_url) = req
        .external_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let extracted = ext_url
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("ext-bug")
            .to_string();
        (extracted, ext_url.to_string())
    } else {
        let cfg_id = format!("tracker:{}:{provider}", service_name.as_str());
        let creds = repo
            .get_control_config(bound.workspace_id, &cfg_id)
            .await
            .map_err(V1ApiError::internal)?
            .ok_or_else(|| {
                V1ApiError::config_missing(format!(
                    "Issue tracker credentials not configured for provider '{provider}'"
                ))
            })?;
        let repo_proj = req
            .repository_or_project
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                creds
                    .payload
                    .get("defaultRepositoryOrProject")
                    .and_then(Value::as_str)
            })
            .ok_or_else(|| V1ApiError::validation("repositoryOrProject is required"))?;
        let md = build_defect_markdown(&tc, result_rec.as_ref(), req.notes.as_deref());
        dispatch_bug_to_provider(
            &state,
            &provider,
            &creds.payload,
            repo_proj,
            &bug_title,
            &md,
        )
        .await?
    };

    let link_id = format!(
        "lnk-{}",
        &stable_hash_hex(&[case_id, "LINKED_BUG", &provider, &ext_id])[..24]
    );
    repo.upsert_test_case_link(&TestCaseLinkRecord {
        workspace_id: bound.workspace_id,
        id: link_id,
        service_name: service_name.clone(),
        case_id: case_id.to_string(),
        relation: "LINKED_BUG".to_string(),
        provider: provider.clone(),
        external_id: ext_id.clone(),
        url: Some(bug_url.clone()),
        title: Some(bug_title),
        status: Some("OPEN".to_string()),
        created_from_run_id: result_rec.map(|r| r.run_id),
        updated_at: Utc::now(),
    })
    .await
    .map_err(V1ApiError::internal)?;

    Ok(Json(json!({
        "caseId": case_id,
        "provider": provider,
        "externalId": ext_id,
        "url": bug_url,
        "status": "OPEN",
    })))
}

fn build_defect_markdown(
    tc: &TestCaseDocumentRecord,
    res: Option<&TestRunResultRecord>,
    notes: Option<&str>,
) -> String {
    let mut md = format!(
        "## Failing Test Case\n- **Case ID**: `{}`\n- **Kind**: `{}`\n- **Title**: {}\n",
        tc.id, tc.kind, tc.title
    );
    if let Some(r) = res {
        md.push_str(&format!(
            "\n## Execution Evidence\n- **Run ID**: `{}`\n- **Result ID**: `{}`\n- **Failure Category**: `{}`\n",
            r.run_id, r.id, r.failure_category
        ));
    }
    if let Some(n) = notes.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str(&format!("\n## Notes\n{n}\n"));
    }
    md
}

async fn dispatch_bug_to_provider(
    state: &ArexState,
    provider: &str,
    creds: &Value,
    repo_or_project: &str,
    title: &str,
    markdown_body: &str,
) -> Result<(String, String), V1ApiError> {
    let token = creds
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match provider {
        "github" => {
            let base = creds
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://api.github.com")
                .trim_end_matches('/');
            crate::domain::validate_target_endpoint(base, state.auth_config.allow_private_targets)
                .map_err(V1ApiError::validation)?;
            let url = format!("{base}/repos/{repo_or_project}/issues");
            let mut rb = state
                .http_client
                .post(&url)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "softprobe-server")
                .json(&json!({"title": title, "body": markdown_body}));
            if !token.is_empty() {
                rb = rb.bearer_auth(token);
            }
            let resp = rb.send().await.map_err(V1ApiError::internal)?;
            if !resp.status().is_success() {
                return Err(V1ApiError::internal(format!(
                    "GitHub issue creation failed with HTTP {}",
                    resp.status()
                )));
            }
            let body: Value = resp.json().await.map_err(V1ApiError::internal)?;
            let number = body
                .get("number")
                .and_then(Value::as_i64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "1".to_string());
            let html_url = body
                .get("html_url")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("https://github.com/{repo_or_project}/issues/{number}"));
            Ok((number, html_url))
        }
        "jira" => {
            let base = creds
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| V1ApiError::config_missing("Jira baseUrl is required"))?
                .trim_end_matches('/');
            crate::domain::validate_target_endpoint(base, state.auth_config.allow_private_targets)
                .map_err(V1ApiError::validation)?;
            let url = format!("{base}/rest/api/2/issue");
            let mut rb = state.http_client.post(&url).json(&json!({
                "fields": {
                    "project": {"key": repo_or_project},
                    "summary": title,
                    "description": markdown_body,
                    "issuetype": {"name": "Bug"}
                }
            }));
            if let Some(user) = creds
                .get("username")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                rb = rb.basic_auth(user, Some(token));
            } else if !token.is_empty() {
                rb = rb.bearer_auth(token);
            }
            let resp = rb.send().await.map_err(V1ApiError::internal)?;
            let body: Value = resp.json().await.map_err(V1ApiError::internal)?;
            let key = body
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("BUG-1")
                .to_string();
            Ok((key.clone(), format!("{base}/browse/{key}")))
        }
        "gitlab" => {
            let base = creds
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://gitlab.com")
                .trim_end_matches('/');
            crate::domain::validate_target_endpoint(base, state.auth_config.allow_private_targets)
                .map_err(V1ApiError::validation)?;
            let encoded_proj = repo_or_project.replace('/', "%2F");
            let url = format!("{base}/api/v4/projects/{encoded_proj}/issues");
            let mut rb = state
                .http_client
                .post(&url)
                .json(&json!({"title": title, "description": markdown_body}));
            if !token.is_empty() {
                rb = rb.header("PRIVATE-TOKEN", token);
            }
            let resp = rb.send().await.map_err(V1ApiError::internal)?;
            let body: Value = resp.json().await.map_err(V1ApiError::internal)?;
            let iid = body
                .get("iid")
                .and_then(Value::as_i64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "1".to_string());
            let web_url = body
                .get("web_url")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{base}/{repo_or_project}/-/issues/{iid}"));
            Ok((iid, web_url))
        }
        "linear" => {
            let base = creds
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://api.linear.app/graphql");
            crate::domain::validate_target_endpoint(base, state.auth_config.allow_private_targets)
                .map_err(V1ApiError::validation)?;
            let resp = state
                .http_client
                .post(base)
                .header("Authorization", token)
                .json(&json!({
                    "query": "mutation CreateIssue($teamId: String!, $title: String!, $description: String!) { issueCreate(input: { teamId: $teamId, title: $title, description: $description }) { issue { identifier url } } }",
                    "variables": {"teamId": repo_or_project, "title": title, "description": markdown_body}
                }))
                .send()
                .await
                .map_err(V1ApiError::internal)?;
            let body: Value = resp.json().await.map_err(V1ApiError::internal)?;
            let issue = &body["data"]["issueCreate"]["issue"];
            let ident = issue
                .get("identifier")
                .and_then(Value::as_str)
                .unwrap_or("LIN-1")
                .to_string();
            let web_url = issue
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("https://linear.app")
                .to_string();
            Ok((ident, web_url))
        }
        other => Err(V1ApiError::validation(format!(
            "Unsupported provider: {other}"
        ))),
    }
}
