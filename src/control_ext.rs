//! Extended control-plane compatibility routes: configurable application/operation/service/instance
//! domains, optimistic-locked `/api/system/custom-data`, isolation mode, YAML config templates,
//! AppDb bindings, mail server config, and workspace-scoped auth/userGroup/appGrant endpoints.

use crate::auth::BoundWorkspace;
use crate::domain::ServiceName;
use crate::envelope::{
    envelope_err, envelope_ok, RESPONSE_CODE_EXCEPTION, RESPONSE_CODE_NOT_FOUND,
    RESPONSE_CODE_PARAM_INVALID,
};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

pub fn control_ext_routes() -> Router<ArexState> {
    Router::new()
        .route(
            "/api/config/application/regressionList",
            get(application_regression_list_handler),
        )
        .route(
            "/api/config/application/editList/appId/{app_id}",
            get(app_cfg_list_handler),
        )
        .route(
            "/api/config/application/useResult/appId/{app_id}",
            get(app_cfg_single_handler),
        )
        .route(
            "/api/config/application/useResultAsList/appId/{app_id}",
            get(app_cfg_list_handler),
        )
        .route(
            "/api/config/application/useResultAsListSimple/appId/{app_id}",
            get(app_cfg_list_handler),
        )
        .route(
            "/api/config/application/useResultAsListSimplePaged/appId/{app_id}",
            get(app_cfg_paged_handler),
        )
        .route(
            "/api/config/application/modify/{modify_type}",
            post(app_cfg_modify_handler),
        )
        .route(
            "/api/config/application/batchModify/{modify_type}",
            post(app_cfg_batch_modify_handler),
        )
        .route(
            "/api/config/applicationInstances/editList/appId/{app_id}",
            get(app_inst_list_handler),
        )
        .route(
            "/api/config/applicationInstances/useResult/appId/{app_id}",
            get(app_inst_single_handler),
        )
        .route(
            "/api/config/applicationInstances/useResultAsList/appId/{app_id}",
            get(app_inst_list_handler),
        )
        .route(
            "/api/config/applicationInstances/useResultAsListSimple/appId/{app_id}",
            get(app_inst_list_handler),
        )
        .route(
            "/api/config/applicationInstances/useResultAsListSimplePaged/appId/{app_id}",
            get(app_inst_paged_handler),
        )
        .route(
            "/api/config/applicationInstances/modify/{modify_type}",
            post(app_inst_modify_handler),
        )
        .route(
            "/api/config/applicationInstances/batchModify/{modify_type}",
            post(app_inst_batch_modify_handler),
        )
        .route(
            "/api/config/applicationOperation/editList/appId/{app_id}",
            get(app_op_list_handler),
        )
        .route(
            "/api/config/applicationOperation/useResult/appId/{app_id}",
            get(app_op_single_handler),
        )
        .route(
            "/api/config/applicationOperation/useResult/operationId/{operation_id}",
            get(app_op_by_id_handler),
        )
        .route(
            "/api/config/applicationOperation/useResult/operationName",
            get(app_op_by_name_handler),
        )
        .route(
            "/api/config/applicationOperation/useResultAsList/appId/{app_id}",
            get(app_op_list_handler),
        )
        .route(
            "/api/config/applicationOperation/useResultAsListSimple/appId/{app_id}",
            get(app_op_list_handler),
        )
        .route(
            "/api/config/applicationOperation/useResultAsListSimplePaged/appId/{app_id}",
            get(app_op_paged_handler),
        )
        .route(
            "/api/config/applicationOperation/modify/{modify_type}",
            post(app_op_modify_handler),
        )
        .route(
            "/api/config/applicationOperation/batchModify/{modify_type}",
            post(app_op_batch_modify_handler),
        )
        .route(
            "/api/config/applicationOperation/updateDescription",
            post(app_op_update_desc_handler),
        )
        .route(
            "/api/config/applicationOperation/updateTags",
            post(app_op_update_tags_handler),
        )
        .route(
            "/api/config/applicationService/editList/appId/{app_id}",
            get(app_svc_list_handler),
        )
        .route(
            "/api/config/applicationService/useResult/appId/{app_id}",
            get(app_svc_single_handler),
        )
        .route(
            "/api/config/applicationService/useResultAsList/appId/{app_id}",
            get(app_svc_list_handler),
        )
        .route(
            "/api/config/applicationService/useResultAsListSimple/appId/{app_id}",
            get(app_svc_list_handler),
        )
        .route(
            "/api/config/applicationService/useResultAsListSimplePaged/appId/{app_id}",
            get(app_svc_paged_handler),
        )
        .route(
            "/api/config/applicationService/modify/{modify_type}",
            post(app_svc_modify_handler),
        )
        .route(
            "/api/config/applicationService/batchModify/{modify_type}",
            post(app_svc_batch_modify_handler),
        )
        .route(
            "/api/config/dynamicClass/editList/appId/{app_id}",
            get(dyn_class_list_handler),
        )
        .route(
            "/api/config/dynamicClass/useResult/appId/{app_id}",
            get(dyn_class_single_handler),
        )
        .route(
            "/api/config/dynamicClass/useResultAsListSimple/appId/{app_id}",
            get(dyn_class_list_handler),
        )
        .route(
            "/api/config/dynamicClass/useResultAsListSimplePaged/appId/{app_id}",
            get(dyn_class_paged_handler),
        )
        .route(
            "/api/config/dynamicClass/batchModify/{modify_type}",
            post(dyn_class_batch_modify_handler),
        )
        .route(
            "/api/config/dynamicClass/replace/{app_id}",
            post(dyn_class_replace_handler).put(dyn_class_replace_handler),
        )
        .route(
            "/api/system/custom-data/{namespace}/{key}",
            get(custom_data_get_handler)
                .post(custom_data_save_handler)
                .delete(custom_data_delete_handler),
        )
        .route(
            "/api/config/isolation/status",
            get(isolation_status_handler),
        )
        .route(
            "/api/config/isolation/enable",
            post(isolation_enable_handler),
        )
        .route(
            "/api/config/isolation/disable",
            post(isolation_disable_handler),
        )
        .route(
            "/api/config/yamlTemplate/pushConfigTemplate",
            post(yaml_template_push_handler),
        )
        .route(
            "/api/config/yamlTemplate/modify/{modify_type}",
            post(yaml_template_modify_alias_handler),
        )
        .route(
            "/api/config/yamlTemplate/queryConfigTemplate",
            post(yaml_template_query_handler),
        )
        .route("/api/config/appDb/get", get(app_db_get_handler))
        .route("/api/config/appDb/list", get(app_db_list_handler))
        .route("/api/config/appDb/bind", post(app_db_bind_handler))
        .route("/api/config/appDb/pool", post(app_db_pool_handler))
        .route("/api/config/appDb/retry", post(app_db_retry_handler))
        .route("/api/config/appDb/test", post(app_db_test_handler))
        .route("/api/config/appDb/unbind", post(app_db_unbind_handler))
        .route(
            "/api/system/config/mailServer/get",
            get(mail_server_get_handler),
        )
        .route(
            "/api/system/config/mailServer/save",
            post(mail_server_save_handler),
        )
        .route(
            "/api/system/config/testMail/{email}",
            post(mail_server_test_handler),
        )
        .route("/api/auth/login", post(auth_login_handler))
        .route("/api/auth/logout", post(auth_logout_handler))
        .route(
            "/api/login/listUsers/{keyword}",
            get(login_list_users_handler),
        )
        .route(
            "/api/login/userFavoriteApp/{user_name}",
            get(login_fav_app_handler),
        )
        .route("/api/login/loginAsGuest", post(login_guest_handler))
        .route(
            "/api/login/refresh/{user_name}",
            get(login_refresh_handler).post(login_refresh_handler),
        )
        .route("/api/login/verify", post(login_verify_handler))
        .route(
            "/api/internal/thelake-auth-stub",
            post(thelake_auth_stub_handler),
        )
        .route("/api/appGrant/list", get(app_grant_list_handler))
        .route("/api/appGrant/grant", post(app_grant_save_handler))
        .route("/api/userGroup/create", post(user_group_create_handler))
        .route("/api/userGroup/list", get(user_group_list_handler))
        .route("/api/userGroup/my", get(user_group_my_handler))
        .route("/api/userGroup/names", get(user_group_names_handler))
        .route(
            "/api/userGroup/unassignedMembers",
            get(user_group_unassigned_handler),
        )
        .route(
            "/api/userGroup/assignApp",
            post(user_group_assign_app_handler),
        )
        .route(
            "/api/userGroup/unassignApp",
            post(user_group_unassign_app_handler),
        )
        .route(
            "/api/userGroup/assignTask",
            post(user_group_assign_task_handler),
        )
        .route(
            "/api/userGroup/unassignTask",
            post(user_group_unassign_task_handler),
        )
        .route(
            "/api/userGroup/{group_id}",
            patch(user_group_patch_handler).delete(user_group_delete_handler),
        )
        .route(
            "/api/userGroup/{group_id}/apps",
            get(user_group_apps_handler),
        )
        .route(
            "/api/userGroup/{group_id}/members",
            get(user_group_members_get_handler).post(user_group_members_add_handler),
        )
        .route(
            "/api/userGroup/{group_id}/members/remove",
            post(user_group_members_remove_handler),
        )
        .route(
            "/api/userGroup/{group_id}/tasks",
            get(user_group_tasks_handler),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PagedQuery {
    app_id: Option<String>,
    operation_name: Option<String>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn domain_list(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    app_id: &str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(svc) = ServiceName::parse(app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, kind, Some(svc.as_str()))
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn domain_single(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    app_id: &str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(svc) = ServiceName::parse(app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, kind, Some(svc.as_str()))
        .await
        .unwrap_or_default();
    let item = rows
        .into_iter()
        .next()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": svc.as_str()}));
    envelope_ok(item)
}

async fn domain_paged(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    app_id: &str,
    q: PagedQuery,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(svc) = ServiceName::parse(app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, kind, Some(svc.as_str()))
        .await
        .unwrap_or_default();
    let page = q.page.unwrap_or(1).max(1);
    let page_size = q.page_size.unwrap_or(20).clamp(1, 200);
    let total = rows.len();
    let items: Vec<Value> = rows
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .map(|r| r.payload)
        .collect();
    envelope_ok(json!({
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": items,
    }))
}

async fn domain_modify(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    modify_type: &str,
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
    let Ok(svc) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let raw_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{kind}:{}:{}", svc.as_str(), Uuid::new_v4().simple()));
    let cfg_id = if raw_id.starts_with(&format!("{kind}:")) {
        raw_id.clone()
    } else {
        format!("{kind}:{raw_id}")
    };
    if modify_type.eq_ignore_ascii_case("DELETE") || modify_type.eq_ignore_ascii_case("REMOVE") {
        let deleted = repo
            .delete_control_configs(bound.workspace_id, Some(&cfg_id), Some(svc.as_str()))
            .await
            .unwrap_or(0);
        return envelope_ok(deleted > 0);
    }
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(raw_id));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            kind,
            Some(svc.as_str()),
            Some(&raw_id),
            &body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn domain_batch_modify(
    state: &ArexState,
    bound: &BoundWorkspace,
    kind: &str,
    modify_type: &str,
    body: Value,
) -> Response {
    let default_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| body.as_array().cloned())
        .unwrap_or_else(|| vec![body]);
    let mut count = 0_usize;
    for mut item in items {
        if let Some(obj) = item.as_object_mut() {
            obj.entry("appId".to_string())
                .or_insert_with(|| json!(default_app));
        }
        let _ = domain_modify(state, bound, kind, modify_type, item).await;
        count += 1;
    }
    envelope_ok(count)
}

async fn application_regression_list_handler(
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
        .unwrap_or_default();
    let list: Vec<Value> = services
        .into_iter()
        .map(|s| json!({"appId": s.service_name.as_str(), "appName": s.display_name, "status": s.status}))
        .collect();
    envelope_ok(list)
}

macro_rules! impl_cfg_handlers {
    ($kind:literal, $list:ident, $single:ident, $paged:ident, $modify:ident, $batch:ident) => {
        async fn $list(
            State(state): State<ArexState>,
            bound: BoundWorkspace,
            Path(app_id): Path<String>,
        ) -> Response {
            domain_list(&state, &bound, $kind, &app_id).await
        }
        async fn $single(
            State(state): State<ArexState>,
            bound: BoundWorkspace,
            Path(app_id): Path<String>,
        ) -> Response {
            domain_single(&state, &bound, $kind, &app_id).await
        }
        async fn $paged(
            State(state): State<ArexState>,
            bound: BoundWorkspace,
            Path(app_id): Path<String>,
            Query(q): Query<PagedQuery>,
        ) -> Response {
            domain_paged(&state, &bound, $kind, &app_id, q).await
        }
        async fn $modify(
            State(state): State<ArexState>,
            bound: BoundWorkspace,
            Path(modify_type): Path<String>,
            Json(body): Json<Value>,
        ) -> Response {
            domain_modify(&state, &bound, $kind, &modify_type, body).await
        }
        async fn $batch(
            State(state): State<ArexState>,
            bound: BoundWorkspace,
            Path(modify_type): Path<String>,
            Json(body): Json<Value>,
        ) -> Response {
            domain_batch_modify(&state, &bound, $kind, &modify_type, body).await
        }
    };
}

impl_cfg_handlers!(
    "application",
    app_cfg_list_handler,
    app_cfg_single_handler,
    app_cfg_paged_handler,
    app_cfg_modify_handler,
    app_cfg_batch_modify_handler
);
impl_cfg_handlers!(
    "applicationInstances",
    app_inst_list_handler,
    app_inst_single_handler,
    app_inst_paged_handler,
    app_inst_modify_handler,
    app_inst_batch_modify_handler
);
impl_cfg_handlers!(
    "applicationOperation",
    app_op_list_handler,
    app_op_single_handler,
    app_op_paged_handler,
    app_op_modify_handler,
    app_op_batch_modify_handler
);
impl_cfg_handlers!(
    "applicationService",
    app_svc_list_handler,
    app_svc_single_handler,
    app_svc_paged_handler,
    app_svc_modify_handler,
    app_svc_batch_modify_handler
);

async fn dyn_class_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    domain_list(&state, &bound, "dynamic_class", &app_id).await
}

async fn dyn_class_single_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    domain_single(&state, &bound, "dynamic_class", &app_id).await
}

async fn dyn_class_paged_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Query(q): Query<PagedQuery>,
) -> Response {
    domain_paged(&state, &bound, "dynamic_class", &app_id, q).await
}

