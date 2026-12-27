//! Extended storage, restored-code, branch-coverage, case-description, record-browse/export,
//! recorder telemetry/gated-SQL, scene-pool, session-fullstack, and replay-diagnostics routes.

mod source;

use crate::auth::{AgentOrWorkspaceAuth, BoundWorkspace, ReplayCaller};
use crate::domain::ServiceName;
use crate::envelope::{
    envelope_err, envelope_ok, RESPONSE_CODE_EXCEPTION, RESPONSE_CODE_NOT_FOUND,
    RESPONSE_CODE_PARAM_INVALID,
};
use crate::mocker::lookup_mock_category;
use crate::repo_control::{PinnedMockerQuery, PinnedMockerRecord};
use crate::routes::ArexState;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use uuid::Uuid;

pub fn storage_ext_routes() -> Router<ArexState> {
    Router::new()
        .route("/api/storage/code/manifest", post(code_manifest_handler))
        .route("/api/storage/code/blobs", post(code_blobs_handler))
        .route("/api/storage/code/texts", post(code_texts_handler))
        .route("/api/storage/code/seal", post(code_seal_handler))
        .route("/api/storage/code/seen", post(code_seen_handler))
        .route("/api/storage/code/versions", get(code_versions_handler))
        .route("/api/storage/code/version", get(code_version_handler))
        .route("/api/storage/code/changes", get(code_changes_handler))
        .route("/api/storage/code/change", get(code_change_handler))
        .route("/api/storage/code/file", get(code_file_handler))
        .route("/api/storage/code/export", get(code_export_handler))
        .route(
            "/api/storage/code/settings",
            get(code_settings_get_handler).post(code_settings_save_handler),
        )
        .route("/api/storage/code/app", delete(code_delete_app_handler))
        .route(
            "/api/storage/code/coverage",
            get(code_coverage_get_handler).post(code_coverage_post_handler),
        )
        .route(
            "/api/storage/code/current-versions",
            get(code_current_versions_handler),
        )
        .route(
            "/api/storage/caseDescription/claim",
            post(case_desc_claim_handler),
        )
        .route(
            "/api/storage/caseDescription/settings",
            get(case_desc_settings_get_handler).post(case_desc_settings_save_handler),
        )
        .route(
            "/api/storage/caseDescription/{app_id}/{trace_id}",
            get(case_desc_get_handler).put(case_desc_submit_handler),
        )
        .route(
            "/api/storage/caseDescription/{app_id}/{trace_id}/regenerate",
            post(case_desc_regenerate_handler),
        )
        .route(
            "/api/storage/record/overview",
            post(record_overview_handler),
        )
        .route("/api/storage/record/calls", post(record_calls_handler))
        .route(
            "/api/storage/record/body",
            get(record_body_fragment_handler),
        )
        .route(
            "/api/storage/record/body/download",
            get(record_body_download_handler),
        )
        .route(
            "/api/storage/record/export",
            post(record_export_start_handler),
        )
        .route(
            "/api/storage/record/export/{task_id}",
            get(record_export_status_handler),
        )
        .route(
            "/api/storage/record/export/{task_id}/download",
            get(record_export_download_handler),
        )
        .route("/api/recorder/logs", get(recorder_logs_handler))
        .route(
            "/api/recorder/logs/schema",
            get(recorder_logs_schema_handler),
        )
        .route("/api/recorder/metrics", get(recorder_metrics_handler))
        .route(
            "/api/recorder/metrics/schema",
            get(recorder_metrics_schema_handler),
        )
        .route("/api/recorder/query", post(recorder_gated_sql_handler))
        .route("/api/replay-db-stats", get(replay_db_stats_handler))
        .route(
            "/api/scene/clearRecordingPool/{app_id}",
            get(scene_clear_recording_handler),
        )
        .route(
            "/api/scene/clearReplayPool/{app_id}",
            get(scene_clear_replay_handler),
        )
        .route("/api/scene/findByAppId", post(scene_find_by_app_handler))
        .route("/api/storage/dedup/clear", post(dedup_clear_handler))
        .route("/api/storage/dedup/status", get(dedup_status_handler))
        .route(
            "/api/storage/edit/add/{src_provider_name}",
            post(storage_edit_add_provider_handler),
        )
        .route(
            "/api/storage/edit/add/{src_provider_name}/",
            post(storage_edit_add_provider_handler),
        )
        .route(
            "/api/storage/edit/update",
            post(storage_edit_update_handler),
        )
        .route(
            "/api/storage/edit/update/",
            post(storage_edit_update_handler),
        )
        .route(
            "/api/storage/edit/removeBy/status",
            get(storage_remove_by_status_handler),
        )
        .route(
            "/api/storage/edit/removeBy/status/",
            get(storage_remove_by_status_handler),
        )
        .route(
            "/api/storage/record/batchQueryMockers",
            post(batch_query_mockers_handler),
        )
        .route(
            "/api/storage/record/batchQueryMockersTest",
            post(batch_query_mockers_handler),
        )
        .route(
            "/api/storage/record/batchSaveReplayResult",
            post(batch_save_replay_result_handler),
        )
        .route(
            "/api/storage/record/dropDetails",
            post(drop_details_handler),
        )
        .route(
            "/api/storage/record/queryBodyByFingerprint",
            post(query_body_by_fp_handler),
        )
        .route(
            "/api/storage/record/segment-completeness",
            get(segment_completeness_handler),
        )
        .route(
            "/api/storage/record/segment-completeness/incomplete",
            get(segment_incomplete_handler),
        )
        .route(
            "/api/storage/replay/diagnostics",
            post(replay_diagnostics_save_handler),
        )
        .route(
            "/api/storage/replay/diagnostics/{replay_id}",
            get(replay_diagnostics_get_handler),
        )
        .route(
            "/api/storage/session/{session_id}",
            get(session_fullstack_handler),
        )
        .route(
            "/api/storage/visualization/query",
            post(visualization_query_handler),
        )
        .route(
            "/api/storage/visualization/view",
            post(visualization_view_handler),
        )
        .route(
            "/api/traces/attr-rule-hourly-buckets",
            post(trace_attr_buckets_handler),
        )
        .route(
            "/api/traces/attr-rule-statistics",
            post(trace_attr_stats_handler),
        )
        .route("/vi/storage/diagnostics", get(vi_storage_diag_handler))
        .route(
            "/vi/storage/monitor/test-event",
            post(vi_storage_test_event_handler),
        )
        .route(
            "/api/storage/caseDescription/settings/{app_id}",
            put(case_desc_settings_put_alias_handler),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CodeQuery {
    app_id: Option<String>,
    seen_on: Option<String>,
    upload_id: Option<String>,
    part_index: Option<i32>,
    part_total: Option<i32>,
    sha256: Option<String>,
    code_version: Option<String>,
    version: Option<String>,
    from: Option<String>,
    to: Option<String>,
    id: Option<String>,
    path: Option<String>,
    max_bytes: Option<i64>,
    plan_id: Option<String>,
    finished: Option<bool>,
}

async fn code_manifest_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Query(q): Query<CodeQuery>,
    body: Bytes,
) -> Response {
    source::handle(state, auth, q, source::Upload::Manifest, &body).await
}

async fn code_blobs_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Query(q): Query<CodeQuery>,
    body: Bytes,
) -> Response {
    source::handle(state, auth, q, source::Upload::Classes, &body).await
}

