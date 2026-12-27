//! Control-plane HTTP routes: health, diagnostics, version, agent registration & heartbeat,
//! application registry, dynamic-class & generic config domains, system config, retention,
//! pseudonymization, fallback recording policies, and extraction rules.

use crate::auth::BoundWorkspace;
use crate::domain::ServiceName;
use crate::envelope::{
    envelope_err, envelope_ok, extract_json_path, scalar_or_json_string, RESPONSE_CODE_EXCEPTION,
    RESPONSE_CODE_NOT_FOUND, RESPONSE_CODE_PARAM_INVALID,
};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn control_plane_routes() -> Router<ArexState> {
    Router::new()
        .route("/vi/health", get(vi_health_handler))
        .route("/vi/status", get(vi_status_handler))
        .route("/vi/storage/overview", get(vi_storage_overview_handler))
        .route("/vi/storage/monitor", get(vi_storage_monitor_handler))
        .route("/vi/storage/dropStats", get(vi_storage_drop_stats_handler))
        .route("/api/version", get(api_version_handler))
        .route("/api/config/agent/load", post(agent_load_handler))
        .route(
            "/api/config/agent/replay-sig/jwks",
            get(crate::replay_signature::jwks),
        )
        .route("/api/config/agent/effective", get(agent_effective_handler))
        .route(
            "/api/config/agent/agentStatus",
            post(agent_heartbeat_handler),
        )
        .route(
            "/api/config/agent/filterStats",
            get(agent_filter_stats_handler),
        )
        .route(
            "/api/config/agent/filterStats/page",
            get(agent_filter_stats_page_handler),
        )
        .route("/api/applications/list", get(applications_list_handler))
        .route(
            "/api/applications/create",
            post(applications_create_handler),
        )
        .route(
            "/api/applications/{app_id}/agent-status",
            get(application_agent_status_handler),
        )
        .route(
            "/api/applications/{app_id}/replays/recent",
            get(application_recent_replays_handler),
        )
        .route(
            "/api/applications/{app_id}/replays",
            get(application_replays_handler),
        )
        .route("/api/config/app/add", post(applications_create_handler))
        .route("/api/config/app/modify", post(app_modify_handler))
        .route("/api/config/app/delete", post(app_delete_handler))
        .route(
            "/api/config/dynamicClass/useResultAsList/appId/{app_id}",
            get(dynamic_class_list_handler),
        )
        .route(
            "/api/config/dynamicClass/modify/{modify_type}",
            post(dynamic_class_modify_handler),
        )
        .route(
            "/api/config/{domain_kind}/useResult/appId/{app_id}",
            get(generic_config_single_handler),
        )
        .route(
            "/api/config/{domain_kind}/useResultAsList/appId/{app_id}",
            get(generic_config_list_handler),
        )
        .route(
            "/api/config/{domain_kind}/modify/{modify_type}",
            post(generic_config_modify_handler),
        )
        .route("/api/system/config/save", post(system_config_save_handler))
        .route(
            "/api/system/config/query/{key}",
            get(system_config_query_handler),
        )
        .route("/api/system/config/list", get(system_config_list_handler))
        .route(
            "/api/system/config/delete/{key}",
            delete(system_config_delete_handler).get(system_config_delete_handler),
        )
        .route(
            "/api/config/retention",
            get(retention_get_handler).put(retention_put_handler),
        )
        .route(
            "/api/config/pseudonymize/status",
            get(pseudonymize_status_handler),
        )
        .route(
            "/api/config/pseudonymize/enable",
            post(pseudonymize_enable_handler),
        )
        .route(
            "/api/config/pseudonymize/disable",
            post(pseudonymize_disable_handler),
        )
        .route(
            "/api/recording-policies/apps/{app_id}/fallback",
            get(fallback_recording_get_handler).put(fallback_recording_put_handler),
        )
        .route(
            "/api/applications/{app_id}/extraction-rules",
            get(extraction_rules_get_handler).put(extraction_rules_put_handler),
        )
        .route(
            "/api/extraction-rules/preview",
            post(extraction_rules_preview_handler),
        )
        .route(
            "/api/agent/extraction-rules",
            get(agent_extraction_rules_pull_handler),
        )
}

async fn vi_health_handler() -> Response {
    envelope_ok("welcome to softprobe-storage")
}

async fn vi_status_handler() -> Response {
    envelope_ok(json!({
        "storage": "thelake+postgres",
        "status": "UP",
    }))
}