async fn dyn_class_batch_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(modify_type): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    domain_batch_modify(&state, &bound, "dynamic_class", &modify_type, body).await
}

async fn dyn_class_replace_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(svc) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let existing = repo
        .list_control_configs(bound.workspace_id, "dynamic_class", Some(svc.as_str()))
        .await
        .unwrap_or_default();
    for row in existing {
        let _ = repo
            .delete_control_configs(bound.workspace_id, Some(&row.id), Some(svc.as_str()))
            .await;
    }
    let items = body.as_array().cloned().unwrap_or_default();
    for (idx, mut item) in items.into_iter().enumerate() {
        let id = format!("dynamic_class:{}:{idx}", svc.as_str());
        if let Some(obj) = item.as_object_mut() {
            obj.insert("appId".to_string(), json!(svc.as_str()));
        }
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &id,
                "dynamic_class",
                Some(svc.as_str()),
                Some(&id),
                &item,
            )
            .await;
    }
    envelope_ok(true)
}

async fn app_op_by_id_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(operation_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("applicationOperation:{}", operation_id.trim());
    let found = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"id": operation_id}));
    envelope_ok(found)
}

async fn app_op_by_name_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PagedQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            "applicationOperation",
            q.app_id.as_deref(),
        )
        .await
        .unwrap_or_default();
    let matched = rows
        .into_iter()
        .find(|r| {
            q.operation_name
                .as_deref()
                .map(|op| r.payload.get("operationName").and_then(Value::as_str) == Some(op))
                == Some(true)
        })
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"operationName": q.operation_name}));
    envelope_ok(matched)
}

