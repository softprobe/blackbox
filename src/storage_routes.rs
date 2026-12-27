//! Storage, pinned mocker edition, schedule replay queries, replay mock tree,
//! and OTLP trace inspection routes (`/api/storage/*`, `/api/traces/*`).

use crate::auth::{AgentOrWorkspaceAuth, BoundWorkspace, ReplayCaller};
use crate::domain::{ServiceName, TestCaseFilter};
use crate::envelope::{
    envelope_err, envelope_flat_ok, envelope_ok, RESPONSE_CODE_EXCEPTION,
    RESPONSE_CODE_PARAM_INVALID,
};
use crate::mocker::{
    decode_mocker_request, encode_zstd_json, is_known_mock_category, lookup_mock_category,
    SpMocker, MAX_MOCKER_DECOMPRESSED_BYTES,
};
use crate::repo_control::{PinnedMockerQuery, PinnedMockerRecord, RollingCaseQuery};
use crate::routes::ArexState;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration as ChronoDuration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use softprobe_runtime::api::traces::{get_trace, DetailQuery};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub fn storage_and_trace_routes() -> Router<ArexState> {
    Router::new()
        .route("/api/storage/edit/pinned/add", post(pinned_add_handler))
        .route("/api/storage/edit/pinned/add/", post(pinned_add_handler))
        .route(
            "/api/storage/edit/pinned/update",
            post(pinned_update_handler),
        )
        .route(
            "/api/storage/edit/pinned/update/",
            post(pinned_update_handler),
        )
        .route("/api/storage/edit/pinned/tags", post(pinned_tags_handler))
        .route("/api/storage/edit/pinned/tags/", post(pinned_tags_handler))
        .route(
            "/api/storage/edit/pinned/{src_trace_id}/{target_trace_id}",
            post(pinned_clone_trace_handler),
        )
        .route(
            "/api/storage/edit/pinned/{src_trace_id}/{target_trace_id}/",
            post(pinned_clone_trace_handler),
        )
        .route("/api/storage/edit/copy", get(storage_copy_handler))
        .route("/api/storage/edit/copy/", get(storage_copy_handler))
        .route(
            "/api/storage/edit/removeAll",
            get(storage_remove_all_handler),
        )
        .route(
            "/api/storage/edit/removeAll/",
            get(storage_remove_all_handler),
        )
        .route("/api/storage/edit/remove", get(storage_remove_handler))
        .route("/api/storage/edit/remove/", get(storage_remove_handler))
        .route(
            "/api/storage/edit/removeBy",
            post(storage_remove_by_handler),
        )
        .route(
            "/api/storage/edit/removeBy/",
            post(storage_remove_by_handler),
        )
        .route(
            "/api/storage/replay/query/listRecordedOperations",
            post(list_recorded_operations_handler),
        )
        .route(
            "/api/storage/replay/query/countByRange",
            post(count_by_range_handler),
        )
        .route(
            "/api/storage/replay/query/countByOperationName",
            post(count_by_operation_name_handler),
        )
        .route(
            "/api/storage/replay/query/replayCase",
            post(query_replay_case_handler),
        )
        .route(
            "/api/storage/replay/query/viewRecord",
            post(view_record_post_handler).get(view_record_get_handler),
        )
        .route(
            "/api/storage/replay/query/viewRecord/",
            get(view_record_get_handler).post(view_record_post_handler),
        )
        .route(
            "/api/storage/replay-mock-tree/{replay_id}",
            get(replay_mock_tree_handler),
        )
        .route(
            "/api/storage/record/queryMockersTest",
            post(query_mockers_json_handler),
        )
        .route(
            "/api/storage/record/queryMockersTest/",
            post(query_mockers_json_handler),
        )
        .route(
            "/api/storage/record/invalidCase",
            post(record_invalid_case_handler),
        )
        .route(
            "/api/storage/record/invalidIncompleteRecord",
            post(record_invalid_incomplete_handler),
        )
        .route(
            "/api/storage/record/dropStats",
            post(record_drop_stats_handler),
        )
        .route(
            "/api/storage/record/completeness",
            get(record_completeness_handler),
        )
        .route(
            "/api/storage/record/trace/{trace_id}",
            get(storage_trace_summary_handler),
        )
        .route(
            "/api/storage/record/trace/{trace_id}/children",
            get(storage_trace_children_handler),
        )
        .route(
            "/api/storage/record/trace/spanDetail",
            get(storage_span_detail_handler),
        )
        .route(
            "/api/traces/{trace_id}/outbound-http",
            get(trace_outbound_http_handler),
        )
        .route("/api/traces/{trace_id}/summary", get(trace_summary_handler))
        .route("/api/traces/find-by-attr", post(trace_find_by_attr_handler))
}

fn validate_tag_map(tags: &Value) -> Result<(), String> {
    let Some(obj) = tags.as_object() else {
        return Err("tags must be a JSON object".to_string());
    };
    for key in obj.keys() {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err("tag key must not be empty".to_string());
        }
        if trimmed.contains('.') || trimmed.starts_with('$') {
            return Err(format!("illegal tag key `{trimmed}`"));
        }
    }
    Ok(())
}

async fn save_mocker_record(
    state: &ArexState,
    bound: &BoundWorkspace,
    provider: &str,
    mut body: Value,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let trace_id = body
        .get("traceId")
        .or_else(|| body.get("recordId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(trace_id) = trace_id else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "traceId is required");
    };

    let cat_name = body
        .get("categoryType")
        .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
        .unwrap_or("Servlet");
    let Some(canonical_cat) = lookup_mock_category(cat_name) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            format!("unknown categoryType `{cat_name}`"),
        );
    };

    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("m-{}", Uuid::new_v4().simple()));
    let op_name = body
        .get("operationName")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let span_id = body
        .get("spanId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let parent_span_id = body
        .get("parentSpanId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let creation_time = body
        .get("creationTime")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let tags = body.get("tags").cloned().unwrap_or_else(|| json!({}));
    if !tags.is_null() {
        if let Err(msg) = validate_tag_map(&tags) {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg);
        }
    }

    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(id));
        obj.insert(
            "categoryType".to_string(),
            serde_json::to_value(&canonical_cat)
                .unwrap_or_else(|_| json!({"name": canonical_cat.name})),
        );
        obj.insert("creationTime".to_string(), json!(creation_time));
    }

    let rec = PinnedMockerRecord {
        workspace_id: bound.workspace_id,
        id,
        provider: provider.to_string(),
        service_name,
        category: canonical_cat.name,
        trace_id,
        operation_name: op_name,
        span_id,
        parent_span_id,
        creation_time,
        tags,
        payload: body,
        updated_at: Utc::now(),
    };
    match repo.upsert_pinned_mocker(&rec).await {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn pinned_add_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    save_mocker_record(&state, &bound, "Pinned", body).await
}