async fn vi_storage_overview_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let services = repo
        .list_service_registry(bound.workspace_id)
        .await
        .map(|s| s.len())
        .unwrap_or(0);
    envelope_ok(json!({
        "status": "UP",
        "storage": "thelake+postgres",
        "registeredServices": services,
    }))
}

async fn vi_storage_monitor_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match repo.ping_database(bound.workspace_id).await {
        Ok(true) => envelope_ok(json!({
            "postgres": "UP",
            "ducklake": "UP",
        })),
        Ok(false) => envelope_err(RESPONSE_CODE_EXCEPTION, "postgres ping returned empty"),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn vi_storage_drop_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let events = repo
        .list_replay_audit_events(bound.workspace_id, "drop_stats", None, None, 200)
        .await
        .unwrap_or_default();
    let payloads: Vec<Value> = events.into_iter().map(|e| e.payload).collect();
    envelope_ok(json!({
        "items": payloads,
        "total": payloads.len(),
    }))
}

async fn api_version_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "gitCommit": "v2.1",
        "runtime": "softprobe-server",
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AgentLoadRequest {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    record_version: Option<String>,
    #[serde(default)]
    agent_status: Option<String>,
    #[serde(default)]
    system_properties: BTreeMap<String, Value>,
    #[serde(default)]
    extend_field: Value,
    #[serde(default, alias = "mqReplayDrivers")]
    mq_drivers: Value,
}