async fn code_texts_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Query(q): Query<CodeQuery>,
    body: Bytes,
) -> Response {
    source::handle(state, auth, q, source::Upload::Texts, &body).await
}

async fn code_seal_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Query(q): Query<CodeQuery>,
) -> Response {
    source::handle(state, auth, q, source::Upload::Seal, &[]).await
}

async fn code_seen_handler(
    State(state): State<ArexState>,
    bound: ReplayCaller,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let ver = q.code_version.as_deref().unwrap_or_default().trim();
    let known = repo
        .get_control_config(bound.workspace_id, &format!("code_ver:{app}:{ver}"))
        .await
        .ok()
        .flatten()
        .is_some();
    envelope_ok(json!({"seen": true, "known": known}))
}

async fn code_versions_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let rows = repo
        .list_control_configs(bound.workspace_id, "code_version", Some(app))
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn code_version_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let ver = q
        .version
        .as_deref()
        .or(q.code_version.as_deref())
        .unwrap_or_default()
        .trim();
    let cfg_id = format!("code_ver:{app}:{ver}");
    match repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    {
        Some(rec) => envelope_ok(json!({
            "exists": true,
            "state": rec.payload.get("state").cloned().unwrap_or_else(|| json!("READY")),
            "complete": rec.payload.get("complete").cloned().unwrap_or(Value::Bool(true)),
            "missing": rec.payload["missing"],
            "manifestRev": rec.version,
            "engine": "softprobe-rust-1",
            "exclusions": "",
        })),
        None => envelope_ok(json!({"exists": false})),
    }
}

async fn code_changes_handler(_bound: BoundWorkspace, Query(q): Query<CodeQuery>) -> Response {
    envelope_ok(json!({
        "appId": q.app_id,
        "from": q.from,
        "to": q.to,
        "files": [],
    }))
}

async fn code_change_handler(_bound: BoundWorkspace, Query(q): Query<CodeQuery>) -> Response {
    envelope_ok(json!({
        "id": q.id,
        "from": q.from,
        "to": q.to,
        "hunks": [],
    }))
}

async fn code_file_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let path = q.path.as_deref().unwrap_or_default();
    if !path.ends_with(".java") || path.contains("..") || path.starts_with('/') {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "path must be a relative .java source file path",
        );
    }
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let ver = q.version.as_deref().unwrap_or_default().trim();
    let cfg_id = format!("code_ver:{app}:{ver}");
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_NOT_FOUND, "code version not found");
    };
    let text = rec
        .payload
        .get("files")
        .and_then(|f| f.get(path))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lines: Vec<Value> = text
        .lines()
        .enumerate()
        .map(|(i, l)| json!({"n": i + 1, "src": i + 1, "text": l}))
        .collect();
    envelope_ok(json!({
        "file": path,
        "version": ver,
        "state": "READY",
        "failure": Value::Null,
        "lines": lines,
    }))
}

async fn code_export_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(mb) = q.max_bytes {
        if mb <= 0 {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "maxBytes must be positive"})),
            )
                .into_response();
        }
    }
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let ver = q.version.as_deref().unwrap_or_default().trim();
    let cfg_id = format!("code_ver:{app}:{ver}");
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return (StatusCode::GONE, Json(json!({"error": "unknown version"}))).into_response();
    };

    let mut ndjson = String::new();
    if let Some(files) = rec.payload.get("files").and_then(Value::as_object) {
        for (path, content) in files {
            ndjson.push_str(&json!({"type": "file", "path": path, "text": content}).to_string());
            ndjson.push('\n');
        }
    }
    ndjson.push_str(&json!({"type": "export", "version": ver, "complete": true}).to_string());
    ndjson.push('\n');

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    let _ = encoder.write_all(ndjson.as_bytes());
    let gz_bytes = encoder.finish().unwrap_or_default();

    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/gzip")],
        gz_bytes,
    )
        .into_response()
}