async fn pinned_update_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    save_mocker_record(&state, &bound, "Pinned", body).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinnedTagsRequest {
    #[serde(default)]
    app_id: Option<String>,
    #[serde(default)]
    trace_id: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    span_id: Option<String>,
    #[serde(default)]
    tags: Value,
}

async fn pinned_tags_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<PinnedTagsRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if req.trace_id.trim().is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "traceId is required");
    }
    let Some(cat) = lookup_mock_category(&req.category) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            format!("unknown category `{}`", req.category),
        );
    };
    if let Err(msg) = validate_tag_map(&req.tags) {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg);
    }
    let svc_opt = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let pinned_affected = repo
        .update_pinned_mocker_tags(
            bound.workspace_id,
            "Pinned",
            &cat.name,
            req.trace_id.trim(),
            &req.tags,
            req.span_id.as_deref(),
            svc_opt,
        )
        .await
        .unwrap_or(0);
    let rolling_affected = repo
        .update_rolling_case_tags(
            bound.workspace_id,
            &cat.name,
            req.trace_id.trim(),
            &req.tags,
            req.span_id.as_deref(),
            svc_opt,
        )
        .await
        .unwrap_or(0);
    envelope_ok((pinned_affected + rolling_affected) > 0)
}

async fn copy_trace_mockers_to_provider(
    state: &ArexState,
    bound: &BoundWorkspace,
    src_provider: &str,
    src_trace_id: &str,
    dst_provider: &str,
    dst_trace_id: &str,
) -> usize {
    let Some(repo) = state.arex_repo() else {
        return 0;
    };
    let mut source_payloads: Vec<Value> = Vec::new();
    if src_provider.eq_ignore_ascii_case("Rolling") {
        source_payloads =
            crate::otlp_bridge::load_rolling_mockers_for_trace(state, bound, src_trace_id).await;
    }
    if source_payloads.is_empty() {
        let existing = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    provider: if src_provider.eq_ignore_ascii_case("Rolling") {
                        None
                    } else {
                        Some(src_provider.to_string())
                    },
                    trace_id: Some(src_trace_id.to_string()),
                    limit: 1000,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        source_payloads = existing.into_iter().map(|r| r.payload).collect();
    }

    let mut copied = 0_usize;
    for mut p in source_payloads {
        let raw_app = p
            .get("appId")
            .and_then(Value::as_str)
            .unwrap_or("unknown-service");
        let Ok(svc) = ServiceName::parse(raw_app) else {
            continue;
        };
        let cat_name = p
            .get("categoryType")
            .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
            .unwrap_or("Servlet")
            .to_string();
        let new_id = format!("m-{}", Uuid::new_v4().simple());
        let op = p
            .get("operationName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let span_id = p.get("spanId").and_then(Value::as_str).map(str::to_string);
        let parent_span_id = p
            .get("parentSpanId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let creation_time = p
            .get("creationTime")
            .and_then(Value::as_i64)
            .unwrap_or_else(|| Utc::now().timestamp_millis());
        let tags = p.get("tags").cloned().unwrap_or_else(|| json!({}));

        if let Some(obj) = p.as_object_mut() {
            obj.insert("id".to_string(), json!(new_id));
            obj.insert("recordId".to_string(), json!(new_id));
            obj.insert("traceId".to_string(), json!(dst_trace_id));
        }

        let rec = PinnedMockerRecord {
            workspace_id: bound.workspace_id,
            id: new_id,
            provider: dst_provider.to_string(),
            service_name: svc,
            category: cat_name,
            trace_id: dst_trace_id.to_string(),
            operation_name: op,
            span_id,
            parent_span_id,
            creation_time,
            tags,
            payload: p,
            updated_at: Utc::now(),
        };
        if repo.upsert_pinned_mocker(&rec).await.is_ok() {
            copied += 1;
        }
    }
    copied
}

async fn pinned_clone_trace_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((src_trace_id, target_trace_id)): Path<(String, String)>,
) -> Response {
    let copied = copy_trace_mockers_to_provider(
        &state,
        &bound,
        "Rolling",
        src_trace_id.trim(),
        "Pinned",
        target_trace_id.trim(),
    )
    .await;
    envelope_ok(copied)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct EditQueryParams {
    provider_name: Option<String>,
    src_provider_name: Option<String>,
    dst_provider_name: Option<String>,
    target_provider_name: Option<String>,
    record_id: Option<String>,
    trace_id: Option<String>,
    src_trace_id: Option<String>,
    target_trace_id: Option<String>,
    category: Option<String>,
    id: Option<String>,
    app_id: Option<String>,
    operation_name: Option<String>,
}

async fn storage_copy_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<EditQueryParams>,
) -> Response {
    let src_tid = q
        .src_trace_id
        .or(q.trace_id.clone())
        .or(q.record_id.clone())
        .unwrap_or_default();
    let dst_tid = q.target_trace_id.unwrap_or_else(|| src_tid.clone());
    if src_tid.trim().is_empty() {
        return envelope_ok(false);
    }
    let src = q.src_provider_name.unwrap_or_else(|| "Rolling".to_string());
    let dst = q
        .target_provider_name
        .or(q.dst_provider_name)
        .unwrap_or_else(|| "Pinned".to_string());
    let copied =
        copy_trace_mockers_to_provider(&state, &bound, &src, src_tid.trim(), &dst, dst_tid.trim())
            .await;
    envelope_ok(copied > 0)
}

async fn remove_mockers_by_params(
    state: &ArexState,
    bound: &BoundWorkspace,
    q: EditQueryParams,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let tid = q.trace_id.or(q.src_trace_id).or(q.record_id);
    let prov = q.src_provider_name.or(q.provider_name);
    let is_rolling = prov
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("Rolling"))
        .unwrap_or(true);

    let mut total_deleted = 0_u64;
    if is_rolling {
        total_deleted += repo
            .delete_rolling_case_index(
                bound.workspace_id,
                q.app_id.as_deref(),
                q.category.as_deref(),
                tid.as_deref(),
                q.id.as_deref(),
                q.operation_name.as_deref(),
            )
            .await
            .unwrap_or(0);
    }
    let pinned_prov = prov
        .as_deref()
        .filter(|p| !p.eq_ignore_ascii_case("Rolling"));
    if pinned_prov.is_some() || !is_rolling || total_deleted == 0 {
        total_deleted += repo
            .delete_pinned_mockers(
                bound.workspace_id,
                pinned_prov,
                q.app_id.as_deref(),
                q.category.as_deref(),
                tid.as_deref(),
                q.id.as_deref(),
                q.operation_name.as_deref(),
            )
            .await
            .unwrap_or(0);
    }
    envelope_ok(total_deleted > 0)
}