async fn agent_load_handler(
    State(state): State<ArexState>,
    bound: crate::auth::ReplayCaller,
    Json(req): Json<AgentLoadRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let host = req.host.trim();
    if host.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "host is required");
    }

    let existing_svc = match repo
        .get_service_registry(bound.workspace_id, service_name.as_str())
        .await
    {
        Ok(svc) => svc,
        Err(err) => return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    };
    let svc = match existing_svc {
        Some(found) => found,
        None => {
            match repo
                .upsert_service_registry(
                    bound.workspace_id,
                    &service_name,
                    service_name.as_str(),
                    7,
                    &json!({}),
                )
                .await
            {
                Ok(created) => created,
                Err(err) => return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
            }
        }
    };

    let fallback_cfg = repo
        .get_control_config(
            bound.workspace_id,
            &format!("recording_fallback:{}", service_name.as_str()),
        )
        .await
        .ok()
        .flatten();
    let machine_limit = fallback_cfg
        .as_ref()
        .and_then(|c| c.payload.get("sampling"))
        .and_then(|s| s.get("machineCountLimit"))
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let sample_rate = fallback_cfg
        .as_ref()
        .and_then(|c| c.payload.get("sampling"))
        .and_then(|s| s.get("ratePerHundredSeconds"))
        .and_then(Value::as_i64)
        .unwrap_or(100);

    let current_instances = repo
        .list_agent_instances(bound.workspace_id, service_name.as_str())
        .await
        .unwrap_or_default();

    let already_recording_other = current_instances
        .iter()
        .filter(|inst| {
            inst.host != host
                && inst
                    .extend_field
                    .get("recordingEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
        })
        .count();

    let agent_enabled = match machine_limit {
        Some(0) => false,
        Some(limit) => already_recording_other < limit,
        None => true,
    };

    let mut tags_obj = serde_json::Map::new();
    for (k, v) in &req.system_properties {
        if let Some(tag_key) = k.strip_prefix("sp.tags.") {
            tags_obj.insert(tag_key.to_string(), v.clone());
        }
    }
    let mut ext_obj = req
        .extend_field
        .as_object()
        .cloned()
        .unwrap_or_else(serde_json::Map::new);
    ext_obj.insert("recordingEnabled".to_string(), json!(agent_enabled));

    let mq_arr = if req.mq_drivers.is_array() {
        req.mq_drivers
    } else {
        json!([])
    };
    let status_str = req
        .agent_status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("WORKING");

    if let Err(err) = repo
        .upsert_agent_instance(
            bound.workspace_id,
            &service_name,
            host,
            req.record_version.as_deref(),
            status_str,
            0,
            &Value::Object(tags_obj),
            &Value::Object(ext_obj),
            &json!([]),
            &mq_arr,
            &bound.principal,
        )
        .await
    {
        return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string());
    }

    let dyn_classes = repo
        .list_control_configs(
            bound.workspace_id,
            "dynamic_class",
            Some(service_name.as_str()),
        )
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.payload)
        .collect::<Vec<_>>();

    let mut resp_extend = serde_json::Map::new();
    let Ok(key) = repo.replay_key(bound.workspace_id).await else {
        return envelope_err(
            RESPONSE_CODE_EXCEPTION,
            "replay verification key unavailable",
        );
    };
    key.configure(&mut resp_extend);
    let cpu_mem_cfg = repo
        .get_control_config(bound.workspace_id, "sys:cpu_memory_threshold")
        .await
        .ok()
        .flatten();
    let cpu_thresh = cpu_mem_cfg
        .as_ref()
        .and_then(|c| {
            c.payload
                .get("cpuThreshold")
                .or_else(|| c.payload.get("cpu_threshold"))
        })
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_f64().map(|f| f.to_string()))
        })
        .unwrap_or_else(|| "0.95".to_string());
    let mem_thresh = cpu_mem_cfg
        .as_ref()
        .and_then(|c| {
            c.payload
                .get("memoryThreshold")
                .or_else(|| c.payload.get("memory_threshold"))
        })
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_f64().map(|f| f.to_string()))
        })
        .unwrap_or_else(|| "0.95".to_string());
    resp_extend.insert("cpu_threshold".to_string(), json!(cpu_thresh));
    resp_extend.insert("memory_threshold".to_string(), json!(mem_thresh));

    let target_address = if agent_enabled {
        host.to_string()
    } else {
        format!("{host}(not recording)")
    };

    envelope_ok(json!({
        "agentEnabled": agent_enabled,
        "message": "success",
        "status": svc.status,
        "targetAddress": target_address,
        "extendField": resp_extend,
        "serviceCollectConfiguration": {
            "appId": service_name.as_str(),
            "sampleRate": sample_rate,
            "allowDayOfWeeks": 127,
            "timeMock": true,
            "allowTimeOfDayFrom": "00:00",
            "allowTimeOfDayTo": "23:59",
            "excludeServiceOperationSet": [],
        },
        "dynamicClassConfigurationList": dyn_classes,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AgentEffectiveQuery {
    #[serde(default)]
    app_id: String,
}

async fn agent_effective_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<AgentEffectiveQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&query.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let Some(svc) = repo
        .get_service_registry(bound.workspace_id, service_name.as_str())
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_NOT_FOUND, "application not found");
    };

    let instances = repo
        .list_agent_instances(bound.workspace_id, service_name.as_str())
        .await
        .unwrap_or_default();
    let dyn_classes = repo
        .list_control_configs(
            bound.workspace_id,
            "dynamic_class",
            Some(service_name.as_str()),
        )
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.payload)
        .collect::<Vec<_>>();

    let mut by_env: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for inst in &instances {
        let env_key = serde_json::to_string(&inst.tags).unwrap_or_else(|_| "{}".to_string());
        by_env.entry(env_key).or_default().push(json!({
            "host": inst.host,
            "agentVersion": inst.agent_version,
            "agentStatus": inst.agent_status,
            "lastHeartbeat": inst.last_heartbeat,
        }));
    }
    let environments: Vec<Value> = if by_env.is_empty() {
        Vec::new()
    } else {
        by_env
            .into_iter()
            .map(|(env_json, inst_list)| {
                let tags: Value = serde_json::from_str(&env_json).unwrap_or_else(|_| json!({}));
                json!({
                    "envTags": tags,
                    "instances": inst_list,
                })
            })
            .collect()
    };

    envelope_ok(json!({
        "appId": svc.service_name.as_str(),
        "displayName": svc.display_name,
        "status": svc.status,
        "serviceCollectConfiguration": {
            "appId": svc.service_name.as_str(),
            "sampleRate": 100,
        },
        "dynamicClassConfigurationList": dyn_classes,
        "environments": environments,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AgentHeartbeatRequest {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    agent_status: Option<String>,
    #[serde(default)]
    record_version: Option<String>,
    #[serde(default)]
    filter_stats: Value,
    #[serde(default)]
    mq_replay_drivers: Vec<String>,
}

async fn agent_heartbeat_handler(
    State(state): State<ArexState>,
    bound: crate::auth::ReplayCaller,
    headers: HeaderMap,
    Json(req): Json<AgentHeartbeatRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&req.app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "appId is required"})),
        )
            .into_response();
    };
    let host = req.host.trim();
    if host.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "host is required"})),
        )
            .into_response();
    }

    let status_str = req
        .agent_status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("WORKING");

    if status_str.eq_ignore_ascii_case("SHUTDOWN") {
        let _ = repo
            .delete_agent_instances(bound.workspace_id, service_name.as_str(), Some(host))
            .await;
        let last_mod = Utc::now().to_rfc2822();
        let mut resp = envelope_ok(json!({"shutdown": true}));
        if let Ok(hv) = last_mod.parse() {
            resp.headers_mut().insert(header::LAST_MODIFIED, hv);
        }
        return resp;
    }

    let config_ts = latest_service_config_timestamp(&state, &bound, service_name.as_str()).await;
    let last_mod_str = config_ts.to_rfc2822();

    let fs_val = if req.filter_stats.is_array() {
        req.filter_stats
    } else {
        json!([])
    };

    if let Err(err) = repo
        .upsert_agent_instance(
            bound.workspace_id,
            &service_name,
            host,
            req.record_version.as_deref(),
            status_str,
            0,
            &json!({}),
            &json!({}),
            &fs_val,
            &json!(req.mq_replay_drivers),
            &bound.principal,
        )
        .await
    {
        return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string());
    }

    let pending = state
        .agent_dispatch
        .pending(&bound, service_name.as_str(), host);
    let add_pending = |mut response: Response| {
        if pending {
            response.headers_mut().insert(
                "x-sp-mq-replay-pending",
                axum::http::HeaderValue::from_static("1"),
            );
        }
        response
    };
    if let Some(ims) = headers
        .get(header::IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        let not_modified = if ims == last_mod_str {
            true
        } else if let Ok(parsed_ims) = DateTime::parse_from_rfc2822(ims) {
            config_ts.timestamp() <= parsed_ims.timestamp()
        } else {
            false
        };
        if not_modified {
            let mut resp = StatusCode::NOT_MODIFIED.into_response();
            if let Ok(hv) = last_mod_str.parse() {
                resp.headers_mut().insert(header::LAST_MODIFIED, hv);
            }
            return add_pending(resp);
        }
    }

    let mut resp = envelope_ok(json!({
        "appId": service_name.as_str(),
        "host": host,
        "agentStatus": status_str,
    }));
    if let Ok(hv) = last_mod_str.parse() {
        resp.headers_mut().insert(header::LAST_MODIFIED, hv);
    }
    add_pending(resp)
}