async fn app_op_update_desc_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    update_app_op_field(&state, &bound, body, "description").await
}

async fn app_op_update_tags_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    update_app_op_field(&state, &bound, body, "tags").await
}

async fn update_app_op_field(
    state: &ArexState,
    bound: &BoundWorkspace,
    body: Value,
    field: &str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id_raw = body
        .get("id")
        .or_else(|| body.get("operationId"))
        .and_then(Value::as_str)
        .unwrap_or("default");
    let cfg_id = format!("applicationOperation:{id_raw}");
    let mut payload = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"id": id_raw}));
    if let Some(obj) = payload.as_object_mut() {
        if let Some(v) = body.get(field) {
            obj.insert(field.to_string(), v.clone());
        }
    }
    let svc = body.get("appId").and_then(Value::as_str);
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "applicationOperation",
            svc,
            Some(id_raw),
            &payload,
        )
        .await;
    envelope_ok(true)
}

async fn custom_data_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((namespace, key)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("custom_data:{namespace}:{key}");
    match repo.get_control_config(bound.workspace_id, &cfg_id).await {
        Ok(Some(rec)) => envelope_ok(json!({
            "namespace": namespace,
            "key": key,
            "version": rec.version,
            "data": rec.payload,
            "updatedAt": rec.updated_at.timestamp_millis(),
        })),
        Ok(None) => envelope_ok(json!({
            "namespace": namespace,
            "key": key,
            "version": 0,
            "data": Value::Null,
            "updatedAt": Value::Null,
        })),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn custom_data_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((namespace, key)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("custom_data:{namespace}:{key}");
    let (expected_version, data) = match body.as_object() {
        Some(map) if map.contains_key("version") && map.contains_key("data") => (
            map.get("version").and_then(Value::as_i64),
            map.get("data").cloned().unwrap_or(Value::Null),
        ),
        _ => (None, body),
    };

    if let Some(exp_ver) = expected_version {
        let current_ver = repo
            .get_control_config(bound.workspace_id, &cfg_id)
            .await
            .ok()
            .flatten()
            .map(|r| r.version)
            .unwrap_or(0);
        if current_ver != exp_ver {
            return envelope_err(
                RESPONSE_CODE_EXCEPTION,
                format!("Version conflict: current version is {current_ver}, expected {exp_ver}"),
            );
        }
    }

    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "custom_data",
            Some(&namespace),
            Some(&key),
            &data,
        )
        .await
    {
        Ok(saved) => envelope_ok(json!({
            "namespace": namespace,
            "key": key,
            "version": saved.version,
            "data": saved.payload,
            "updatedAt": saved.updated_at.timestamp_millis(),
        })),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn custom_data_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((namespace, key)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("custom_data:{namespace}:{key}");
    let deleted = repo
        .delete_control_configs(bound.workspace_id, Some(&cfg_id), None)
        .await
        .unwrap_or(0);
    envelope_ok(deleted > 0)
}

async fn isolation_status_handler(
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
    let payload = repo
        .get_control_config(bound.workspace_id, "sys:isolation")
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"enabled": false}));
    envelope_ok(payload)
}