async fn storage_remove_all_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<EditQueryParams>,
) -> Response {
    remove_mockers_by_params(&state, &bound, q).await
}

async fn storage_remove_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<EditQueryParams>,
) -> Response {
    remove_mockers_by_params(&state, &bound, q).await
}

async fn storage_remove_by_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(q): Json<EditQueryParams>,
) -> Response {
    remove_mockers_by_params(&state, &bound, q).await
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ScheduleReplayQueryBody {
    #[serde(default)]
    app_id: String,
    source_provider: Option<String>,
    category: Option<Value>,
    #[serde(alias = "operation")]
    operation_name: Option<String>,
    trace_id: Option<String>,
    record_id: Option<String>,
    begin_time: Option<i64>,
    end_time: Option<i64>,
    #[serde(default)]
    from_schedule: bool,
    max_case_count: Option<usize>,
    page_size: Option<usize>,
    page_index: Option<usize>,
    tags: Option<Value>,
}

fn parse_category_param(cat: Option<&Value>) -> Option<String> {
    let c = cat?;
    if let Some(s) = c.as_str() {
        return Some(s.trim().to_string()).filter(|v| !v.is_empty());
    }
    c.get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

async fn list_recorded_operations_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ScheduleReplayQueryBody>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let mut op_map: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    // The selector configures mocks for dependencies. Entry operations are
    // available separately through replayCase, countByRange and discovery.
    for (cat, op, cnt) in
        crate::otlp_bridge::query_lake_mocker_ops(&state, &bound, service_name.as_str(), None, None)
            .await
    {
        if cnt > 0 && !op.is_empty() {
            op_map.entry(cat).or_default().insert(op);
        }
    }

    let pinned = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: Some(service_name.as_str().to_string()),
                limit: 2000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    for m in pinned {
        op_map
            .entry(m.category)
            .or_default()
            .insert(m.operation_name);
    }

    let cases = repo
        .list_test_cases(
            bound.workspace_id,
            &TestCaseFilter {
                service_name: Some(service_name),
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    for tc in cases {
        for stub in tc.payload.mocks {
            op_map
                .entry(stub.category)
                .or_default()
                .insert(stub.operation_name);
        }
    }
    op_map.retain(|category, _| lookup_mock_category(category).is_some_and(|cat| !cat.entry_point));

    let mut fields = serde_json::Map::new();
    let json_map: BTreeMap<String, Vec<String>> = op_map
        .into_iter()
        .map(|(k, v)| (k, v.into_iter().collect()))
        .collect();
    fields.insert(
        "operationMap".to_string(),
        serde_json::to_value(json_map).unwrap_or_else(|_| json!({})),
    );
    envelope_flat_ok(fields)
}

async fn count_by_range_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ScheduleReplayQueryBody>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    if let (Some(b), Some(e)) = (req.begin_time, req.end_time) {
        if b > 0 && e > 0 && b >= e {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, "beginTime >= endTime");
        }
    }
    let cat = parse_category_param(req.category.as_ref());
    if let Some(ref c) = cat {
        if !is_known_mock_category(c) {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid category");
        }
    }

    let is_rolling = req
        .source_provider
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("Rolling"))
        .unwrap_or(true);

    let mut total_count = 0_usize;
    if is_rolling {
        let rolling_cnt = repo
            .count_rolling_case_index(
                bound.workspace_id,
                &RollingCaseQuery {
                    service_name: Some(service_name.as_str().to_string()),
                    category: cat.clone(),
                    operation_name: req.operation_name.clone(),
                    begin_time: req.begin_time,
                    end_time: req.end_time,
                    tags: req.tags.clone(),
                    ..Default::default()
                },
            )
            .await
            .unwrap_or(0) as usize;
        total_count += rolling_cnt;

        if cat.is_none()
            || cat
                .as_deref()
                .and_then(lookup_mock_category)
                .is_some_and(|c| !c.entry_point)
        {
            for (c_name, op_name, cnt) in crate::otlp_bridge::query_lake_mocker_ops(
                &state,
                &bound,
                service_name.as_str(),
                req.begin_time,
                req.end_time,
            )
            .await
            {
                if lookup_mock_category(&c_name).is_some_and(|c| c.entry_point) {
                    continue;
                }
                if cat
                    .as_deref()
                    .is_some_and(|want| !want.eq_ignore_ascii_case(&c_name))
                {
                    continue;
                }
                if req
                    .operation_name
                    .as_deref()
                    .is_some_and(|want| want != op_name)
                {
                    continue;
                }
                total_count += cnt;
            }
        }
    }

    if !is_rolling || (req.source_provider.is_none() && total_count == 0) {
        let rows = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    provider: req.source_provider,
                    service_name: Some(service_name.as_str().to_string()),
                    category: cat,
                    operation_name: req.operation_name,
                    begin_time: req.begin_time,
                    end_time: req.end_time,
                    limit: 5000,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        total_count += rows.len();
    }

    let mut fields = serde_json::Map::new();
    fields.insert("count".to_string(), json!(total_count));
    envelope_flat_ok(fields)
}

async fn count_by_operation_name_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ScheduleReplayQueryBody>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    if let (Some(b), Some(e)) = (req.begin_time, req.end_time) {
        if b > 0 && e > 0 && b >= e {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, "beginTime >= endTime");
        }
    }
    let cat_filter = parse_category_param(req.category.as_ref());
    let is_rolling = req
        .source_provider
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("Rolling"))
        .unwrap_or(true);

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    if is_rolling {
        if let Ok(rolling_ops) = repo
            .count_rolling_ops(
                bound.workspace_id,
                service_name.as_str(),
                req.begin_time,
                req.end_time,
            )
            .await
        {
            for (c, op, cnt) in rolling_ops {
                if cat_filter
                    .as_deref()
                    .is_some_and(|want| !want.eq_ignore_ascii_case(&c))
                {
                    continue;
                }
                *counts.entry(op).or_insert(0) += cnt as usize;
            }
        }
        for (c, op, cnt) in crate::otlp_bridge::query_lake_mocker_ops(
            &state,
            &bound,
            service_name.as_str(),
            req.begin_time,
            req.end_time,
        )
        .await
        {
            if lookup_mock_category(&c).is_some_and(|cat| cat.entry_point) {
                continue;
            }
            if cat_filter
                .as_deref()
                .is_some_and(|want| !want.eq_ignore_ascii_case(&c))
            {
                continue;
            }
            *counts.entry(op).or_insert(0) += cnt;
        }
    }

    if !is_rolling || (req.source_provider.is_none() && counts.is_empty()) {
        let rows = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    provider: req.source_provider,
                    service_name: Some(service_name.as_str().to_string()),
                    category: cat_filter,
                    begin_time: req.begin_time,
                    end_time: req.end_time,
                    limit: 5000,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        for r in rows {
            *counts.entry(r.operation_name).or_insert(0) += 1;
        }
    }

    let mut fields = serde_json::Map::new();
    fields.insert(
        "countMap".to_string(),
        serde_json::to_value(counts).unwrap_or_else(|_| json!({})),
    );
    envelope_flat_ok(fields)
}