async fn latest_service_config_timestamp(
    state: &ArexState,
    bound: &crate::auth::ReplayCaller,
    service_name: &str,
) -> DateTime<Utc> {
    let Some(repo) = state.arex_repo() else {
        return Utc::now();
    };
    let mut latest = repo
        .get_service_registry(bound.workspace_id, service_name)
        .await
        .ok()
        .flatten()
        .map(|s| s.updated_at)
        .unwrap_or_else(Utc::now);

    for kind in [
        "dynamic_class",
        "recording_fallback",
        "extraction_rules",
        "service_collect",
    ] {
        if let Ok(rows) = repo
            .list_control_configs(bound.workspace_id, kind, Some(service_name))
            .await
        {
            for r in rows {
                if r.updated_at > latest {
                    latest = r.updated_at;
                }
            }
        }
    }
    if let Ok(Some(sys_row)) = repo
        .get_control_config(bound.workspace_id, "sys:cpu_memory_threshold")
        .await
    {
        if sys_row.updated_at > latest {
            latest = sys_row.updated_at;
        }
    }
    latest
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct FilterStatsQuery {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    path_keyword: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    page: Option<usize>,
    #[serde(default)]
    page_size: Option<usize>,
}

async fn collect_filter_stats(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: &str,
    host: Option<&str>,
) -> Vec<Value> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let instances = repo
        .list_agent_instances(bound.workspace_id, app_id)
        .await
        .unwrap_or_default();
    let mut items = Vec::new();
    for inst in instances {
        if let Some(h) = host.map(str::trim).filter(|s| !s.is_empty()) {
            if inst.host != h {
                continue;
            }
        }
        if let Some(arr) = inst.filter_stats.as_array() {
            items.extend(arr.iter().cloned());
        }
    }
    items
}