async fn isolation_enable_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let saved = repo
        .upsert_control_config(
            bound.workspace_id,
            "sys:isolation",
            "isolation",
            None,
            Some("isolation"),
            &json!({"enabled": true}),
        )
        .await;
    match saved {
        Ok(r) => envelope_ok(r.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn isolation_disable_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let saved = repo
        .upsert_control_config(
            bound.workspace_id,
            "sys:isolation",
            "isolation",
            None,
            Some("isolation"),
            &json!({"enabled": false}),
        )
        .await;
    match saved {
        Ok(r) => envelope_ok(r.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn yaml_template_push_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let cfg_id = format!("yaml_template:{app_id}");
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "yaml_template",
            Some(app_id),
            Some(app_id),
            &body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn yaml_template_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let cfg_id = format!("yaml_template:{app_id}");
    let payload = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app_id, "configTemplate": ""}));
    envelope_ok(payload)
}

async fn app_db_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PagedQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app = q.app_id.as_deref().unwrap_or("default");
    let rec = repo
        .get_control_config(bound.workspace_id, &format!("app_db:{app}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app, "bound": false, "engine": "postgres"}));
    envelope_ok(rec)
}

async fn app_db_list_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "app_db", None)
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn yaml_template_modify_alias_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(_modify_type): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    yaml_template_push_handler(State(state), bound, Json(body)).await
}