async fn code_settings_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or("default").trim();
    let mut payload = repo
        .get_control_config(bound.workspace_id, &format!("code_settings:{app}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| {
            json!({
                "appId": app,
                "versionEnabled": true,
                "contentEnabled": true,
                "ownPackages": [],
                "configPolicy": {"enabled": false},
            })
        });
    if let Some(obj) = payload.as_object_mut() {
        let cp = obj
            .get("configPolicy")
            .or_else(|| obj.get("config"))
            .cloned()
            .unwrap_or_else(|| json!({"enabled": false}));
        obj.insert("configPolicy".to_string(), cp);
    }
    envelope_ok(payload)
}

async fn code_settings_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(svc) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    if let Some(obj) = body.as_object_mut() {
        let cp = obj
            .get("configPolicy")
            .or_else(|| obj.get("config"))
            .cloned()
            .unwrap_or_else(|| json!({"enabled": false}));
        obj.insert("configPolicy".to_string(), cp);
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("code_settings:{}", svc.as_str()),
            "code_settings",
            Some(svc.as_str()),
            Some(svc.as_str()),
            &body,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn code_delete_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    match source::delete_app(repo, bound.workspace_id.as_uuid(), app).await {
        Ok(deleted) => envelope_ok(json!({"versionsDeleted":deleted})),
        Err(_) => envelope_err(RESPONSE_CODE_EXCEPTION, "source deletion failed"),
    }
}

async fn code_coverage_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
    body: Bytes,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = q.app_id.as_deref().unwrap_or_default();
    let Ok(svc) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let plan_id = parsed
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("code_cov:{}:{plan_id}", svc.as_str()),
            "code_coverage",
            Some(svc.as_str()),
            Some(plan_id),
            &parsed,
        )
        .await;
    envelope_ok(json!({"stored": true}))
}

async fn code_coverage_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or_default().trim();
    let plan = q.plan_id.as_deref().unwrap_or("default").trim();
    let payload = repo
        .get_control_config(bound.workspace_id, &format!("code_cov:{app}:{plan}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"status": "EMPTY", "coveredBranches": 0, "totalBranches": 0}));
    envelope_ok(payload)
}

async fn code_current_versions_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            "code_version",
            q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        )
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn case_desc_settings_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or("default").trim();
    let p = repo
        .get_control_config(bound.workspace_id, &format!("case_desc_settings:{app}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app, "enabled": true}));
    envelope_ok(p)
}

async fn case_desc_settings_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(svc) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("case_desc_settings:{}", svc.as_str()),
            "case_desc_settings",
            Some(svc.as_str()),
            Some(svc.as_str()),
            &body,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn case_desc_settings_put_alias_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    if let Some(obj) = body.as_object_mut() {
        obj.insert("appId".to_string(), json!(app_id));
    }
    case_desc_settings_save_handler(State(state), bound, Json(body)).await
}

async fn case_desc_claim_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let limit = body
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 50) as usize;
    let mockers = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                limit,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();

    let now_ms = Utc::now().timestamp_millis();
    let mut claimed = Vec::new();
    for m in mockers {
        let cfg_id = format!("case_desc:{}:{}", m.service_name.as_str(), m.trace_id);
        let payload = json!({
            "appId": m.service_name.as_str(),
            "traceId": m.trace_id,
            "claimedAt": now_ms,
            "status": "CLAIMED",
        });
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &cfg_id,
                "case_description",
                Some(m.service_name.as_str()),
                Some(&m.trace_id),
                &payload,
            )
            .await;
        claimed.push(payload);
    }
    envelope_ok(claimed)
}

async fn case_desc_submit_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((app_id, trace_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("case_desc:{}:{}", app_id.trim(), trace_id.trim());
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return StatusCode::CONFLICT.into_response();
    };
    let req_claimed = body.get("claimedAt").and_then(Value::as_i64).unwrap_or(0);
    let cur_claimed = existing
        .payload
        .get("claimedAt")
        .and_then(Value::as_i64)
        .unwrap_or(-1);
    if req_claimed != cur_claimed {
        return StatusCode::CONFLICT.into_response();
    }
    let updated = json!({
        "appId": app_id,
        "traceId": trace_id,
        "claimedAt": cur_claimed,
        "text": body.get("text"),
        "model": body.get("model"),
        "error": body.get("error"),
        "status": "COMPLETED",
    });
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "case_description",
            Some(app_id.trim()),
            Some(trace_id.trim()),
            &updated,
        )
        .await;
    envelope_ok(true)
}

async fn case_desc_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((app_id, trace_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("case_desc:{}:{}", app_id.trim(), trace_id.trim());
    let found = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload);
    envelope_ok(found)
}