async fn agent_filter_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<FilterStatsQuery>,
) -> Response {
    let Ok(service_name) = ServiceName::parse(&query.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let items =
        collect_filter_stats(&state, &bound, service_name.as_str(), query.host.as_deref()).await;
    envelope_ok(json!({
        "appId": service_name.as_str(),
        "host": query.host,
        "filterStats": items,
    }))
}

async fn agent_filter_stats_page_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<FilterStatsQuery>,
) -> Response {
    let Ok(service_name) = ServiceName::parse(&query.app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let all =
        collect_filter_stats(&state, &bound, service_name.as_str(), query.host.as_deref()).await;
    let kw = query
        .path_keyword
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let reason = query
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let filtered: Vec<Value> = all
        .into_iter()
        .filter(|item| {
            if let Some(ref k) = kw {
                let p = item
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if !p.contains(k) {
                    return false;
                }
            }
            if let Some(r) = reason {
                let ir = item
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !ir.eq_ignore_ascii_case(r) {
                    return false;
                }
            }
            true
        })
        .collect();

    let total = filtered.len();
    let page = query.page.unwrap_or(1).max(1);
    let page_size = query.page_size.unwrap_or(20).clamp(1, 500);
    let start = (page - 1).saturating_mul(page_size);
    let slice: Vec<Value> = filtered.into_iter().skip(start).take(page_size).collect();

    envelope_ok(json!({
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": slice,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppCreateRequest {
    app_id: Option<String>,
    app_name: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

async fn applications_create_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<AppCreateRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_id = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            req.app_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let Some(raw) = raw_id else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appName or appId is required");
    };
    let Ok(service_name) = ServiceName::parse(raw) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "invalid application identifier",
        );
    };
    let display = req
        .app_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| service_name.as_str());

    let meta = json!({
        "description": req.description.unwrap_or_default(),
    });
    match repo
        .upsert_service_registry(bound.workspace_id, &service_name, display, 7, &meta)
        .await
    {
        Ok(saved) => envelope_ok(json!({
            "appId": saved.service_name.as_str(),
            "appName": saved.display_name,
            "status": saved.status,
            "agentStatus": "never",
        })),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn app_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_id = body
        .get("appId")
        .and_then(Value::as_str)
        .or_else(|| body.get("appName").and_then(Value::as_str))
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let display = body
        .get("appName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| service_name.as_str());
    let status = body.get("status").and_then(Value::as_i64).unwrap_or(7) as i32;
    match repo
        .upsert_service_registry(bound.workspace_id, &service_name, display, status, &body)
        .await
    {
        Ok(saved) => envelope_ok(json!({
            "appId": saved.service_name.as_str(),
            "appName": saved.display_name,
            "status": saved.status,
        })),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn app_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_id = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let svc = service_name.as_str();
    let _ = repo
        .delete_agent_instances(bound.workspace_id, svc, None)
        .await;
    let _ = repo
        .delete_control_configs(bound.workspace_id, None, Some(svc))
        .await;
    let _ = repo
        .delete_pinned_mockers(bound.workspace_id, None, Some(svc), None, None, None, None)
        .await;
    match repo.delete_service_registry(bound.workspace_id, svc).await {
        Ok(deleted) => envelope_ok(deleted),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn applications_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let services = match repo.list_service_registry(bound.workspace_id).await {
        Ok(list) => list,
        Err(err) => return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    };
    let mut out = Vec::with_capacity(services.len());
    for svc in services {
        let instances = repo
            .list_agent_instances(bound.workspace_id, svc.service_name.as_str())
            .await
            .unwrap_or_default();
        let agent_status = compute_agent_status(&instances);
        out.push(json!({
            "appId": svc.service_name.as_str(),
            "appName": svc.display_name,
            "status": svc.status,
            "agentStatus": agent_status,
            "instanceCount": instances.len(),
            "updatedAt": svc.updated_at,
        }));
    }
    envelope_ok(out)
}

fn compute_agent_status(instances: &[crate::repo_control::AgentInstanceRecord]) -> &'static str {
    if instances.is_empty() {
        "never"
    } else if instances
        .iter()
        .any(|i| i.agent_status.eq_ignore_ascii_case("WORKING"))
    {
        "active"
    } else {
        "offline"
    }
}

async fn application_agent_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let instances = repo
        .list_agent_instances(bound.workspace_id, service_name.as_str())
        .await
        .unwrap_or_default();
    let status = compute_agent_status(&instances);
    envelope_ok(json!({
        "appId": service_name.as_str(),
        "status": status,
        "instanceCount": instances.len(),
        "instances": instances,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppReplaysQuery {
    limit: Option<usize>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn application_recent_replays_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Query(query): Query<AppReplaysQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let plans = repo
        .list_replay_plans(
            bound.workspace_id,
            Some(&service_name),
            query.limit.unwrap_or(10),
        )
        .await
        .unwrap_or_default();
    envelope_ok(plans)
}

async fn application_replays_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Query(query): Query<AppReplaysQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let page = query.page.unwrap_or(1).max(1);
    let page_size = query.page_size.unwrap_or(20).clamp(1, 200);
    let all = repo
        .list_replay_plans(bound.workspace_id, Some(&service_name), 500)
        .await
        .unwrap_or_default();
    let total = all.len();
    let items: Vec<_> = all
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .collect();
    envelope_ok(json!({
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": items,
    }))
}

async fn dynamic_class_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            "dynamic_class",
            Some(service_name.as_str()),
        )
        .await
        .unwrap_or_default();
    let list: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(list)
}

async fn dynamic_class_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(modify_type): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    modify_config_domain_item(&state, &bound, "dynamic_class", &modify_type, &mut body).await
}

async fn generic_config_single_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((domain_kind, app_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            &domain_kind,
            Some(service_name.as_str()),
        )
        .await
        .unwrap_or_default();
    let single = rows
        .into_iter()
        .next()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": service_name.as_str()}));
    envelope_ok(single)
}

async fn generic_config_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((domain_kind, app_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            &domain_kind,
            Some(service_name.as_str()),
        )
        .await
        .unwrap_or_default();
    let items: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(items)
}

async fn generic_config_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((domain_kind, modify_type)): Path<(String, String)>,
    Json(mut body): Json<Value>,
) -> Response {
    modify_config_domain_item(&state, &bound, &domain_kind, &modify_type, &mut body).await
}

async fn modify_config_domain_item(
    state: &ArexState,
    bound: &BoundWorkspace,
    domain_kind: &str,
    modify_type: &str,
    body: &mut Value,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };

    let item_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let cls = body
                .get("fullClassName")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let method = body
                .get("methodName")
                .and_then(Value::as_str)
                .unwrap_or("default");
            format!("{domain_kind}:{}:{cls}:{method}", service_name.as_str())
        });

    if matches!(domain_kind, "pseudonymize" | "sensitive_policy")
        || item_id == "sys:pseudonymize"
        || item_id.starts_with("sensitive_policy:")
    {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "use the sensitive policy and pseudonymization APIs",
        );
    }

    if modify_type.eq_ignore_ascii_case("DELETE") || modify_type.eq_ignore_ascii_case("REMOVE") {
        let deleted = repo
            .delete_control_configs(
                bound.workspace_id,
                Some(&item_id),
                Some(service_name.as_str()),
            )
            .await
            .unwrap_or(0);
        return envelope_ok(deleted > 0);
    }

    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(item_id));
    }

    match repo
        .upsert_control_config(
            bound.workspace_id,
            &item_id,
            domain_kind,
            Some(service_name.as_str()),
            Some(&item_id),
            body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn system_config_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let effective = body
        .get("systemConfig")
        .filter(|v| v.is_object())
        .unwrap_or(&body);
    let Some(key) = effective
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "key is required");
    };
    if key.trim() == "pseudonymize" {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "use the pseudonymization API");
    }
    let id = format!("sys:{key}");
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "system_config",
            None,
            Some(key),
            effective,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn system_config_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(key): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id = format!("sys:{}", key.trim());
    match repo.get_control_config(bound.workspace_id, &id).await {
        Ok(Some(found)) => envelope_ok(found.payload),
        Ok(None) => envelope_err(RESPONSE_CODE_NOT_FOUND, "system config not found"),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn system_config_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "system_config", None)
        .await
        .unwrap_or_default();
    let items: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(items)
}