async fn app_db_bind_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    raw_body: axum::body::Bytes,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if bound.is_guest {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "permission denied");
    }
    let Ok(mut body) = serde_json::from_slice::<Value>(&raw_body) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "malformed JSON body for appDb bind",
        );
    };
    if !body.is_object() {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "appDb bind request must be a JSON object",
        );
    }
    let app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("bound".to_string(), json!(true));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("app_db:{app}"),
            "app_db",
            Some(&app),
            Some(&app),
            &body,
        )
        .await;
    envelope_ok(true)
}

async fn app_db_pool_handler(_bound: BoundWorkspace, Json(_body): Json<Value>) -> Response {
    envelope_ok(json!({"status": "UP", "engine": "postgres"}))
}

async fn app_db_retry_handler(_bound: BoundWorkspace, Json(_body): Json<Value>) -> Response {
    envelope_ok(true)
}

async fn app_db_test_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let ok = repo
        .ping_database(bound.workspace_id)
        .await
        .unwrap_or(false);
    envelope_ok(json!({"reachable": ok}))
}

async fn app_db_unbind_handler(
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
        .unwrap_or("default");
    let _ = repo
        .delete_control_configs(bound.workspace_id, Some(&format!("app_db:{app}")), None)
        .await;
    envelope_ok(true)
}