async fn case_desc_regenerate_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((app_id, trace_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("case_desc:{}:{}", app_id.trim(), trace_id.trim());
    let payload = json!({
        "appId": app_id,
        "traceId": trace_id,
        "claimedAt": Utc::now().timestamp_millis(),
        "status": "PENDING_REGENERATE",
    });
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "case_description",
            Some(app_id.trim()),
            Some(trace_id.trim()),
            &payload,
        )
        .await;
    envelope_ok(true)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RecordBrowseQuery {
    trace_id: Option<String>,
    category: Option<String>,
    id: Option<String>,
    side: Option<String>,
    offset: Option<usize>,
    length: Option<usize>,
    app_id: Option<String>,
}

async fn load_browse_mockers(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: Option<&str>,
    app_id: Option<&str>,
    category: Option<&str>,
) -> (String, Vec<Value>) {
    let Some(repo) = state.arex_repo() else {
        return ("0".to_string(), Vec::new());
    };
    if let Some(tid) = trace_id.map(str::trim).filter(|s| !s.is_empty()) {
        let rolling = crate::otlp_bridge::load_rolling_mockers_for_trace_for_service(
            state, bound, tid, app_id,
        )
        .await;
        if !rolling.is_empty() {
            let filtered = rolling
                .into_iter()
                .filter(
                    |m| match category.map(str::trim).filter(|s| !s.is_empty()) {
                        Some(cat) => m
                            .get("categoryType")
                            .and_then(|c| c.get("name"))
                            .and_then(Value::as_str)
                            .is_some_and(|n| n.eq_ignore_ascii_case(cat)),
                        None => true,
                    },
                )
                .collect();
            return ("Rolling".to_string(), filtered);
        }
    }

    let pinned = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: app_id.map(str::to_string),
                trace_id: trace_id.map(str::to_string),
                category: category.map(str::to_string),
                limit: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let provider = pinned
        .first()
        .map(|p| p.provider.clone())
        .unwrap_or_else(|| "Pinned".to_string());
    (provider, pinned.into_iter().map(|r| r.payload).collect())
}

async fn record_overview_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let Some(trace_id) = body
        .get("traceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_EXCEPTION, "No permission");
    };
    let app_id = body.get("appId").and_then(Value::as_str);
    let (provider, rows) = load_browse_mockers(&state, &bound, Some(trace_id), app_id, None).await;
    if rows.is_empty() {
        // A missing record and a record outside this app/workspace must look identical.
        return envelope_err(RESPONSE_CODE_EXCEPTION, "No permission");
    }

    let mut by_cat: BTreeMap<String, (bool, usize, usize)> = BTreeMap::new();
    let mut total_chars = 0_usize;
    for r in &rows {
        let cat = r
            .get("categoryType")
            .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
            .unwrap_or("Servlet")
            .to_string();
        let is_entry = lookup_mock_category(&cat)
            .map(|c| c.entry_point)
            .unwrap_or(false);
        let req_len = r
            .pointer("/targetRequest/body")
            .and_then(Value::as_str)
            .map(str::len)
            .unwrap_or(0);
        let resp_len = r
            .pointer("/targetResponse/body")
            .and_then(Value::as_str)
            .map(str::len)
            .unwrap_or(0);
        let c_len = req_len + resp_len;
        total_chars += c_len;
        let slot = by_cat.entry(cat).or_insert((is_entry, 0, 0));
        slot.1 += 1;
        slot.2 += c_len;
    }

    let categories_list: Vec<Value> = by_cat
        .into_iter()
        .map(|(cat, (entry_point, calls, body_chars))| {
            json!({
                "category": cat,
                "entryPoint": entry_point,
                "calls": calls,
                "bodyChars": body_chars,
            })
        })
        .collect();

    envelope_ok(json!({
        "traceId": trace_id,
        "provider": provider,
        "totalCalls": rows.len(),
        "totalBodyChars": total_chars,
        "large": total_chars > 1_000_000,
        "categories": categories_list,
    }))
}

async fn record_calls_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize;
    let (_, rows) = load_browse_mockers(
        &state,
        &bound,
        body.get("traceId").and_then(Value::as_str),
        body.get("appId").and_then(Value::as_str),
        body.get("category").and_then(Value::as_str),
    )
    .await;

    let items: Vec<Value> = rows
        .into_iter()
        .take(limit.clamp(1, 1000))
        .map(|r| {
            let cat = r
                .get("categoryType")
                .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
                .unwrap_or("Servlet");
            let entry_point = lookup_mock_category(cat)
                .map(|c| c.entry_point)
                .unwrap_or(false);
            let req_chars = r
                .pointer("/targetRequest/body")
                .and_then(Value::as_str)
                .map(str::len)
                .unwrap_or(0);
            let resp_chars = r
                .pointer("/targetResponse/body")
                .and_then(Value::as_str)
                .map(str::len)
                .unwrap_or(0);
            json!({
                "id": r.get("id"),
                "category": cat,
                "entryPoint": entry_point,
                "operationName": r.get("operationName"),
                "creationTime": r.get("creationTime"),
                "spanId": r.get("spanId"),
                "parentSpanId": r.get("parentSpanId"),
                "segmentId": r.get("segmentId"),
                "requestChars": req_chars,
                "responseChars": resp_chars,
                "appId": r.get("appId"),
            })
        })
        .collect();
    envelope_ok(json!({"items": items, "calls": items, "next": Value::Null}))
}

async fn lookup_record_body(
    state: &ArexState,
    bound: &BoundWorkspace,
    q: &RecordBrowseQuery,
) -> Option<String> {
    let (_, rows) = load_browse_mockers(
        state,
        bound,
        q.trace_id.as_deref(),
        q.app_id.as_deref(),
        q.category.as_deref(),
    )
    .await;
    let target = rows.into_iter().find(|r| match q.id.as_deref() {
        Some(id) if !id.is_empty() => r.get("id").and_then(Value::as_str) == Some(id),
        _ => true,
    })?;
    let side = q.side.as_deref().unwrap_or("response");
    let side_field = if side.eq_ignore_ascii_case("request") {
        "targetRequest"
    } else {
        "targetResponse"
    };
    let cat = target
        .get("categoryType")
        .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
        .unwrap_or("Servlet");
    let app_id = target
        .get("appId")
        .and_then(Value::as_str)
        .or(q.app_id.as_deref());
    let empty_target = json!({});
    let target_obj = target.get(side_field).unwrap_or(&empty_target);
    let unwrapped = crate::otlp_bridge::unwrap_mocker_body_for_display(cat, side, target_obj);
    Some(
        crate::otlp_bridge::apply_sensitive_policies_to_text(
            state,
            bound.workspace_id,
            app_id,
            &unwrapped,
        )
        .await,
    )
}