fn tags_subset_matches(actual: &Value, expected: Option<&Value>) -> bool {
    let Some(exp_obj) = expected.and_then(Value::as_object) else {
        return true;
    };
    if exp_obj.is_empty() {
        return true;
    }
    let Some(act_obj) = actual.as_object() else {
        return false;
    };
    exp_obj.iter().all(|(k, v)| act_obj.get(k) == Some(v))
}

fn hydrate_pinned_record_payload(mut rec: PinnedMockerRecord) -> Value {
    if let Some(obj) = rec.payload.as_object_mut() {
        obj.insert("tags".to_string(), rec.tags);
    }
    rec.payload
}

async fn query_replay_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ScheduleReplayQueryBody>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    if let Some(ref t) = req.tags {
        if !t.is_null() && !t.is_object() {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, "tags must be a JSON object");
        }
    }

    let page_size = req
        .page_size
        .or(req.max_case_count)
        .unwrap_or(50)
        .clamp(1, 1000);
    let page_idx = req.page_index.unwrap_or(1);
    let offset = if page_idx <= 1 {
        0
    } else {
        (page_idx - 1) * page_size
    };
    let cat_filter = parse_category_param(req.category.as_ref());
    let op_filter = req
        .operation_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let provider_str = req.source_provider.as_deref().map(str::trim);

    let (payloads, total_count) = match provider_str {
        Some(p) if p.eq_ignore_ascii_case("DedupUnion") => {
            let dedup_rows = repo
                .list_pinned_mockers(
                    bound.workspace_id,
                    &PinnedMockerQuery {
                        provider: Some("Dedup".to_string()),
                        service_name: Some(service_name.as_str().to_string()),
                        category: cat_filter.clone(),
                        operation_name: op_filter.clone(),
                        begin_time: req.begin_time,
                        end_time: req.end_time,
                        limit: 2000,
                        ..Default::default()
                    },
                )
                .await
                .unwrap_or_default();
            let rolling_rows = repo
                .list_rolling_case_index(
                    bound.workspace_id,
                    &RollingCaseQuery {
                        service_name: Some(service_name.as_str().to_string()),
                        category: cat_filter,
                        operation_name: op_filter,
                        begin_time: req.begin_time,
                        end_time: req.end_time,
                        tags: req.tags.clone(),
                        limit: 2000,
                        offset: 0,
                        ..Default::default()
                    },
                )
                .await
                .unwrap_or_default();

            let mut seen_traces = BTreeSet::new();
            let mut merged: Vec<(i64, Value)> = Vec::new();
            for d in dedup_rows {
                if !tags_subset_matches(&d.tags, req.tags.as_ref()) {
                    continue;
                }
                seen_traces.insert(d.trace_id.clone());
                let ct = d.creation_time;
                merged.push((ct, hydrate_pinned_record_payload(d)));
            }
            let hydrated_rolling =
                crate::otlp_bridge::hydrate_rolling_entry_points(&state, &bound, &rolling_rows)
                    .await;
            for r_val in hydrated_rolling {
                let tid = r_val
                    .get("traceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if seen_traces.contains(&tid) {
                    continue;
                }
                let ct = r_val
                    .get("creationTime")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                merged.push((ct, r_val));
            }
            merged.sort_by_key(|a| std::cmp::Reverse(a.0));
            let total = merged.len();
            let page: Vec<Value> = merged
                .into_iter()
                .skip(offset)
                .take(page_size)
                .map(|(_, v)| v)
                .collect();
            (page, total)
        }
        Some(p) if !p.eq_ignore_ascii_case("Rolling") => {
            let rows = repo
                .list_pinned_mockers(
                    bound.workspace_id,
                    &PinnedMockerQuery {
                        provider: Some(p.to_string()),
                        service_name: Some(service_name.as_str().to_string()),
                        category: cat_filter,
                        operation_name: op_filter,
                        begin_time: req.begin_time,
                        end_time: req.end_time,
                        limit: 5000,
                        ..Default::default()
                    },
                )
                .await
                .unwrap_or_default();
            let filtered: Vec<Value> = rows
                .into_iter()
                .filter(|r| tags_subset_matches(&r.tags, req.tags.as_ref()))
                .map(hydrate_pinned_record_payload)
                .collect();
            let total = filtered.len();
            let page = filtered.into_iter().skip(offset).take(page_size).collect();
            (page, total)
        }
        _ => {
            let rq = RollingCaseQuery {
                service_name: Some(service_name.as_str().to_string()),
                category: cat_filter.clone(),
                operation_name: op_filter.clone(),
                begin_time: req.begin_time,
                end_time: req.end_time,
                tags: req.tags.clone(),
                limit: page_size,
                offset,
                ..Default::default()
            };
            let total_rolling = repo
                .count_rolling_case_index(bound.workspace_id, &rq)
                .await
                .unwrap_or(0) as usize;
            if total_rolling > 0 || provider_str.is_some() {
                let idx_page = repo
                    .list_rolling_case_index(bound.workspace_id, &rq)
                    .await
                    .unwrap_or_default();
                let hydrated =
                    crate::otlp_bridge::hydrate_rolling_entry_points(&state, &bound, &idx_page)
                        .await;
                (hydrated, total_rolling)
            } else {
                let rows = repo
                    .list_pinned_mockers(
                        bound.workspace_id,
                        &PinnedMockerQuery {
                            service_name: Some(service_name.as_str().to_string()),
                            category: cat_filter,
                            operation_name: op_filter,
                            begin_time: req.begin_time,
                            end_time: req.end_time,
                            limit: 5000,
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap_or_default();
                let filtered: Vec<Value> = rows
                    .into_iter()
                    .filter(|r| tags_subset_matches(&r.tags, req.tags.as_ref()))
                    .map(|r| r.payload)
                    .collect();
                let total = filtered.len();
                let page = filtered.into_iter().skip(offset).take(page_size).collect();
                (page, total)
            }
        }
    };

    let mut fields = serde_json::Map::new();
    fields.insert("records".to_string(), json!(payloads));
    fields.insert("mockerList".to_string(), json!(payloads));
    fields.insert("totalCount".to_string(), json!(total_count));
    envelope_flat_ok(fields)
}

async fn view_record_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ScheduleReplayQueryBody>,
) -> Response {
    view_record_common(&state, &bound, req).await
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ViewRecordGetQuery {
    record_id: Option<String>,
    trace_id: Option<String>,
    #[serde(alias = "categoryType")]
    category: Option<String>,
    src_provider: Option<String>,
    source_provider: Option<String>,
    #[serde(default)]
    from_schedule: bool,
    app_id: Option<String>,
}

async fn view_record_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<ViewRecordGetQuery>,
) -> Response {
    view_record_common(
        &state,
        &bound,
        ScheduleReplayQueryBody {
            app_id: q.app_id.unwrap_or_default(),
            source_provider: q.source_provider.or(q.src_provider),
            category: q.category.map(Value::String),
            trace_id: q.trace_id,
            record_id: q.record_id,
            from_schedule: q.from_schedule,
            ..Default::default()
        },
    )
    .await
}