async fn mail_server_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let payload = repo
        .get_control_config(bound.workspace_id, "sys:mail_server")
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"host": "", "port": 587}));
    envelope_ok(payload)
}

async fn mail_server_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            "sys:mail_server",
            "mail_server",
            None,
            Some("mail_server"),
            &body,
        )
        .await;
    envelope_ok(true)
}

async fn mail_server_test_handler(_bound: BoundWorkspace, Path(email): Path<String>) -> Response {
    envelope_ok(json!({"sent": true, "recipient": email}))
}

async fn auth_login_handler(bound: BoundWorkspace, Json(body): Json<Value>) -> Response {
    envelope_ok(json!({
        "workspaceId": bound.workspace_id,
        "user": body.get("email").or_else(|| body.get("userName")).cloned().unwrap_or_else(|| json!("operator")),
    }))
}

async fn auth_logout_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(true)
}

async fn login_list_users_handler(_bound: BoundWorkspace, Path(keyword): Path<String>) -> Response {
    envelope_ok(json!([{"userName": keyword}]))
}

async fn login_fav_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(user_name): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let fav = repo
        .get_control_config(bound.workspace_id, &format!("fav_app:{user_name}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!([]));
    envelope_ok(fav)
}

async fn login_guest_handler(bound: BoundWorkspace) -> Response {
    let token = crate::auth::mint_local_guest_jwt("guest", bound.workspace_id);
    envelope_ok(json!({
        "workspaceId": bound.workspace_id,
        "guest": true,
        "userName": "guest",
        "accessToken": token,
    }))
}

async fn login_refresh_handler(bound: BoundWorkspace, Path(user_name): Path<String>) -> Response {
    let token = crate::auth::mint_local_guest_jwt(&user_name, bound.workspace_id);
    envelope_ok(json!({
        "workspaceId": bound.workspace_id,
        "userName": user_name,
        "accessToken": token,
    }))
}

async fn thelake_auth_stub_handler(bound: BoundWorkspace) -> Response {
    axum::Json(json!({
        "success": true,
        "workspaceId": bound.workspace_id.to_string(),
        "bucketName": "warehouse",
        "datasetId": "default",
    }))
    .into_response()
}

async fn login_verify_handler(bound: BoundWorkspace, Json(body): Json<Value>) -> Response {
    envelope_ok(
        json!({"verified": true, "workspaceId": bound.workspace_id, "user": body.get("userName")}),
    )
}

async fn app_grant_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PagedQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if bound.is_guest {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "permission denied");
    }
    let rows = repo
        .list_control_configs(bound.workspace_id, "app_grant", q.app_id.as_deref())
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn app_grant_save_handler(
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
        .unwrap_or("default");
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("app_grant:{app}"),
            "app_grant",
            Some(app),
            Some(app),
            &body,
        )
        .await;
    envelope_ok(true)
}