async fn record_body_fragment_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<RecordBrowseQuery>,
) -> Response {
    let raw = lookup_record_body(&state, &bound, &q)
        .await
        .unwrap_or_default();
    let offset = q.offset.unwrap_or(0).min(raw.len());
    let len = q.length.unwrap_or(65536).min(1_048_576);
    let end = (offset + len).min(raw.len());
    let slice = &raw[offset..end];
    let next_offset = if end < raw.len() { Some(end) } else { None };
    envelope_ok(json!({
        "id": q.id,
        "side": q.side.as_deref().unwrap_or("response"),
        "text": slice,
        "content": slice,
        "totalChars": raw.len(),
        "totalLength": raw.len(),
        "offset": offset,
        "nextOffset": next_offset,
    }))
}

async fn record_body_download_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<RecordBrowseQuery>,
) -> Response {
    match lookup_record_body(&state, &bound, &q).await {
        Some(content) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/plain;charset=UTF-8")],
            content,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn record_export_start_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let trace_id = body
        .get("traceId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let task_id = format!("rexp-{}", Uuid::new_v4().simple());
    let payload = json!({
        "taskId": task_id,
        "traceId": trace_id,
        "appId": app_id,
        "status": "DONE",
    });
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("record_export:{task_id}"),
            "record_export",
            app_id.as_deref(),
            Some(&task_id),
            &payload,
        )
        .await;
    envelope_ok(payload)
}

async fn record_export_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(task_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let found = repo
        .get_control_config(
            bound.workspace_id,
            &format!("record_export:{}", task_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.payload);
    envelope_ok(found)
}

async fn record_export_download_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(task_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(task) = repo
        .get_control_config(
            bound.workspace_id,
            &format!("record_export:{}", task_id.trim()),
        )
        .await
        .ok()
        .flatten()
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let trace_id = task
        .payload
        .get("traceId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                trace_id,
                limit: 2000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let mut ndjson = String::new();
    for r in rows {
        ndjson.push_str(&r.payload.to_string());
        ndjson.push('\n');
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    let _ = encoder.write_all(ndjson.as_bytes());
    let gz = encoder.finish().unwrap_or_default();
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/gzip")],
        gz,
    )
        .into_response()
}

async fn recorder_logs_schema_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    crate::otlp_bridge::query_recorder_schema(&state, &bound, false, &params).await
}

async fn recorder_metrics_schema_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    crate::otlp_bridge::query_recorder_schema(&state, &bound, true, &params).await
}

async fn recorder_logs_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    crate::otlp_bridge::query_recorder_logs(&state, &bound, &params).await
}

async fn recorder_metrics_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    crate::otlp_bridge::query_recorder_metrics(&state, &bound, &params).await
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GatedSqlBody {
    #[serde(default)]
    sql: String,
    #[serde(default)]
    since: String,
    #[serde(default)]
    until: String,
}

fn validate_gated_readonly_query(req: &GatedSqlBody) -> Result<(), String> {
    if req.since.trim().is_empty() || req.until.trim().is_empty() {
        return Err("since and until ISO8601 bounds are required".to_string());
    }
    let since_dt = DateTime::parse_from_rfc3339(req.since.trim())
        .map_err(|_| "invalid since timestamp".to_string())?;
    let until_dt = DateTime::parse_from_rfc3339(req.until.trim())
        .map_err(|_| "invalid until timestamp".to_string())?;
    if since_dt > until_dt {
        return Err("since must be <= until".to_string());
    }

    let trimmed = req.sql.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() || trimmed.contains(';') {
        return Err("single read-only statement is required".to_string());
    }
    let first_kw = trimmed
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if first_kw != "SELECT" && first_kw != "WITH" {
        return Err("only read-only queries are permitted".to_string());
    }
    for forbidden in [
        "DROP",
        "INSERT",
        "UPDATE",
        "DELETE",
        "ALTER",
        "TRUNCATE",
        "CREATE",
        "GRANT",
        "COPY",
        "ATTACH",
        "PRAGMA",
        "LOAD",
        "INSTALL",
        "READ_TEXT",
        "READ_BLOB",
        "READ_CSV",
        "READ_CSV_AUTO",
        "READ_PARQUET",
        "READ_JSON",
        "READ_JSON_AUTO",
        "GLOB",
        "POSTGRES_SCAN",
        "POSTGRES_QUERY",
        "SQLITE_SCAN",
        "ICEBERG_SCAN",
        "DELTA_SCAN",
    ] {
        if trimmed
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|tok| tok.eq_ignore_ascii_case(forbidden))
        {
            return Err(format!("forbidden keyword `{forbidden}` in gated query"));
        }
    }
    Ok(())
}