async fn view_record_common(
    state: &ArexState,
    bound: &BoundWorkspace,
    req: ScheduleReplayQueryBody,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let tid = req
        .trace_id
        .or(req.record_id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let Some(trace_id) = tid else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "traceId is required");
    };
    let svc_opt = Some(req.app_id.trim().to_string()).filter(|s| !s.is_empty());
    let cat_filter = parse_category_param(req.category.as_ref());

    let want_rolling_first = req
        .source_provider
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("Rolling"))
        .unwrap_or(true);

    let mut raw_payloads: Vec<Value> = Vec::new();
    let mut resolved_provider = req
        .source_provider
        .clone()
        .unwrap_or_else(|| "Rolling".to_string());

    if want_rolling_first {
        let rolling = crate::otlp_bridge::load_rolling_mockers_for_trace_for_service(
            state,
            bound,
            &trace_id,
            svc_opt.as_deref(),
        )
        .await;
        if !rolling.is_empty() {
            resolved_provider = "Rolling".to_string();
            raw_payloads = rolling
                .into_iter()
                .filter(|m| match cat_filter.as_deref() {
                    Some(want) => m
                        .get("categoryType")
                        .and_then(|c| c.get("name"))
                        .and_then(Value::as_str)
                        .is_some_and(|n| n.eq_ignore_ascii_case(want)),
                    None => true,
                })
                .collect();
        }
    }

    if raw_payloads.is_empty() {
        let prov_filter = req
            .source_provider
            .as_deref()
            .filter(|p| !p.eq_ignore_ascii_case("Rolling"))
            .map(str::to_string);
        let rows = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    provider: prov_filter,
                    service_name: svc_opt,
                    category: cat_filter,
                    trace_id: Some(trace_id),
                    limit: 1000,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        if let Some(first) = rows.first() {
            resolved_provider = first.provider.clone();
        }
        raw_payloads = rows.into_iter().map(|r| r.payload).collect();
    }

    let mut records = Vec::with_capacity(raw_payloads.len());
    for mut p in raw_payloads {
        if !req.from_schedule {
            if let Some(tr) = p.get_mut("targetRequest").and_then(Value::as_object_mut) {
                tr.insert("body".to_string(), Value::Null);
            }
            if let Some(tr) = p.get_mut("targetResponse").and_then(Value::as_object_mut) {
                tr.insert("body".to_string(), Value::Null);
            }
        }
        records.push(p);
    }

    let mut fields = serde_json::Map::new();
    fields.insert("recordResult".to_string(), json!(records));
    fields.insert("sourceProvider".to_string(), json!(resolved_provider));
    envelope_flat_ok(fields)
}

pub(crate) async fn real_call_result_handler(
    State(state): State<ArexState>,
    auth: AgentOrWorkspaceAuth,
    bytes: Bytes,
) -> Response {
    let body: Value =
        match crate::mocker::decode_zstd_or_plain_bounded(&bytes, MAX_MOCKER_DECOMPRESSED_BYTES)
            .and_then(|raw| Ok(serde_json::from_slice(&raw)?))
        {
            Ok(report) => report,
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        };
    let trace_id = body
        .get("traceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let replay_id = body
        .get("replayId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (Some(tid), Some(rid)) = (trace_id, replay_id) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "traceId and replayId are required",
        );
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some((sess_ws, sess_svc)) = state.sessions.active_session_scope(rid) {
        if sess_ws != auth.workspace_id() || app_id.is_some_and(|a| a != sess_svc) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    // Workspace callers can also import historical audit records. A live outcome must
    // match an ID released by this execution, independent of its transport encoding.
    let bound = state
        .sessions
        .contains_replay_session(auth.workspace_id(), rid);
    if auth.is_agent() && !bound {
        return StatusCode::FORBIDDEN.into_response();
    }
    if state.arex_repo().is_none() || (bound && body.get("targetResponse").is_some()) {
        let report: SpMocker = match serde_json::from_value(body.clone()) {
            Ok(report) => report,
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        };
        if let Err(status) = state.sessions.report_real_call(auth.workspace_id(), report) {
            return status.into_response();
        }
    }
    let Some(repo) = state.arex_repo() else {
        return envelope_ok(true);
    };
    let event_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("rc:{rid}:{s}"))
        .unwrap_or_else(|| format!("rc:{rid}:{}", Uuid::new_v4().simple()));

    match repo
        .insert_replay_audit_event(
            auth.workspace_id(),
            &event_id,
            "real_call_result",
            app_id,
            Some(rid),
            Some(tid),
            &body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct MockTreeQuery {
    app_id: Option<String>,
}

async fn replay_mock_tree_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(replay_id): Path<String>,
    Query(q): Query<MockTreeQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc_opt = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let events = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "real_call_result",
            Some(replay_id.trim()),
            svc_opt,
            1000,
        )
        .await
        .unwrap_or_default();

    let mut nodes_by_span: BTreeMap<String, Value> = BTreeMap::new();
    let mut children_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut span_order: Vec<String> = Vec::new();

    // A persisted receipt and the original release decision share a span.
    // Prefer the receipt body and expose one node for that call.
    let audit = state
        .sessions
        .audit_nodes(bound.workspace_id, replay_id.trim(), svc_opt);
    for (idx, p) in events
        .iter()
        .map(|ev| &ev.payload)
        .chain(audit.iter())
        .enumerate()
    {
        let span_id = p
            .get("spanId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("span-{idx}"));
        if nodes_by_span.contains_key(&span_id) {
            continue;
        }
        let parent_id = p
            .get("parentSpanId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let category = p
            .get("categoryType")
            .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
            .unwrap_or("HttpClient");
        let op = p
            .get("operationName")
            .and_then(Value::as_str)
            .unwrap_or("unknown");

        nodes_by_span.insert(
            span_id.clone(),
            json!({
                "spanId": span_id,
                "parentSpanId": parent_id,
                "category": category,
                "categoryType": category,
                "operationName": op,
                "mode": if p.get("outcome").and_then(Value::as_str).unwrap_or("SKIP_MOCK") == "SKIP_MOCK" { "REAL_CALL" } else { "MOCK" },
                "outcome": p.get("outcome").and_then(Value::as_str).unwrap_or("SKIP_MOCK"),
                "fallbackStrategy": p.get("fallbackStrategy"),
                "targetRequest": p.get("targetRequest").cloned().unwrap_or(Value::Null),
                "targetResponse": p.get("targetResponse").cloned().unwrap_or(Value::Null),
                "children": [],
            }),
        );
        if let Some(pid) = parent_id {
            children_map.entry(pid).or_default().push(span_id.clone());
        }
        span_order.push(span_id);
    }

    fn attach_tree(
        span_id: &str,
        nodes: &BTreeMap<String, Value>,
        children_map: &BTreeMap<String, Vec<String>>,
    ) -> Value {
        let mut node = nodes.get(span_id).cloned().unwrap_or_else(|| json!({}));
        if let Some(kids) = children_map.get(span_id) {
            let child_vals: Vec<Value> = kids
                .iter()
                .map(|cid| attach_tree(cid, nodes, children_map))
                .collect();
            if let Some(obj) = node.as_object_mut() {
                obj.insert("children".to_string(), json!(child_vals));
            }
        }
        node
    }

    let mut roots = Vec::new();
    for sid in &span_order {
        let parent = nodes_by_span
            .get(sid)
            .and_then(|n| n.get("parentSpanId"))
            .and_then(Value::as_str);
        let is_root = match parent {
            None => true,
            Some(pid) => !nodes_by_span.contains_key(pid),
        };
        if is_root {
            roots.push(attach_tree(sid, &nodes_by_span, &children_map));
        }
    }

    envelope_ok(json!({
        "replayId": replay_id,
        "totalSpans": nodes_by_span.len(),
        "roots": roots,
    }))
}

pub(crate) async fn mock_decision_handler(
    State(state): State<ArexState>,
    auth: AgentOrWorkspaceAuth,
    body: Bytes,
) -> Response {
    let mocker: SpMocker = match decode_mocker_request(&body, MAX_MOCKER_DECOMPRESSED_BYTES) {
        Ok(m) => m,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": err.to_string()})),
            )
                .into_response()
        }
    };

    let should_mock = if mocker.replay_id.is_some() || auth.is_agent() {
        match state.sessions.probe(auth.workspace_id(), &mocker) {
            Ok(decision) => decision,
            Err(status) => return status.into_response(),
        }
    } else {
        // A workspace preview has no execution and cannot authorize a real call.
        true
    };
    let payload = json!({
        "shouldMock": should_mock,
        "strategy": if should_mock { "MOCK" } else { "PASSTHROUGH" },
        "operationName": mocker.operation_name,
    });
    let compressed = match encode_zstd_json(&payload) {
        Ok(bytes) => bytes,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error": err.to_string()})),
            )
                .into_response()
        }
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        compressed,
    )
        .into_response()
}