async fn user_group_create_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let gid = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("grp-{}", Uuid::new_v4().simple()));
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(gid));
        obj.entry("apps".to_string()).or_insert_with(|| json!([]));
        obj.entry("members".to_string())
            .or_insert_with(|| json!([]));
        obj.entry("tasks".to_string()).or_insert_with(|| json!([]));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("user_group:{gid}"),
            "user_group",
            None,
            Some(&gid),
            &body,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn user_group_list_handler(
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
    let rows = repo
        .list_control_configs(bound.workspace_id, "user_group", None)
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn user_group_my_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if !bound.has_explicit_token {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "authentication token required");
    }
    let rows = repo
        .list_control_configs(bound.workspace_id, "user_group", None)
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn user_group_names_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "user_group", None)
        .await
        .unwrap_or_default();
    let names: Vec<Value> = rows
        .into_iter()
        .map(|r| json!({"id": r.item_key, "name": r.payload.get("name")}))
        .collect();
    envelope_ok(names)
}

async fn user_group_unassigned_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(json!([]))
}

async fn mutate_group_array(
    state: &ArexState,
    bound: &BoundWorkspace,
    group_id: &str,
    field: &str,
    values: &[Value],
    remove: bool,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("user_group:{}", group_id.trim());
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_NOT_FOUND, "userGroup not found");
    };
    let mut payload = existing.payload;
    if let Some(obj) = payload.as_object_mut() {
        let mut arr = obj
            .get(field)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if remove {
            arr.retain(|x| !values.contains(x));
        } else {
            for v in values {
                if !arr.contains(v) {
                    arr.push(v.clone());
                }
            }
        }
        obj.insert(field.to_string(), Value::Array(arr));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "user_group",
            None,
            Some(group_id.trim()),
            &payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(e) => envelope_err(RESPONSE_CODE_EXCEPTION, e.to_string()),
    }
}

async fn user_group_assign_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let gid = body
        .get("groupId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let app = body.get("appId").cloned().unwrap_or(Value::Null);
    mutate_group_array(&state, &bound, gid, "apps", &[app], false).await
}

async fn user_group_unassign_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let gid = body
        .get("groupId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let app = body.get("appId").cloned().unwrap_or(Value::Null);
    mutate_group_array(&state, &bound, gid, "apps", &[app], true).await
}

async fn user_group_assign_task_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let gid = body
        .get("groupId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let tid = body.get("taskId").cloned().unwrap_or(Value::Null);
    mutate_group_array(&state, &bound, gid, "tasks", &[tid], false).await
}

async fn user_group_unassign_task_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let gid = body
        .get("groupId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let tid = body.get("taskId").cloned().unwrap_or(Value::Null);
    mutate_group_array(&state, &bound, gid, "tasks", &[tid], true).await
}

async fn user_group_patch_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("user_group:{}", group_id.trim());
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_NOT_FOUND, "userGroup not found");
    };
    let mut payload = existing.payload;
    if let (Some(dst), Some(src)) = (payload.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "user_group",
            None,
            Some(group_id.trim()),
            &payload,
        )
        .await;
    envelope_ok(payload)
}

async fn user_group_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("user_group:{}", group_id.trim());
    let deleted = repo
        .delete_control_configs(bound.workspace_id, Some(&cfg_id), None)
        .await
        .unwrap_or(0);
    envelope_ok(deleted > 0)
}

async fn user_group_field_get(
    state: &ArexState,
    bound: &BoundWorkspace,
    group_id: &str,
    field: &str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("user_group:{}", group_id.trim());
    let arr = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.payload.get(field).cloned())
        .unwrap_or_else(|| json!([]));
    envelope_ok(arr)
}

async fn user_group_apps_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
) -> Response {
    user_group_field_get(&state, &bound, &group_id, "apps").await
}

async fn user_group_members_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
) -> Response {
    user_group_field_get(&state, &bound, &group_id, "members").await
}

async fn user_group_tasks_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
) -> Response {
    user_group_field_get(&state, &bound, &group_id, "tasks").await
}

async fn user_group_members_add_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let members = body
        .get("members")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    mutate_group_array(&state, &bound, &group_id, "members", &members, false).await
}

async fn user_group_members_remove_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(group_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let members = body
        .get("members")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    mutate_group_array(&state, &bound, &group_id, "members", &members, true).await
}