fn sandbox_duck_value_to_json(value: duckdb::types::Value) -> Value {
    use duckdb::types::Value as Dv;
    match value {
        Dv::Null => Value::Null,
        Dv::Boolean(v) => Value::Bool(v),
        Dv::TinyInt(v) => Value::Number(v.into()),
        Dv::SmallInt(v) => Value::Number(v.into()),
        Dv::Int(v) => Value::Number(v.into()),
        Dv::BigInt(v) => Value::Number(v.into()),
        Dv::HugeInt(v) => Value::String(v.to_string()),
        Dv::UTinyInt(v) => Value::Number(v.into()),
        Dv::USmallInt(v) => Value::Number(v.into()),
        Dv::UInt(v) => Value::Number(v.into()),
        Dv::UBigInt(v) => Value::Number(v.into()),
        Dv::Float(v) => serde_json::Number::from_f64(v as f64)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        Dv::Double(v) => serde_json::Number::from_f64(v)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        Dv::Decimal(v) => Value::String(v.to_string()),
        Dv::Timestamp(u, v) => Value::String(format!("{u:?}:{v}")),
        Dv::Text(v) => Value::String(v),
        Dv::Blob(v) => Value::String(hex::encode(v)),
        Dv::Date32(v) => Value::String(v.to_string()),
        Dv::Time64(u, v) => Value::String(format!("{u:?}:{v}")),
        Dv::Interval {
            months,
            days,
            nanos,
        } => Value::String(format!("months={months},days={days},nanos={nanos}")),
        Dv::List(v) => Value::Array(v.into_iter().map(sandbox_duck_value_to_json).collect()),
        Dv::Enum(v) => Value::String(v),
        Dv::Struct(fields) => {
            let mut map = serde_json::Map::new();
            for (k, val) in fields.iter() {
                map.insert(k.clone(), sandbox_duck_value_to_json(val.clone()));
            }
            Value::Object(map)
        }
        Dv::Array(v) => Value::Array(v.into_iter().map(sandbox_duck_value_to_json).collect()),
        Dv::Map(entries) => {
            let mut map = serde_json::Map::new();
            for (k, val) in entries.iter() {
                map.insert(format!("{k:?}"), sandbox_duck_value_to_json(val.clone()));
            }
            Value::Object(map)
        }
        Dv::Union(inner) => sandbox_duck_value_to_json(*inner),
        other => Value::String(format!("{other:?}")),
    }
}

fn execute_sandboxed_readonly_sql(
    stmt_text: &str,
) -> Result<(Vec<String>, Vec<Vec<Value>>), String> {
    let conn = duckdb::Connection::open_in_memory().map_err(|e| e.to_string())?;
    conn.execute_batch("SET enable_external_access = false;")
        .map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare(stmt_text).map_err(|e| e.to_string())?;
    let mut query_rows = stmt.query([]).map_err(|e| e.to_string())?;
    let columns = query_rows
        .as_ref()
        .map(|s| {
            (0..s.column_count())
                .filter_map(|idx| s.column_name(idx).ok().map(|n| n.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut rows = Vec::new();
    while let Some(row) = query_rows.next().map_err(|e| e.to_string())? {
        if rows.len() >= 1000 {
            break;
        }
        let mut vals = Vec::with_capacity(columns.len());
        for idx in 0..columns.len() {
            let cell: duckdb::types::Value = row.get(idx).map_err(|e| e.to_string())?;
            vals.push(sandbox_duck_value_to_json(cell));
        }
        rows.push(vals);
    }
    Ok((columns, rows))
}

async fn run_sandboxed_readonly_response(clean_stmt: String) -> Response {
    match tokio::task::spawn_blocking(move || execute_sandboxed_readonly_sql(&clean_stmt)).await {
        Ok(Ok((columns, rows))) => {
            let row_count = rows.len();
            (
                StatusCode::OK,
                Json(json!({
                    "columns": columns,
                    "rows": rows,
                    "rowCount": row_count,
                })),
            )
                .into_response()
        }
        Ok(Err(sql_err)) => envelope_err(RESPONSE_CODE_PARAM_INVALID, sql_err),
        Err(join_err) => envelope_err(RESPONSE_CODE_EXCEPTION, join_err.to_string()),
    }
}

async fn recorder_gated_sql_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<GatedSqlBody>,
) -> Response {
    if let Err(msg) = validate_gated_readonly_query(&req) {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg);
    }
    let clean_stmt = req.sql.trim().trim_end_matches(';').to_string();
    // Workspaces with zero ingested OTLP spans return `unknown scope` from `workspace_for_auth`,
    // and `WorkspaceScopeMode::Shared` forbids raw catalog SQL so tenants cannot bypass shared
    // logical views. Both fall back to an isolated in-memory DuckDB with external access off.
    let ws = match state
        .thelake
        .workspace_for_auth(&bound.workspace_auth)
        .await
    {
        Ok(ws) => ws,
        Err(err) if err.to_string().contains("unknown scope") => {
            return run_sandboxed_readonly_response(clean_stmt).await;
        }
        Err(err) => return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    };
    match ws.query().execute_query(&clean_stmt).await {
        Ok(res) => (
            StatusCode::OK,
            Json(json!({
                "columns": res.columns,
                "rows": res.rows,
                "rowCount": res.row_count,
            })),
        )
            .into_response(),
        Err(err) if err.to_string().contains("shared workspace scope") => {
            run_sandboxed_readonly_response(clean_stmt).await
        }
        Err(err) => envelope_err(RESPONSE_CODE_PARAM_INVALID, err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReplayIdQuery {
    replay_id: Option<String>,
    app_id: Option<String>,
    #[serde(rename = "type")]
    diag_type: Option<String>,
}

async fn replay_db_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<ReplayIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rid = q.replay_id.as_deref().unwrap_or_default();
    let events = repo
        .list_replay_audit_events(bound.workspace_id, "real_call_result", Some(rid), None, 500)
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({
            "replayId": rid,
            "totalDbOperations": events.len(),
            "tables": [],
        })),
    )
        .into_response()
}

async fn scene_clear_recording_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .delete_control_configs(
            bound.workspace_id,
            Some(&format!("scene_rec:{}", app_id.trim())),
            Some(app_id.trim()),
        )
        .await;
    envelope_ok(true)
}

async fn scene_clear_replay_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .delete_control_configs(
            bound.workspace_id,
            Some(&format!("scene_rpl:{}", app_id.trim())),
            Some(app_id.trim()),
        )
        .await;
    envelope_ok(true)
}