pub(crate) async fn query_mockers_zstd_handler(
    State(state): State<ArexState>,
    auth: AgentOrWorkspaceAuth,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Response {
    let raw_bytes = match crate::mocker::decode_zstd_or_plain_bounded(
        &body,
        crate::mocker::MAX_MOCKER_DECOMPRESSED_BYTES,
    ) {
        Ok(b) => b,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": err.to_string()})),
            )
                .into_response()
        }
    };

    let req_json: Value = match serde_json::from_slice(&raw_bytes) {
        Ok(v) => v,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": err.to_string()})),
            )
                .into_response()
        }
    };

    let trace_id = req_json
        .get("traceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let app_id = req_json
        .get("appId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            headers
                .get("sp-app-id")
                .and_then(|h| h.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
    let req_replay_id = req_json
        .get("replayId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut payloads = if let Some(rid) = req_replay_id {
        match state
            .sessions
            .preload(auth.workspace_id(), rid, &trace_id, app_id.as_deref())
        {
            Ok(stubs) => stubs.into_iter().map(|stub| json!(stub)).collect(),
            Err(status) => return status.into_response(),
        }
    } else if auth.is_agent() {
        return StatusCode::FORBIDDEN.into_response();
    } else if trace_id.is_empty() {
        Vec::new()
    } else {
        let rolling = crate::otlp_bridge::load_rolling_mockers_for_trace_with_context(
            &state,
            &auth.workspace_context(),
            &trace_id,
            app_id.as_deref(),
        )
        .await;
        if rolling.is_empty() {
            let repo = match state.repo_or_envelope() {
                Ok(r) => r,
                Err(resp) => return *resp,
            };
            repo.list_pinned_mockers(
                auth.workspace_id(),
                &PinnedMockerQuery {
                    service_name: app_id,
                    trace_id: Some(trace_id),
                    limit: 500,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default()
            .into_iter()
            .map(hydrate_pinned_record_payload)
            .collect()
        } else {
            rolling
        }
    };
    if let Some(cat_arr) = req_json
        .get("categoryTypes")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        let wanted: Vec<String> = cat_arr
            .iter()
            .filter_map(|v| {
                v.as_str()
                    .or_else(|| v.get("name").and_then(Value::as_str))
                    .map(|s| s.trim().to_ascii_lowercase())
            })
            .filter(|s| !s.is_empty())
            .collect();
        if !wanted.is_empty() {
            payloads.retain(|m| {
                m.get("categoryType")
                    .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
                    .is_some_and(|n| wanted.contains(&n.trim().to_ascii_lowercase()))
            });
        }
    }

    let compressed = encode_zstd_json(&payloads).unwrap_or_default();
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        compressed,
    )
        .into_response()
}

async fn query_mockers_json_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<SpMocker>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: req.app_id,
                trace_id: if req.trace_id.is_empty() {
                    None
                } else {
                    Some(req.trace_id)
                },
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let payloads: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(payloads)
}

async fn record_invalid_case_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Json(body): Json<Value>,
) -> Response {
    invalidate(&state, &auth, &body, "invalid_case").await
}

async fn record_invalid_incomplete_handler(
    State(state): State<ArexState>,
    auth: ReplayCaller,
    Json(body): Json<Value>,
) -> Response {
    invalidate(&state, &auth, &body, "invalid_incomplete_record").await
}

async fn invalidate(state: &ArexState, auth: &ReplayCaller, body: &Value, kind: &str) -> Response {
    // Java CaseManager retries only non-2xx responses, regardless of the envelope.
    let unavailable = || {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            envelope_err(RESPONSE_CODE_EXCEPTION, "recording invalidation failed"),
        )
            .into_response()
    };
    let invalid = |message: &str| {
        (
            StatusCode::BAD_REQUEST,
            envelope_err(RESPONSE_CODE_PARAM_INVALID, message),
        )
            .into_response()
    };
    let Some(repo) = state.arex_repo() else {
        return unavailable();
    };
    let Ok(service) = ServiceName::parse(body["appId"].as_str().unwrap_or_default()) else {
        return invalid("appId is required");
    };
    let trace = body["traceId"].as_str().unwrap_or_default().trim();
    if trace.is_empty() || (!body["segmentId"].is_null() && !body["segmentId"].is_string()) {
        return invalid("expected traceId and optional segmentId");
    }
    let segment = body["segmentId"].as_str().unwrap_or_default().trim();
    match repo
        .invalidate_recording(
            auth.workspace_id,
            service.as_str(),
            trace,
            segment,
            kind,
            body,
        )
        .await
    {
        Ok(()) => envelope_ok(true),
        Err(_) => unavailable(),
    }
}