async fn system_config_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(key): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if key.trim() == "pseudonymize" {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "use the pseudonymization API");
    }
    let id = format!("sys:{}", key.trim());
    let deleted = repo
        .delete_control_configs(bound.workspace_id, Some(&id), None)
        .await
        .unwrap_or(0);
    envelope_ok(deleted > 0)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetentionConfigRequest {
    recording_days: i64,
    #[serde(default = "default_log_days")]
    log_days: i64,
    #[serde(default = "default_replay_days")]
    replay_days: i64,
}

fn default_log_days() -> i64 {
    7
}

fn default_replay_days() -> i64 {
    30
}

async fn retention_get_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if bound.is_guest {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "permission denied");
    }
    let payload = repo
        .get_control_config(bound.workspace_id, "sys:retention")
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"recordingDays": 7, "logDays": 7, "replayDays": 30}));
    envelope_ok(payload)
}

async fn retention_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<RetentionConfigRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if bound.is_guest {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "permission denied");
    }
    if !(1..=3650).contains(&req.recording_days)
        || !(1..=3650).contains(&req.log_days)
        || !(1..=3650).contains(&req.replay_days)
    {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "retention days must be between 1 and 3650",
        );
    }
    let payload = json!({
        "recordingDays": req.recording_days,
        "logDays": req.log_days,
        "replayDays": req.replay_days,
    });
    match repo
        .upsert_control_config(
            bound.workspace_id,
            "sys:retention",
            "retention",
            None,
            Some("retention"),
            &payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn pseudonymize_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if bound.is_guest {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "permission denied");
    }
    match repo
        .get_control_config(bound.workspace_id, "sys:pseudonymize")
        .await
    {
        Ok(Some(cfg)) => envelope_ok(cfg.payload),
        Ok(None) => envelope_ok(json!({"enabled":false})),
        Err(_) => envelope_err(
            RESPONSE_CODE_EXCEPTION,
            "pseudonymization status unavailable",
        ),
    }
}