async fn scene_find_by_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: app,
                limit: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn dedup_clear_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<CodeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(app) = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let deleted = repo
        .delete_pinned_mockers(
            bound.workspace_id,
            Some("Dedup"),
            Some(app),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap_or(0);
    let scene_cfgs = repo
        .list_control_configs(bound.workspace_id, "dedup_scene", Some(app))
        .await
        .unwrap_or_default();
    for cfg in scene_cfgs {
        let _ = repo
            .delete_control_configs(bound.workspace_id, Some(&cfg.id), Some(app))
            .await;
    }
    envelope_ok(deleted)
}

async fn dedup_status_handler(_bound: BoundWorkspace, Query(q): Query<CodeQuery>) -> Response {
    if q.app_id.as_deref().unwrap_or_default().trim().is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    }
    envelope_ok(json!({"paths": 0, "unmoved": 0, "inEffect": "ROLLING"}))
}

async fn storage_edit_add_provider_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(src_provider_name): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    save_generic_mocker(&state, &bound, src_provider_name.trim(), body).await
}

async fn storage_edit_update_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let provider = body
        .get("providerName")
        .and_then(Value::as_str)
        .unwrap_or("Pinned")
        .to_string();
    save_generic_mocker(&state, &bound, &provider, body).await
}

async fn save_generic_mocker(
    state: &ArexState,
    bound: &BoundWorkspace,
    provider: &str,
    body: Value,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(svc) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let trace_id = body
        .get("traceId")
        .and_then(Value::as_str)
        .unwrap_or("trace-default")
        .to_string();
    let cat_raw = body
        .get("categoryType")
        .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
        .unwrap_or("Servlet");
    let cat = lookup_mock_category(cat_raw)
        .map(|c| c.name)
        .unwrap_or_else(|| "Servlet".to_string());
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("m-{}", Uuid::new_v4().simple()));
    let op = body
        .get("operationName")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let rec = PinnedMockerRecord {
        workspace_id: bound.workspace_id,
        id,
        provider: provider.to_string(),
        service_name: svc,
        category: cat,
        trace_id,
        operation_name: op,
        span_id: body
            .get("spanId")
            .and_then(Value::as_str)
            .map(str::to_string),
        parent_span_id: body
            .get("parentSpanId")
            .and_then(Value::as_str)
            .map(str::to_string),
        creation_time: Utc::now().timestamp_millis(),
        tags: body.get("tags").cloned().unwrap_or_else(|| json!({})),
        payload: body,
        updated_at: Utc::now(),
    };
    match repo.upsert_pinned_mocker(&rec).await {
        Ok(_) => envelope_ok(true),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn storage_remove_by_status_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(json!({"running": false, "deleted": 0}))
}

fn decode_json_or_zstd_value(body: &[u8]) -> Value {
    let raw = if body.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        zstd::stream::decode_all(body).unwrap_or_default()
    } else {
        body.to_vec()
    };
    serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}))
}

async fn batch_query_mockers_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    body: Bytes,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let parsed = decode_json_or_zstd_value(&body);
    let app = parsed
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: app,
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn batch_save_replay_result_handler(
    State(state): State<ArexState>,
    auth: AgentOrWorkspaceAuth,
    body: Bytes,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let parsed = decode_json_or_zstd_value(&body);
    let first = parsed.as_array().and_then(|a| a.first()).unwrap_or(&parsed);
    let app_id = first.get("appId").and_then(Value::as_str);
    let replay_id = first.get("replayId").and_then(Value::as_str);
    if let Some(rid) = replay_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((sess_ws, sess_svc)) = state.sessions.active_session_scope(rid) {
            if sess_ws != auth.workspace_id()
                || app_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_some_and(|a| a != sess_svc)
            {
                return StatusCode::FORBIDDEN.into_response();
            }
        }
    }
    let id = format!("batch_rpl:{}", Uuid::new_v4().simple());
    let _ = repo
        .insert_replay_audit_event(
            auth.workspace_id(),
            &id,
            "batch_replay_result",
            app_id,
            replay_id,
            first
                .get("recordId")
                .or_else(|| first.get("traceId"))
                .and_then(Value::as_str),
            &parsed,
        )
        .await;
    envelope_ok(true)
}

async fn drop_details_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id = format!("drop_detail:{}", Uuid::new_v4().simple());
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &id,
            "drop_details",
            body.get("appId").and_then(Value::as_str),
            None,
            body.get("traceId").and_then(Value::as_str),
            &body,
        )
        .await;
    envelope_ok(true)
}

async fn query_body_by_fp_handler(_bound: BoundWorkspace, Json(body): Json<Value>) -> Response {
    envelope_ok(json!({
        "fingerprint": body.get("fingerprint"),
        "body": Value::Null,
    }))
}