async fn record_drop_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    record_audit_helper(&state, &bound, "drop_stats", &body).await
}

async fn record_audit_helper(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    body: &Value,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id = format!("{kind}:{}", Uuid::new_v4().simple());
    let app_id = body.get("appId").and_then(Value::as_str);
    let replay_id = body.get("replayId").and_then(Value::as_str);
    let trace_id = body
        .get("traceId")
        .or_else(|| body.get("recordId"))
        .and_then(Value::as_str);
    match repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &id,
            kind,
            app_id,
            replay_id,
            trace_id,
            body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OutboundHttpQuery {
    app_id: Option<String>,
}

const SENSITIVE_HTTP_HEADER_TOKENS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
];

fn is_sensitive_header_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    SENSITIVE_HTTP_HEADER_TOKENS.iter().any(|tok| {
        lower == *tok || lower.ends_with(&format!(".{tok}")) || lower.ends_with(&format!("_{tok}"))
    })
}

fn redact_headers_in_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut clean = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_header_key(k) {
                    clean.insert(k.clone(), json!("[REDACTED]"));
                } else {
                    clean.insert(k.clone(), redact_headers_in_value(v));
                }
            }
            Value::Object(clean)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact_headers_in_value).collect()),
        other => other.clone(),
    }
}

async fn load_lake_trace_spans(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: &str,
) -> Vec<Value> {
    let to_dt = Utc::now() + ChronoDuration::minutes(5);
    let from_dt = to_dt - ChronoDuration::days(30);
    match get_trace(
        State(state.thelake.clone()),
        Some(axum::Extension(bound.workspace_auth.clone())),
        Path(trace_id.to_string()),
        Query(DetailQuery {
            from: Some(from_dt),
            to: Some(to_dt),
            limit: Some(1000),
            cursor: None,
            session_id: None,
        }),
    )
    .await
    {
        Ok(Json(detail)) => detail
            .spans
            .iter()
            .filter_map(|s| serde_json::to_value(s).ok())
            .collect(),
        Err(_) => Vec::new(),
    }
}