async fn pseudonymize_enable_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    set_pseudonymize(&state, &bound, true).await
}

async fn pseudonymize_disable_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    set_pseudonymize(&state, &bound, false).await
}

async fn set_pseudonymize(state: &ArexState, bound: &BoundWorkspace, enabled: bool) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if enabled {
        let material = rand::random::<[u8; 32]>();
        if sqlx::query(crate::sql::INSERT_RECORDING_PSEUDONYM_KEY)
            .bind(bound.workspace_id.as_uuid())
            .bind(material.as_slice())
            .execute(repo.pool())
            .await
            .is_err()
        {
            return envelope_err(RESPONSE_CODE_EXCEPTION, "pseudonymization key unavailable");
        }
    }
    let payload = json!({"enabled": enabled});
    match repo
        .upsert_control_config(
            bound.workspace_id,
            "sys:pseudonymize",
            "pseudonymize",
            None,
            Some("pseudonymize"),
            &payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn fallback_recording_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid appId"})),
        )
            .into_response();
    };
    let id = format!("recording_fallback:{}", service_name.as_str());
    let payload = repo
        .get_control_config(bound.workspace_id, &id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| {
            json!({
                "id": id,
                "appId": service_name.as_str(),
                "sampling": {
                    "ratePerHundredSeconds": 100,
                    "machineCountLimit": 0
                }
            })
        });
    (StatusCode::OK, Json(payload)).into_response()
}