async fn segment_completeness_handler(
    _bound: BoundWorkspace,
    Query(q): Query<RecordBrowseQuery>,
) -> Response {
    envelope_ok(json!({
        "traceId": q.trace_id,
        "complete": true,
        "segments": [],
    }))
}

async fn segment_incomplete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<RecordBrowseQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let events = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "invalid_incomplete_record",
            None,
            q.app_id.as_deref(),
            100,
        )
        .await
        .unwrap_or_default();
    envelope_ok(events.into_iter().map(|e| e.payload).collect::<Vec<_>>())
}

async fn replay_diagnostics_save_handler(
    State(state): State<ArexState>,
    auth: AgentOrWorkspaceAuth,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(items) = body.as_array() else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "request body must be an array");
    };
    if items.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "request body is empty");
    }
    for item in items {
        let app_id = item.get("appId").and_then(Value::as_str);
        let replay_id = item
            .get("replayId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(rid) = replay_id {
            if let Some((sess_ws, sess_svc)) = state.sessions.active_session_scope(rid) {
                if sess_ws != auth.workspace_id()
                    || app_id
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_some_and(|a| a != sess_svc)
                {
                    return StatusCode::FORBIDDEN.into_response();
                }
            }
        }
    }
    let mut saved = 0_usize;
    for item in items {
        let Some(rid) = item
            .get("replayId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let id = format!("rdiag:{rid}:{}", Uuid::new_v4().simple());
        if repo
            .insert_replay_audit_event(
                auth.workspace_id(),
                &id,
                "replay_diagnostics",
                item.get("appId").and_then(Value::as_str),
                Some(rid),
                item.get("traceId").and_then(Value::as_str),
                item,
            )
            .await
            .is_ok()
        {
            saved += 1;
        }
    }
    envelope_ok(saved)
}

async fn replay_diagnostics_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(replay_id): Path<String>,
    Query(q): Query<ReplayIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "replay_diagnostics",
            Some(replay_id.trim()),
            q.app_id.as_deref(),
            500,
        )
        .await
        .unwrap_or_default();
    let filtered: Vec<Value> = rows
        .into_iter()
        .map(|r| r.payload)
        .filter(|p| match q.diag_type.as_deref() {
            Some(t) if !t.is_empty() => p.get("type").and_then(Value::as_str) == Some(t),
            _ => true,
        })
        .collect();
    envelope_ok(filtered)
}

async fn session_fullstack_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(session_id): Path<String>,
    Query(q): Query<ReplayIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: q.app_id,
                limit: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let mut by_trace: BTreeMap<String, Vec<PinnedMockerRecord>> = BTreeMap::new();
    for r in rows {
        if r.tags.get("sessionId").and_then(Value::as_str) == Some(session_id.as_str()) {
            by_trace.entry(r.trace_id.clone()).or_default().push(r);
        }
    }
    let mut traces: Vec<Value> = by_trace
        .into_iter()
        .map(|(tid, items)| {
            let ts = items.first().map(|m| m.creation_time).unwrap_or(0);
            let servlet: Vec<Value> = items
                .iter()
                .filter(|m| m.category.eq_ignore_ascii_case("Servlet"))
                .map(|m| m.payload.clone())
                .collect();
            let http: Vec<Value> = items
                .iter()
                .filter(|m| m.category.eq_ignore_ascii_case("HttpClient"))
                .map(|m| m.payload.clone())
                .collect();
            let db: Vec<Value> = items
                .iter()
                .filter(|m| m.category.eq_ignore_ascii_case("Database"))
                .map(|m| m.payload.clone())
                .collect();
            json!({
                "traceId": tid,
                "timestamp": ts,
                "servlet": servlet,
                "http": http,
                "database": db,
            })
        })
        .collect();
    for lt in crate::otlp_bridge::query_session_traces(&state, &bound, &session_id).await {
        let tid = lt.get("traceId").and_then(Value::as_str).unwrap_or("");
        if !tid.is_empty()
            && !traces
                .iter()
                .any(|t| t.get("traceId").and_then(Value::as_str) == Some(tid))
        {
            traces.push(lt);
        }
    }
    (
        StatusCode::OK,
        Json(json!({
            "sessionId": session_id,
            "traces": traces,
        })),
    )
        .into_response()
}

async fn visualization_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: body
                    .get("appId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "transactions": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
    }))
}

async fn visualization_view_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: body
                    .get("appId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                trace_id: body
                    .get("traceId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "mockers": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
    }))
}

async fn trace_attr_buckets_handler(_bound: BoundWorkspace, Json(body): Json<Value>) -> Response {
    if let Some(raw_app) = body.get("appId").and_then(Value::as_str) {
        if raw_app.trim().is_empty() {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
        }
    }
    let mut fields = serde_json::Map::new();
    fields.insert(
        "buckets".to_string(),
        json!([{"hour": Utc::now().format("%Y-%m-%dT%H:00:00Z").to_string(), "attrCounts": {}}]),
    );
    crate::envelope::envelope_flat_ok(fields)
}

async fn trace_attr_stats_handler(_bound: BoundWorkspace, Json(_body): Json<Value>) -> Response {
    envelope_ok(json!({"statistics": []}))
}

async fn vi_storage_diag_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let pg_ok = repo
        .ping_database(bound.workspace_id)
        .await
        .unwrap_or(false);
    envelope_ok(json!({"postgres": pg_ok, "status": "UP"}))
}

async fn vi_storage_test_event_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id = format!("monitor_test:{}", Uuid::new_v4().simple());
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &id,
            "monitor_test_event",
            None,
            None,
            None,
            &body,
        )
        .await;
    envelope_ok(true)
}