async fn trace_outbound_http_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(trace_id): Path<String>,
    Query(query): Query<OutboundHttpQuery>,
) -> Response {
    let filter_app_id = match query.app_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.contains(',') {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(json!({"error": "appId must be a single non-empty identifier"})),
                )
                    .into_response();
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let spans = load_lake_trace_spans(&state, &bound, trace_id.trim()).await;
    let mut recorded_apps = BTreeSet::new();
    let mut server_entry: Option<Value> = None;
    let mut outbound_http: Vec<Value> = Vec::new();

    for raw_span in &spans {
        let span = redact_headers_in_value(raw_span);
        let svc = span
            .get("app_id")
            .and_then(Value::as_str)
            .or_else(|| {
                span.get("resource_attributes")
                    .and_then(Value::as_object)
                    .and_then(|m| m.get("service.name"))
                    .and_then(Value::as_str)
            })
            .unwrap_or_default()
            .trim()
            .to_string();
        if !svc.is_empty() {
            recorded_apps.insert(svc.clone());
        }
        if let Some(ref target_app) = filter_app_id {
            if !svc.is_empty() && &svc != target_app {
                continue;
            }
        }
        let kind = span
            .get("span_kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let attrs = span.get("attributes").and_then(Value::as_object);
        let method = span
            .get("http_request_method")
            .and_then(Value::as_str)
            .or_else(|| {
                attrs
                    .and_then(|m| m.get("http.request.method"))
                    .and_then(Value::as_str)
            });
        let url = attrs
            .and_then(|m| {
                m.get("url.full")
                    .or_else(|| m.get("url.path"))
                    .or_else(|| m.get("http.url"))
            })
            .and_then(Value::as_str)
            .or_else(|| span.get("http_request_path").and_then(Value::as_str));
        let status = span
            .get("http_response_status_code")
            .and_then(Value::as_i64)
            .or_else(|| {
                attrs
                    .and_then(|m| m.get("http.response.status_code"))
                    .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            });

        if kind.eq_ignore_ascii_case("SERVER") && server_entry.is_none() {
            server_entry = Some(json!({
                "spanId": span.get("span_id"),
                "appId": svc,
                "method": method,
                "url": url,
                "statusCode": status,
                "attributes": span.get("attributes").cloned().unwrap_or_else(|| json!({})),
            }));
        } else if kind.eq_ignore_ascii_case("CLIENT") && (method.is_some() || url.is_some()) {
            outbound_http.push(json!({
                "spanId": span.get("span_id"),
                "parentSpanId": span.get("parent_span_id"),
                "appId": svc,
                "method": method.unwrap_or("GET"),
                "url": url.unwrap_or(""),
                "statusCode": status.unwrap_or(200),
                "requestBody": span.get("http_request_body"),
                "responseBody": span.get("http_response_body"),
                "attributes": span.get("attributes").cloned().unwrap_or_else(|| json!({})),
            }));
        }
    }

    let state_str = if server_entry.is_some() {
        "ingested"
    } else {
        "awaiting_server_span"
    };

    (
        StatusCode::OK,
        Json(json!({
            "traceId": trace_id,
            "state": state_str,
            "serverEntry": server_entry,
            "outboundHttp": outbound_http,
            "recordedAppIds": recorded_apps.into_iter().collect::<Vec<_>>(),
        })),
    )
        .into_response()
}

async fn trace_summary_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(trace_id): Path<String>,
) -> Response {
    let spans = load_lake_trace_spans(&state, &bound, trace_id.trim()).await;
    (
        StatusCode::OK,
        Json(json!({
            "traceId": trace_id,
            "spanCount": spans.len(),
            "spans": spans.iter().map(redact_headers_in_value).collect::<Vec<_>>(),
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct FindByAttrRequest {
    app_id: Option<String>,
    key: Option<String>,
    value: Option<String>,
}

async fn trace_find_by_attr_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<FindByAttrRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let mut trace_ids = Vec::new();
    let rolling_rows = repo
        .list_rolling_case_index(
            bound.workspace_id,
            &RollingCaseQuery {
                service_name: req.app_id.clone(),
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    for r in rolling_rows {
        if let (Some(k), Some(v)) = (req.key.as_deref(), req.value.as_deref()) {
            let matched = r
                .tags
                .get(k)
                .and_then(Value::as_str)
                .is_some_and(|tv| tv == v);
            if matched {
                trace_ids.push(r.trace_id);
            }
        } else {
            trace_ids.push(r.trace_id);
        }
    }

    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: req.app_id,
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    for r in rows {
        if let (Some(k), Some(v)) = (req.key.as_deref(), req.value.as_deref()) {
            let matched = r
                .tags
                .get(k)
                .and_then(Value::as_str)
                .map(|tv| tv == v)
                .unwrap_or(false);
            if matched {
                trace_ids.push(r.trace_id);
            }
        } else {
            trace_ids.push(r.trace_id);
        }
    }
    trace_ids.sort();
    trace_ids.dedup();
    (StatusCode::OK, Json(json!(trace_ids))).into_response()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TraceCompletenessQuery {
    trace_id: Option<String>,
    span_id: Option<String>,
    parent_span_id: Option<String>,
    app_id: Option<String>,
}

async fn load_normalized_waterfall_spans(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: &str,
) -> Vec<Value> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let rolling = crate::otlp_bridge::load_rolling_mockers_for_trace(state, bound, trace_id).await;
    if !rolling.is_empty() {
        return rolling
            .into_iter()
            .map(|m| {
                let cat = m
                    .get("categoryType")
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("Servlet");
                json!({
                    "spanId": m.get("spanId").or_else(|| m.get("id")),
                    "parentSpanId": m.get("parentSpanId"),
                    "appId": m.get("appId"),
                    "operationName": m.get("operationName"),
                    "category": cat,
                    "creationTime": m.get("creationTime"),
                    "collectionName": "thelake",
                })
            })
            .collect();
    }

    let lake_spans = load_lake_trace_spans(state, bound, trace_id).await;
    if !lake_spans.is_empty() {
        return lake_spans
            .into_iter()
            .map(|s| {
                let clean = redact_headers_in_value(&s);
                json!({
                    "spanId": clean.get("span_id").or_else(|| clean.get("spanId")),
                    "parentSpanId": clean.get("parent_span_id").or_else(|| clean.get("parentSpanId")),
                    "appId": clean.get("app_id").or_else(|| clean.get("service_name")),
                    "operationName": clean.get("record_operation").or_else(|| clean.get("message_type")),
                    "category": clean.get("record_category"),
                    "attributes": clean.get("attributes"),
                })
            })
            .collect();
    }

    let pinned = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                trace_id: Some(trace_id.to_string()),
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    pinned
        .into_iter()
        .map(|p| {
            json!({
                "spanId": p.span_id.unwrap_or(p.id),
                "parentSpanId": p.parent_span_id,
                "appId": p.service_name.as_str(),
                "operationName": p.operation_name,
                "category": p.category,
                "creationTime": p.creation_time,
            })
        })
        .collect()
}

async fn record_completeness_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<TraceCompletenessQuery>,
) -> Response {
    let Some(tid) = q
        .trace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "traceId is required");
    };
    let spans = load_normalized_waterfall_spans(&state, &bound, tid).await;
    let mut fields = serde_json::Map::new();
    fields.insert("traceId".to_string(), json!(tid));
    fields.insert("complete".to_string(), json!(!spans.is_empty()));
    fields.insert("spanCount".to_string(), json!(spans.len()));
    envelope_flat_ok(fields)
}

async fn storage_trace_summary_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(trace_id): Path<String>,
) -> Response {
    let spans = load_normalized_waterfall_spans(&state, &bound, trace_id.trim()).await;
    let mut fields = serde_json::Map::new();
    fields.insert("traceId".to_string(), json!(trace_id));
    fields.insert("source".to_string(), json!("THELAKE"));
    fields.insert("spanCount".to_string(), json!(spans.len()));
    fields.insert("spans".to_string(), json!(spans));
    fields.insert(
        "completeness".to_string(),
        json!({"complete": true, "missingParents": 0}),
    );
    envelope_flat_ok(fields)
}

async fn storage_trace_children_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(trace_id): Path<String>,
    Query(q): Query<TraceCompletenessQuery>,
) -> Response {
    if q.parent_span_id
        .as_ref()
        .is_some_and(|s| s.trim().is_empty())
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "parentSpanId must not be empty"})),
        )
            .into_response();
    }
    let filter_pid = q
        .parent_span_id
        .as_deref()
        .or(q.span_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let spans = load_normalized_waterfall_spans(&state, &bound, trace_id.trim()).await;
    let children: Vec<Value> = spans
        .into_iter()
        .filter(|s| match filter_pid {
            Some(pid) => s.get("parentSpanId").and_then(Value::as_str) == Some(pid),
            None => true,
        })
        .collect();

    let mut fields = serde_json::Map::new();
    fields.insert("parentSpanId".to_string(), json!(filter_pid));
    fields.insert("children".to_string(), json!(children));
    envelope_flat_ok(fields)
}

async fn storage_span_detail_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<TraceCompletenessQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(span_id) = q
        .span_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "spanId is required"})),
        )
            .into_response();
    };

    let mut found =
        crate::otlp_bridge::query_rolling_mocker_by_span_id(&state, &bound, span_id).await;
    if found.is_none() {
        let pinned = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    service_name: q.app_id.clone(),
                    trace_id: q.trace_id.clone(),
                    limit: 500,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        found = pinned
            .into_iter()
            .find(|r| r.span_id.as_deref() == Some(span_id) || r.id == span_id)
            .map(|r| r.payload);
    }

    if let Some(mut mocker) = found {
        let cat = mocker
            .get("categoryType")
            .and_then(|c| c.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("Servlet")
            .to_string();
        let app_id = mocker
            .get("appId")
            .and_then(Value::as_str)
            .map(str::to_string);
        for (side, field) in [("request", "targetRequest"), ("response", "targetResponse")] {
            let empty_t = json!({});
            let unwrapped = crate::otlp_bridge::unwrap_mocker_body_for_display(
                &cat,
                side,
                mocker.get(field).unwrap_or(&empty_t),
            );
            let masked = crate::otlp_bridge::apply_sensitive_policies_to_text(
                &state,
                bound.workspace_id,
                app_id.as_deref(),
                &unwrapped,
            )
            .await;
            if let Some(t_obj) = mocker.get_mut(field).and_then(Value::as_object_mut) {
                t_obj.insert("body".to_string(), json!(masked));
            }
        }
        if let Some(obj) = mocker.as_object_mut() {
            return envelope_flat_ok(obj.clone());
        }
        return envelope_ok(mocker);
    }

    if q.trace_id.is_some() {
        return envelope_ok(Value::Null);
    }
    (
        StatusCode::NOT_FOUND,
        Json(json!({"error": "span not found"})),
    )
        .into_response()
}