async fn fallback_recording_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(mut payload): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid appId"})),
        )
            .into_response();
    };
    let id = format!("recording_fallback:{}", service_name.as_str());
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("id".to_string(), json!(id));
        obj.insert("appId".to_string(), json!(service_name.as_str()));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "recording_fallback",
            Some(service_name.as_str()),
            Some(service_name.as_str()),
            &payload,
        )
        .await
    {
        Ok(saved) => (StatusCode::OK, Json(saved.payload)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": err.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtractionRuleSpec {
    name: String,
    source: String,
    expression: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtractionRulesBody {
    #[serde(default)]
    rules: Vec<ExtractionRuleSpec>,
}

fn validate_extraction_rules(rules: &[ExtractionRuleSpec]) -> Result<(), String> {
    const SOURCES: &[&str] = &[
        "REQUEST_BODY",
        "RESPONSE_BODY",
        "REQUEST_HEADER",
        "RESPONSE_HEADER",
        "QUERY_PARAM",
        "URL_PATH",
    ];
    for rule in rules {
        if rule.name.trim().is_empty() {
            return Err("extraction rule name must not be empty".to_string());
        }
        if rule.expression.trim().is_empty() {
            return Err("extraction rule expression must not be empty".to_string());
        }
        if !SOURCES
            .iter()
            .any(|s| s.eq_ignore_ascii_case(rule.source.trim()))
        {
            return Err(format!(
                "unsupported extraction rule source: {}",
                rule.source
            ));
        }
    }
    Ok(())
}

async fn extraction_rules_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid appId"})),
        )
            .into_response();
    };
    let id = format!("extraction_rules:{}", service_name.as_str());
    match repo.get_control_config(bound.workspace_id, &id).await {
        Ok(Some(rec)) => (
            StatusCode::OK,
            Json(json!({
                "appId": service_name.as_str(),
                "version": rec.version,
                "rules": rec.payload.get("rules").cloned().unwrap_or_else(|| json!([])),
            })),
        )
            .into_response(),
        Ok(None) => (
            StatusCode::OK,
            Json(json!({
                "appId": service_name.as_str(),
                "version": 0,
                "rules": [],
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": err.to_string()})),
        )
            .into_response(),
    }
}

async fn extraction_rules_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(body): Json<ExtractionRulesBody>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid appId"})),
        )
            .into_response();
    };
    if let Err(msg) = validate_extraction_rules(&body.rules) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error": msg})),
        )
            .into_response();
    }
    let id = format!("extraction_rules:{}", service_name.as_str());
    let payload = json!({
        "rules": body.rules,
    });
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "extraction_rules",
            Some(service_name.as_str()),
            Some(service_name.as_str()),
            &payload,
        )
        .await
    {
        Ok(saved) => (
            StatusCode::OK,
            Json(json!({
                "appId": service_name.as_str(),
                "version": saved.version,
                "rules": saved.payload.get("rules").cloned().unwrap_or_else(|| json!([])),
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": err.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ExtractionPreviewSample {
    request_body: Option<String>,
    response_body: Option<String>,
    #[serde(default)]
    request_headers: BTreeMap<String, String>,
    #[serde(default)]
    response_headers: BTreeMap<String, String>,
    #[serde(default)]
    query_params: BTreeMap<String, String>,
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtractionPreviewRequest {
    rules: Vec<ExtractionRuleSpec>,
    sample: ExtractionPreviewSample,
}

async fn extraction_rules_preview_handler(
    _bound: BoundWorkspace,
    Json(req): Json<ExtractionPreviewRequest>,
) -> Response {
    if let Err(msg) = validate_extraction_rules(&req.rules) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error": msg})),
        )
            .into_response();
    }
    let req_json = req
        .sample
        .request_body
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let resp_json = req
        .sample
        .response_body
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());

    let mut extracted = serde_json::Map::new();
    let mut errors = serde_json::Map::new();

    for rule in &req.rules {
        let src = rule.source.trim().to_ascii_uppercase();
        let val = match src.as_str() {
            "REQUEST_BODY" => req_json
                .as_ref()
                .and_then(|root| extract_json_path(root, &rule.expression))
                .map(scalar_or_json_string),
            "RESPONSE_BODY" => resp_json
                .as_ref()
                .and_then(|root| extract_json_path(root, &rule.expression))
                .map(scalar_or_json_string),
            "REQUEST_HEADER" => req
                .sample
                .request_headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(rule.expression.trim()))
                .map(|(_, v)| Value::String(v.clone())),
            "RESPONSE_HEADER" => req
                .sample
                .response_headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(rule.expression.trim()))
                .map(|(_, v)| Value::String(v.clone())),
            "QUERY_PARAM" => req
                .sample
                .query_params
                .get(rule.expression.trim())
                .map(|v| Value::String(v.clone())),
            "URL_PATH" => req.sample.path.clone().map(Value::String),
            _ => None,
        };
        if let Some(v) = val {
            extracted.insert(rule.name.clone(), v);
        } else {
            errors.insert(rule.name.clone(), json!("no match"));
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "extracted": extracted,
            "errors": errors,
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AgentExtractionPullQuery {
    #[serde(default)]
    app_id: String,
    #[serde(default = "default_since_neg_one")]
    since: i64,
}

fn default_since_neg_one() -> i64 {
    -1
}

async fn agent_extraction_rules_pull_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<AgentExtractionPullQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&query.app_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "appId is required"})),
        )
            .into_response();
    };
    let id = format!("extraction_rules:{}", service_name.as_str());
    let found = match repo.get_control_config(bound.workspace_id, &id).await {
        Ok(rec) => rec,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error": err.to_string()})),
            )
                .into_response()
        }
    };
    let Some(rec) = found else {
        return StatusCode::NO_CONTENT.into_response();
    };
    if rec.version <= query.since {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    let rules = rec
        .payload
        .get("rules")
        .cloned()
        .unwrap_or_else(|| json!([]));
    (
        StatusCode::OK,
        Json(json!({
            "appId": service_name.as_str(),
            "version": rec.version,
            "extractionRuleVersion": rec.version,
            "rules": rules,
            "extractionRules": rules,
        })),
    )
        .into_response()
}
