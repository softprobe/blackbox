//! 4-kind YAML policy engine (`CompareRulePolicy`, `MockPolicy`, `RecordingPolicy`,
//! `SensitivePolicy`), comparison summary endpoints, and `POST /api/collection/compareMsg`.

use crate::auth::BoundWorkspace;
use crate::cel_eval::validate_diff_filter_expression;
use crate::compare::{compare_messages_with_rules, AdvancedCompareRules};
use crate::envelope::{
    envelope_err, envelope_ok, RESPONSE_CODE_EXCEPTION, RESPONSE_CODE_PARAM_INVALID,
};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, patch, post, put};
use axum::{Json, Router};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

const VALID_MATCH_STRATEGIES: &[&str] = &[
    "STRICT",
    "FUZZY",
    "SEQUENCE",
    "IGNORE_BODY",
    "OPERATION_ONLY",
    "EIGEN",
];

pub fn compare_and_policy_routes() -> Router<ArexState> {
    Router::new()
        .route(
            "/api/compare-rules/policies",
            get(list_compare_policies_handler).post(save_compare_policy_handler),
        )
        .route(
            "/api/compare-rules/policies/{id}",
            get(get_compare_policy_handler).delete(delete_compare_policy_handler),
        )
        .route(
            "/api/compare-rules/policies/{policy_id}/validations",
            post(add_validation_handler),
        )
        .route(
            "/api/compare-rules/policies/{policy_id}/validations/{validation_id}",
            patch(toggle_validation_handler).delete(remove_validation_handler),
        )
        .route(
            "/api/compare-rules/policies/{policy_id}/export",
            get(export_compare_yaml_handler),
        )
        .route("/api/compare-rules/to-yaml", post(compare_to_yaml_handler))
        .route(
            "/api/compare-rules/import",
            post(import_compare_yaml_handler),
        )
        .route(
            "/api/compare-rules/validate",
            post(validate_compare_policy_handler),
        )
        .route(
            "/api/compare-rules/templates",
            get(compare_templates_handler),
        )
        .route(
            "/api/compare-rules/functions",
            get(compare_functions_handler),
        )
        .route(
            "/api/compare-rules/effective",
            get(compare_effective_handler),
        )
        .route("/api/compare-rules/switch", put(compare_switch_handler))
        .route(
            "/api/compare-rules/quick-ignore-field",
            post(quick_ignore_field_handler),
        )
        .route(
            "/api/compare-rules/quick-unignore-field",
            post(quick_unignore_field_handler),
        )
        .route(
            "/api/compare-rules/quick-ignore-field-name",
            post(quick_ignore_field_name_handler),
        )
        .route(
            "/api/compare-rules/quick-unignore-field-name",
            post(quick_unignore_field_name_handler),
        )
        .route(
            "/api/compare-rules/quick-time-tolerance",
            post(quick_time_tolerance_handler),
        )
        .route(
            "/api/compare-rules/invalidate-cache",
            post(invalidate_compare_cache_handler),
        )
        .route(
            "/api/config/comparison/summary/queryByInterfaceId",
            any(summary_by_interface_handler),
        )
        .route(
            "/api/config/comparison/summary/queryByAppId/{app_id}",
            get(summary_by_app_handler),
        )
        .route(
            "/api/config/comparison/summary/queryConfigOfCategory",
            post(summary_by_category_handler),
        )
        .route(
            "/api/config/comparison/summary/queryCompareConfig",
            post(summary_compare_config_handler),
        )
        .route("/api/collection/compareMsg", post(compare_msg_handler))
        .route(
            "/api/mock-policies/policies",
            get(|st, bw, q| list_typed_policies(st, bw, q, "mock_policy"))
                .post(|st, bw, b| save_typed_policy(st, bw, b, "mock_policy", "MockPolicy")),
        )
        .route(
            "/api/mock-policies/policies/{id}",
            get(|st, bw, p| get_typed_policy(st, bw, p, "mock_policy"))
                .delete(|st, bw, p| delete_typed_policy(st, bw, p, "mock_policy")),
        )
        .route(
            "/api/mock-policies/policies/validate",
            post(|bw, b| validate_typed_policy_handler(bw, b, "mock_policy")),
        )
        .route(
            "/api/mock-policies/policies/yaml",
            post(|st, bw, raw| import_typed_policy_yaml(st, bw, raw, "mock_policy", "MockPolicy")),
        )
        .route(
            "/api/mock-policies/policies/{id}/yaml",
            get(|st, bw, p| export_typed_policy_yaml(st, bw, p, "mock_policy")),
        )
        .route(
            "/api/mock-policies/policies/to-yaml",
            post(|bw, b| typed_policy_to_yaml_handler(bw, b, "MockPolicy")),
        )
        .route(
            "/api/recording-policies/policies",
            get(|st, bw, q| list_typed_policies(st, bw, q, "recording_policy")).post(
                |st, bw, b| save_typed_policy(st, bw, b, "recording_policy", "RecordingPolicy"),
            ),
        )
        .route(
            "/api/recording-policies/policies/{id}",
            get(|st, bw, p| get_typed_policy(st, bw, p, "recording_policy"))
                .delete(|st, bw, p| delete_typed_policy(st, bw, p, "recording_policy")),
        )
        .route(
            "/api/recording-policies/policies/validate",
            post(|bw, b| validate_typed_policy_handler(bw, b, "recording_policy")),
        )
        .route(
            "/api/recording-policies/policies/yaml",
            post(|st, bw, raw| {
                import_typed_policy_yaml(st, bw, raw, "recording_policy", "RecordingPolicy")
            }),
        )
        .route(
            "/api/recording-policies/policies/{id}/yaml",
            get(|st, bw, p| export_typed_policy_yaml(st, bw, p, "recording_policy")),
        )
        .route(
            "/api/recording-policies/policies/to-yaml",
            post(|bw, b| typed_policy_to_yaml_handler(bw, b, "RecordingPolicy")),
        )
        .route(
            "/api/sensitive-policies/policies",
            get(|st, bw, q| list_typed_policies(st, bw, q, "sensitive_policy")).post(
                |st, bw, b| save_typed_policy(st, bw, b, "sensitive_policy", "SensitivePolicy"),
            ),
        )
        .route(
            "/api/sensitive-policies/policies/{id}",
            get(|st, bw, p| get_typed_policy(st, bw, p, "sensitive_policy"))
                .delete(|st, bw, p| delete_typed_policy(st, bw, p, "sensitive_policy")),
        )
        .route(
            "/api/sensitive-policies/policies/validate",
            post(|bw, b| validate_typed_policy_handler(bw, b, "sensitive_policy")),
        )
        .route(
            "/api/sensitive-policies/policies/yaml",
            post(|st, bw, raw| {
                import_typed_policy_yaml(st, bw, raw, "sensitive_policy", "SensitivePolicy")
            }),
        )
        .route(
            "/api/sensitive-policies/policies/{id}/yaml",
            get(|st, bw, p| export_typed_policy_yaml(st, bw, p, "sensitive_policy")),
        )
        .route(
            "/api/sensitive-policies/policies/to-yaml",
            post(|bw, b| typed_policy_to_yaml_handler(bw, b, "SensitivePolicy")),
        )
}

async fn validate_typed_policy_handler(
    _bw: BoundWorkspace,
    Json(body): Json<Value>,
    storage_kind: &'static str,
) -> Response {
    let errs = validate_policy_payload(storage_kind, &body);
    envelope_ok(json!({
        "valid": errs.is_empty(),
        "errors": errs,
    }))
}

fn format_policy_yaml(policy: &Value) -> Result<String, serde_yaml::Error> {
    let mut yaml = serde_yaml::to_string(policy)?;
    if policy
        .pointer("/spec/fallback/strategy")
        .and_then(Value::as_str)
        == Some("FAIL")
    {
        yaml = yaml.replace("    strategy: FAIL\n", "    strategy: \"FAIL\"\n");
    }
    if let Some(pid) = policy
        .get("selector")
        .and_then(|s| s.get("planId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let unquoted = format!("  planId: {pid}\n");
        if yaml.contains(&unquoted) {
            yaml = yaml.replacen(&unquoted, &format!("  planId: \"{pid}\"\n"), 1);
        }
    }
    Ok(yaml)
}

async fn typed_policy_to_yaml_handler(
    _bw: BoundWorkspace,
    Json(mut body): Json<Value>,
    yaml_kind_name: &'static str,
) -> Response {
    normalize_policy_envelope(&mut body, yaml_kind_name);
    match format_policy_yaml(&body) {
        Ok(yaml) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/yaml; charset=utf-8")],
            yaml,
        )
            .into_response(),
        Err(err) => envelope_err(RESPONSE_CODE_PARAM_INVALID, err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppFilterQuery {
    app_id: Option<String>,
    operation_name: Option<String>,
    plan_id: Option<String>,
}

fn selector_app_id(policy: &Value) -> Option<String> {
    let sel = policy.get("selector")?;
    if let Some(single) = sel
        .get("appId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(single.to_string());
    }
    if let Some(arr) = sel.get("appIds").and_then(Value::as_array) {
        let non_empty: Vec<&str> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if non_empty.len() == 1 {
            return Some(non_empty[0].to_string());
        }
    }
    None
}

pub(crate) fn policy_matches_app_selector(
    policy: &Value,
    service_col: Option<&str>,
    target: &str,
) -> bool {
    if service_col == Some(target) {
        return true;
    }
    if let Some(sel) = policy.get("selector") {
        if let Some(single) = sel
            .get("appId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return single == target;
        }
        if let Some(arr) = sel.get("appIds").and_then(Value::as_array) {
            let non_empty: Vec<&str> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if !non_empty.is_empty() {
                return non_empty.contains(&target);
            }
        }
    }
    service_col.is_none()
}

fn normalize_policy_envelope(policy: &mut Value, yaml_kind_name: &str) -> String {
    if yaml_kind_name == "MockPolicy" {
        if let Some(fallback) = policy
            .pointer_mut("/spec/fallback")
            .and_then(Value::as_object_mut)
        {
            fallback.remove("defaultResponse");
        }
    }
    let id = policy
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            policy
                .get("metadata")
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| format!("pol-{}", &Uuid::new_v4().simple().to_string()[..12]));

    if let Some(obj) = policy.as_object_mut() {
        obj.insert("id".to_string(), json!(id));
        obj.entry("apiVersion".to_string())
            .or_insert_with(|| json!("softprobe.ai/v1"));
        obj.entry("kind".to_string())
            .or_insert_with(|| json!(yaml_kind_name));
        obj.entry("enabled".to_string())
            .or_insert_with(|| json!(true));
        obj.entry("spec".to_string()).or_insert_with(|| json!({}));
    }
    id
}

fn validate_policy_payload(storage_kind: &str, policy: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    if !policy.is_object() {
        errors.push("policy must be a JSON/YAML object".to_string());
        return errors;
    }
    let spec = policy.get("spec").unwrap_or(&Value::Null);
    match storage_kind {
        "compare_rule_policy" => {
            if let Some(vals) = spec.get("validations").and_then(Value::as_array) {
                for (i, v) in vals.iter().enumerate() {
                    let expr = v
                        .get("expression")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if let Err(err) = validate_diff_filter_expression(expr) {
                        errors.push(format!("validations[{i}]: {err}"));
                    }
                }
            }
            if let Some(op_specs) = spec.get("operationSpecs").and_then(Value::as_array) {
                for os in op_specs {
                    if let Some(vals) = os.get("validations").and_then(Value::as_array) {
                        for (i, v) in vals.iter().enumerate() {
                            let expr = v
                                .get("expression")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            if let Err(err) = validate_diff_filter_expression(expr) {
                                errors.push(format!("operationSpecs.validations[{i}]: {err}"));
                            }
                        }
                    }
                }
            }
        }
        "mock_policy" => {
            if let Some(strategy) = spec.pointer("/fallback/strategy") {
                if strategy != "FAIL" {
                    errors.push(format!(
                        "unsupported fallback {strategy}, only FAIL is allowed"
                    ));
                }
            }
            if let Some(mt) = spec.get("matchTolerance").and_then(Value::as_array) {
                for (i, rule) in mt.iter().enumerate() {
                    if let Some(ms) = rule.get("matchStrategy").and_then(Value::as_str) {
                        if !VALID_MATCH_STRATEGIES.contains(&ms.trim()) {
                            errors
                                .push(format!("matchTolerance[{i}]: invalid matchStrategy `{ms}`"));
                        }
                    }
                }
            }
            for skip_list in [
                spec.get("skipMock").and_then(Value::as_array),
                spec.pointer("/operations/skipMock")
                    .and_then(Value::as_array),
            ]
            .into_iter()
            .flatten()
            {
                for item in skip_list.iter().filter_map(Value::as_str) {
                    let cat_prefix = item.split(':').next().unwrap_or(item).trim();
                    let is_entry = crate::mocker::lookup_mock_category(cat_prefix)
                        .is_some_and(|c| c.entry_point)
                        || cat_prefix.to_ascii_lowercase().ends_with("consumer")
                        || cat_prefix.to_ascii_lowercase().ends_with("provider")
                        || cat_prefix.eq_ignore_ascii_case("Servlet")
                        || cat_prefix.eq_ignore_ascii_case("NettyServer");
                    if is_entry {
                        errors.push(format!(
                            "entry-point category `{cat_prefix}` cannot be released in skipMock"
                        ));
                    }
                }
            }
        }
        "recording_policy" => {
            if let Some(rate) = spec
                .get("sampling")
                .and_then(|s| s.get("ratePerHundredSeconds"))
                .and_then(Value::as_i64)
            {
                if !(0..=10_000).contains(&rate) {
                    errors.push(format!(
                        "sampling.ratePerHundredSeconds out of range: {rate}"
                    ));
                }
            }
        }
        "sensitive_policy" => {
            if let Some(rr) = spec.get("regexRules").and_then(Value::as_array) {
                for (i, r) in rr.iter().enumerate() {
                    if let Some(pat) = r.get("pattern").and_then(Value::as_str) {
                        if let Err(e) = Regex::new(pat) {
                            errors.push(format!("regexRules[{i}]: invalid regex `{pat}`: {e}"));
                        }
                    }
                }
            }
        }
        _ => {}
    }
    errors
}

async fn list_typed_policies(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<AppFilterQuery>,
    storage_kind: &'static str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_filter = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let rows = match repo
        .list_control_configs(bound.workspace_id, storage_kind, None)
        .await
    {
        Ok(r) => r,
        Err(err) => return envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    };
    let items: Vec<Value> = rows
        .into_iter()
        .filter(|r| match app_filter {
            Some(target) => {
                policy_matches_app_selector(&r.payload, r.service_name.as_deref(), target)
            }
            None => true,
        })
        .map(|r| r.payload)
        .collect();
    envelope_ok(items)
}

async fn get_typed_policy(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    storage_kind: &'static str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("{storage_kind}:{}", id.trim());
    match repo.get_control_config(bound.workspace_id, &cfg_id).await {
        Ok(Some(rec)) => envelope_ok(rec.payload),
        Ok(None) => envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            format!("policy not found: {id}"),
        ),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn save_typed_policy(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
    storage_kind: &'static str,
    yaml_kind_name: &'static str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let errs = validate_policy_payload(storage_kind, &body);
    if !errs.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, errs.join("; "));
    }
    let id = normalize_policy_envelope(&mut body, yaml_kind_name);
    let svc = selector_app_id(&body);
    let cfg_id = format!("{storage_kind}:{id}");
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            storage_kind,
            svc.as_deref(),
            Some(&id),
            &body,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn delete_typed_policy(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    storage_kind: &'static str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("{storage_kind}:{}", id.trim());
    match repo
        .delete_control_configs(bound.workspace_id, Some(&cfg_id), None)
        .await
    {
        Ok(n) => envelope_ok(n > 0),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn import_typed_policy_yaml(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    raw_yaml: String,
    storage_kind: &'static str,
    yaml_kind_name: &'static str,
) -> Response {
    let parsed: Value = match serde_yaml::from_str(&raw_yaml) {
        Ok(v) => v,
        Err(err) => {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, format!("invalid YAML: {err}"))
        }
    };
    save_typed_policy(
        State(state),
        bound,
        Json(parsed),
        storage_kind,
        yaml_kind_name,
    )
    .await
}

async fn export_typed_policy_yaml(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    storage_kind: &'static str,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("{storage_kind}:{}", id.trim());
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            format!("policy not found: {id}"),
        );
    };
    match format_policy_yaml(&rec.payload) {
        Ok(yaml) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/yaml; charset=utf-8")],
            yaml,
        )
            .into_response(),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn list_compare_policies_handler(
    st: State<ArexState>,
    bw: BoundWorkspace,
    q: Query<AppFilterQuery>,
) -> Response {
    list_typed_policies(st, bw, q, "compare_rule_policy").await
}

async fn get_compare_policy_handler(
    st: State<ArexState>,
    bw: BoundWorkspace,
    p: Path<String>,
) -> Response {
    get_typed_policy(st, bw, p, "compare_rule_policy").await
}

async fn save_compare_policy_handler(
    st: State<ArexState>,
    bw: BoundWorkspace,
    body: Json<Value>,
) -> Response {
    save_typed_policy(st, bw, body, "compare_rule_policy", "CompareRulePolicy").await
}

async fn delete_compare_policy_handler(
    st: State<ArexState>,
    bw: BoundWorkspace,
    p: Path<String>,
) -> Response {
    delete_typed_policy(st, bw, p, "compare_rule_policy").await
}

async fn validate_compare_policy_handler(_bw: BoundWorkspace, Json(body): Json<Value>) -> Response {
    let errs = validate_policy_payload("compare_rule_policy", &body);
    envelope_ok(json!({
        "valid": errs.is_empty(),
        "errors": errs,
    }))
}

async fn export_compare_yaml_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(policy_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("compare_rule_policy:{}", policy_id.trim());
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            format!("policy not found: {policy_id}"),
        );
    };
    match format_policy_yaml(&rec.payload) {
        Ok(yaml) => envelope_ok(yaml),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn compare_to_yaml_handler(_bw: BoundWorkspace, Json(mut body): Json<Value>) -> Response {
    normalize_policy_envelope(&mut body, "CompareRulePolicy");
    match format_policy_yaml(&body) {
        Ok(yaml) => envelope_ok(yaml),
        Err(err) => envelope_err(RESPONSE_CODE_PARAM_INVALID, err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
struct YamlPayloadDto {
    yaml: Option<String>,
}

async fn import_compare_yaml_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(dto): Json<YamlPayloadDto>,
) -> Response {
    let Some(raw) = dto.yaml.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "yaml is required");
    };
    let parsed: Value = match serde_yaml::from_str(raw) {
        Ok(v) => v,
        Err(err) => {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, format!("invalid YAML: {err}"))
        }
    };
    save_typed_policy(
        State(state),
        bound,
        Json(parsed),
        "compare_rule_policy",
        "CompareRulePolicy",
    )
    .await
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ValidationMutationQuery {
    operation_name: Option<String>,
    enabled: Option<bool>,
}

async fn add_validation_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(policy_id): Path<String>,
    Query(q): Query<ValidationMutationQuery>,
    Json(mut val_rule): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let expr = val_rule
        .get("expression")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if let Err(err) = validate_diff_filter_expression(expr) {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, err);
    }
    if let Some(obj) = val_rule.as_object_mut() {
        obj.entry("id".to_string())
            .or_insert_with(|| json!(format!("val-{}", &Uuid::new_v4().simple().to_string()[..8])));
        obj.entry("enabled".to_string())
            .or_insert_with(|| json!(true));
        obj.entry("action".to_string())
            .or_insert_with(|| json!("DROP"));
    }

    let cfg_id = format!("compare_rule_policy:{}", policy_id.trim());
    let Some(mut rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "policy not found");
    };

    let spec = rec
        .payload
        .as_object_mut()
        .unwrap()
        .entry("spec")
        .or_insert_with(|| json!({}));

    if let Some(op_name) = q
        .operation_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let op_specs = spec
            .as_object_mut()
            .unwrap()
            .entry("operationSpecs")
            .or_insert_with(|| json!([]));
        let arr = op_specs.as_array_mut().unwrap();
        if let Some(existing_op) = arr
            .iter_mut()
            .find(|os| os.get("operationName").and_then(Value::as_str) == Some(op_name))
        {
            existing_op
                .as_object_mut()
                .unwrap()
                .entry("validations")
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .unwrap()
                .push(val_rule);
        } else {
            arr.push(json!({"operationName": op_name, "validations": [val_rule]}));
        }
    } else {
        spec.as_object_mut()
            .unwrap()
            .entry("validations")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .unwrap()
            .push(val_rule);
    }

    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "compare_rule_policy",
            rec.service_name.as_deref(),
            rec.item_key.as_deref(),
            &rec.payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn toggle_validation_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((policy_id, validation_id)): Path<(String, String)>,
    Query(q): Query<ValidationMutationQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let enabled = q.enabled.unwrap_or(true);
    let cfg_id = format!("compare_rule_policy:{}", policy_id.trim());
    let Some(mut rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "policy not found");
    };

    if let Some(vals) = rec
        .payload
        .get_mut("spec")
        .and_then(|s| s.get_mut("validations"))
        .and_then(Value::as_array_mut)
    {
        for v in vals {
            if v.get("id").and_then(Value::as_str) == Some(validation_id.as_str()) {
                if let Some(o) = v.as_object_mut() {
                    o.insert("enabled".to_string(), json!(enabled));
                }
            }
        }
    }

    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "compare_rule_policy",
            rec.service_name.as_deref(),
            rec.item_key.as_deref(),
            &rec.payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn remove_validation_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((policy_id, validation_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("compare_rule_policy:{}", policy_id.trim());
    let Some(mut rec) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "policy not found");
    };

    if let Some(vals) = rec
        .payload
        .get_mut("spec")
        .and_then(|s| s.get_mut("validations"))
        .and_then(Value::as_array_mut)
    {
        vals.retain(|v| v.get("id").and_then(Value::as_str) != Some(validation_id.as_str()));
    }

    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "compare_rule_policy",
            rec.service_name.as_deref(),
            rec.item_key.as_deref(),
            &rec.payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn compare_templates_handler(_bw: BoundWorkspace) -> Response {
    envelope_ok(json!([
        {
            "name": "Ignore UUID fields",
            "expression": "isUUID(left) && isUUID(right)",
            "action": "DROP",
            "enabled": true,
            "message": "Both values are valid UUIDs"
        },
        {
            "name": "Ignore IP addresses",
            "expression": "isIP(left) && isIP(right)",
            "action": "DROP",
            "enabled": true,
            "message": "Both values are IP addresses"
        },
        {
            "name": "Time tolerance (60s)",
            "expression": "isTimestamp(left) && isTimestamp(right) && math.abs(toTimestamp(left) - toTimestamp(right)) <= time_tolerance_ms",
            "action": "DROP",
            "enabled": true,
            "message": "Drop the diff when both values are within tolerance"
        },
        {
            "name": "Ignore field by path",
            "expression": "path == \"data.FIELD_NAME\"",
            "action": "DROP",
            "enabled": true,
            "message": "Replace FIELD_NAME with actual field path"
        }
    ]))
}

async fn compare_functions_handler(_bw: BoundWorkspace) -> Response {
    envelope_ok(json!([
        "isUUID(value) - Check if value is a valid UUID",
        "isIP(value) - Check if value is an IP address",
        "isTimestamp(value) - Check if value looks like a timestamp",
        "toTimestamp(value) - Parse timestamp to epoch millis",
        "toNumber(value) - Parse string to number",
        "movedWithRun(left, right) - Clock-noise drift detector",
        "path - Dotted JSON path",
        "pointer - RFC 6901 JSON Pointer",
        "fieldName - Last path segment",
        "left - Recorded value",
        "right - Replayed value",
        "math.abs(n) - Absolute value"
    ]))
}

async fn compare_effective_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<AppFilterQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let specs =
        load_applicable_compare_specs(&state, &bound, q.app_id.as_deref(), q.plan_id.as_deref())
            .await;
    let compiled = AdvancedCompareRules::from_policy_specs(&specs, q.operation_name.as_deref());

    let own_spec_opt = if let Some(pid) = q
        .plan_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        repo.get_control_config(
            bound.workspace_id,
            &format!("compare_rule_policy:quick-plan-{pid}"),
        )
        .await
        .ok()
        .flatten()
        .and_then(|r| r.payload.get("spec").cloned())
    } else if let Some(aid) = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        repo.get_control_config(
            bound.workspace_id,
            &format!("compare_rule_policy:quick-app-{aid}"),
        )
        .await
        .ok()
        .flatten()
        .and_then(|r| r.payload.get("spec").cloned())
    } else {
        None
    };

    const BUILTIN_SWITCHES: &[(&str, bool)] = &[
        ("ignoreNullEqualsEmpty", false),
        ("ignoreArrayOrder", false),
        ("ignoreNumberType", false),
        ("ignoreTimePrecision", false),
        ("ignoreExtraFields", false),
        ("ignoreCase", false),
    ];

    let rules: Vec<Value> = BUILTIN_SWITCHES
        .iter()
        .map(|(key, default_enabled)| {
            let own_switch = own_spec_opt
                .as_ref()
                .and_then(|s| s.get("switches"))
                .and_then(|sw| sw.get(*key))
                .and_then(Value::as_bool);
            let mut effective = *default_enabled;
            for sp in &specs {
                if let Some(flag) = sp
                    .get("switches")
                    .and_then(|sw| sw.get(*key))
                    .and_then(Value::as_bool)
                {
                    effective = flag;
                }
            }
            if *key == "ignoreNullEqualsEmpty" && compiled.ignore_null_equals_empty {
                effective = true;
            }
            json!({
                "key": key,
                "enabled": own_switch.unwrap_or(effective),
                "ownSwitch": own_switch,
            })
        })
        .collect();

    envelope_ok(json!({
        "appId": q.app_id,
        "operationName": q.operation_name,
        "planId": q.plan_id,
        "rules": rules,
        "excludePaths": compiled.exclude_paths,
        "ignoreFieldNames": compiled.ignore_field_names,
        "unorderedArrayPaths": compiled.unordered_array_paths,
        "ignoreNullEqualsEmpty": compiled.ignore_null_equals_empty,
        "validationsCount": compiled.drop_expressions.len(),
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RuleSwitchBody {
    app_id: Option<String>,
    operation_name: Option<String>,
    plan_id: Option<String>,
    key: String,
    enabled: Option<bool>,
}

async fn compare_switch_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<RuleSwitchBody>,
) -> Response {
    if req.key.trim().is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "key is required");
    }
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let mut pol = get_or_init_quick_policy(&state, &bound, app, req.plan_id.as_deref()).await;
    let switches = pol
        .as_object_mut()
        .unwrap()
        .entry("spec")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .unwrap()
        .entry("switches")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .unwrap();
    match req.enabled {
        Some(flag) => {
            switches.insert(req.key.trim().to_string(), json!(flag));
        }
        None => {
            switches.remove(req.key.trim());
        }
    }
    let _ = save_quick_policy(&state, &bound, app, req.plan_id.as_deref(), &pol).await;
    compare_effective_handler(
        State(state),
        bound,
        Query(AppFilterQuery {
            app_id: req.app_id,
            operation_name: req.operation_name,
            plan_id: req.plan_id,
        }),
    )
    .await
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct QuickActionBody {
    app_id: Option<String>,
    operation_name: Option<String>,
    plan_id: Option<String>,
    field_path: Option<String>,
    field_name: Option<String>,
    #[serde(default)]
    tolerance_ms: i64,
}

async fn get_or_init_quick_policy(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: &str,
    plan_id: Option<&str>,
) -> Value {
    let pol_id = match plan_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => format!("quick-plan-{pid}"),
        None => format!("quick-app-{app_id}"),
    };
    let cfg_id = format!("compare_rule_policy:{pol_id}");
    if let Some(repo) = state.arex_repo() {
        if let Some(existing) = repo
            .get_control_config(bound.workspace_id, &cfg_id)
            .await
            .ok()
            .flatten()
        {
            return existing.payload;
        }
    }
    json!({
        "id": pol_id,
        "apiVersion": "softprobe.ai/v1",
        "kind": "CompareRulePolicy",
        "metadata": {"name": pol_id},
        "selector": {"appId": app_id, "planId": plan_id},
        "enabled": true,
        "spec": {
            "excludePaths": [],
            "ignoreFieldNames": [],
            "timeTolerances": [],
            "validations": []
        }
    })
}

async fn save_quick_policy(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: &str,
    plan_id: Option<&str>,
    pol: &Value,
) -> Result<Value, String> {
    let repo = state.require_arex_repo().map_err(|e| e.to_string())?;
    let pol_id = match plan_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => format!("quick-plan-{pid}"),
        None => format!("quick-app-{app_id}"),
    };
    let cfg_id = format!("compare_rule_policy:{pol_id}");
    let svc = if app_id == "_global" {
        None
    } else {
        Some(app_id)
    };
    repo.upsert_control_config(
        bound.workspace_id,
        &cfg_id,
        "compare_rule_policy",
        svc,
        Some(&pol_id),
        pol,
    )
    .await
    .map(|r| r.payload)
    .map_err(|e| e.to_string())
}

fn to_pointer_exclude_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        let stripped = trimmed.trim_start_matches("$.");
        format!("/{}", stripped.replace('.', "/"))
    }
}

async fn quick_ignore_field_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<QuickActionBody>,
) -> Response {
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let Some(fp) = req
        .field_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "fieldPath is required");
    };
    let pointer_fp = to_pointer_exclude_path(fp);
    let mut pol = get_or_init_quick_policy(&state, &bound, app, req.plan_id.as_deref()).await;
    let arr = pol["spec"]
        .as_object_mut()
        .unwrap()
        .entry("excludePaths")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .unwrap();
    if !arr
        .iter()
        .any(|v| v.as_str().is_some_and(|s| s == fp || s == pointer_fp))
    {
        arr.push(json!(pointer_fp));
    }
    match save_quick_policy(&state, &bound, app, req.plan_id.as_deref(), &pol).await {
        Ok(saved) => envelope_ok(saved),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err),
    }
}

async fn quick_unignore_field_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<QuickActionBody>,
) -> Response {
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let Some(fp) = req
        .field_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "fieldPath is required");
    };
    let pointer_fp = to_pointer_exclude_path(fp);
    let scope = if req
        .plan_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        "plan"
    } else if req
        .operation_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        "operation"
    } else {
        "app"
    };
    let mut pol = get_or_init_quick_policy(&state, &bound, app, req.plan_id.as_deref()).await;
    let mut removed = false;
    if let Some(arr) = pol["spec"]["excludePaths"].as_array_mut() {
        let before = arr.len();
        arr.retain(|v| v.as_str().is_none_or(|s| s != fp && s != pointer_fp));
        removed = arr.len() < before;
    }
    if removed {
        let _ = save_quick_policy(&state, &bound, app, req.plan_id.as_deref(), &pol).await;
    }
    envelope_ok(json!({"removedScope": if removed { scope } else { "" }}))
}

async fn quick_ignore_field_name_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<QuickActionBody>,
) -> Response {
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let Some(fn_str) = req
        .field_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "fieldName is required");
    };
    let mut pol = get_or_init_quick_policy(&state, &bound, app, req.plan_id.as_deref()).await;
    let arr = pol["spec"]
        .as_object_mut()
        .unwrap()
        .entry("ignoreFieldNames")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .unwrap();
    if !arr.iter().any(|v| v.as_str() == Some(fn_str)) {
        arr.push(json!(fn_str));
    }
    match save_quick_policy(&state, &bound, app, req.plan_id.as_deref(), &pol).await {
        Ok(saved) => envelope_ok(saved),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err),
    }
}

async fn quick_unignore_field_name_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<QuickActionBody>,
) -> Response {
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let Some(fn_str) = req
        .field_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "fieldName is required");
    };
    let mut pol = get_or_init_quick_policy(&state, &bound, app, req.plan_id.as_deref()).await;
    let mut removed = false;
    if let Some(arr) = pol["spec"]["ignoreFieldNames"].as_array_mut() {
        let before = arr.len();
        arr.retain(|v| v.as_str() != Some(fn_str));
        removed = arr.len() < before;
    }
    if removed {
        let _ = save_quick_policy(&state, &bound, app, req.plan_id.as_deref(), &pol).await;
    }
    envelope_ok(json!({"removedScope": if removed { "app" } else { "" }}))
}

async fn quick_time_tolerance_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<QuickActionBody>,
) -> Response {
    let app = req
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("_global");
    let Some(fp) = req
        .field_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "fieldPath is required");
    };
    let mut pol = get_or_init_quick_policy(&state, &bound, app, None).await;
    pol["spec"]
        .as_object_mut()
        .unwrap()
        .entry("timeTolerances")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .unwrap()
        .push(json!({"path": fp, "toleranceMs": req.tolerance_ms}));
    match save_quick_policy(&state, &bound, app, None, &pol).await {
        Ok(saved) => envelope_ok(saved),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err),
    }
}

async fn invalidate_compare_cache_handler(_bw: BoundWorkspace) -> Response {
    envelope_ok(true)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct InterfaceSummaryQuery {
    interface_id: Option<String>,
}

async fn summary_by_interface_handler(
    _bw: BoundWorkspace,
    Query(q): Query<InterfaceSummaryQuery>,
) -> Response {
    let Some(iface) = q
        .interface_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "interfaceId is required");
    };
    envelope_ok(json!({
        "interfaceId": iface,
        "exclusions": [],
        "inclusions": [],
        "listSort": [],
        "references": [],
    }))
}

async fn summary_by_app_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let specs = load_applicable_compare_specs(&state, &bound, Some(&app_id), None).await;
    let compiled = AdvancedCompareRules::from_policy_specs(&specs, None);
    envelope_ok(json!({
        "appId": app_id,
        "excludePaths": compiled.exclude_paths,
        "ignoreFieldNames": compiled.ignore_field_names,
    }))
}

async fn summary_by_category_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let app_id = body.get("appId").and_then(Value::as_str);
    let specs = load_applicable_compare_specs(&state, &bound, app_id, None).await;
    let compiled = AdvancedCompareRules::from_policy_specs(&specs, None);
    envelope_ok(json!({
        "appId": app_id,
        "categoryName": body.get("categoryName"),
        "excludePaths": compiled.exclude_paths,
    }))
}

async fn summary_compare_config_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let app_id = body.get("appId").and_then(Value::as_str);
    let op = body.get("operationName").and_then(Value::as_str);
    let specs = load_applicable_compare_specs(&state, &bound, app_id, None).await;
    let compiled = AdvancedCompareRules::from_policy_specs(&specs, op);
    envelope_ok(json!({
        "appId": app_id,
        "operationName": op,
        "excludePaths": compiled.exclude_paths,
        "ignoreFieldNames": compiled.ignore_field_names,
    }))
}

pub(crate) async fn load_applicable_compare_specs(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: Option<&str>,
    plan_id: Option<&str>,
) -> Vec<Value> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "compare_rule_policy", None)
        .await
        .unwrap_or_default();
    let app_clean = app_id.map(str::trim).filter(|s| !s.is_empty());
    let plan_clean = plan_id.map(str::trim).filter(|s| !s.is_empty());

    rows.into_iter()
        .filter(|r| {
            let enabled = r
                .payload
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if !enabled {
                return false;
            }
            let sel_plan = r
                .payload
                .get("selector")
                .and_then(|s| s.get("planId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if let Some(sp) = sel_plan {
                if plan_clean != Some(sp) {
                    return false;
                }
            }
            match app_clean {
                Some(target) => {
                    policy_matches_app_selector(&r.payload, r.service_name.as_deref(), target)
                }
                None => r.service_name.is_none(),
            }
        })
        .filter_map(|r| r.payload.get("spec").cloned())
        .collect()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CompareMsgBody {
    #[serde(default)]
    base_msg: String,
    #[serde(default)]
    test_msg: String,
    app_id: Option<String>,
    operation_name: Option<String>,
    plan_id: Option<String>,
}

async fn compare_msg_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<CompareMsgBody>,
) -> Response {
    let specs = load_applicable_compare_specs(
        &state,
        &bound,
        req.app_id.as_deref(),
        req.plan_id.as_deref(),
    )
    .await;
    let rules = AdvancedCompareRules::from_policy_specs(&specs, req.operation_name.as_deref());
    let diffs = compare_messages_with_rules(&req.base_msg, &req.test_msg, &rules);
    let diff_code = if diffs.is_empty() { 0 } else { 1 };
    let log_details: Vec<Value> = diffs
        .into_iter()
        .map(|d| {
            json!({
                "count": 1,
                "path": d.path,
                "diffEntry": {
                    "op": format!("{:?}", d.kind),
                    "path": d.path,
                    "baseValue": d.expected,
                    "testValue": d.actual,
                }
            })
        })
        .collect();

    envelope_ok(json!({
        "logDetails": log_details,
        "baseMsg": req.base_msg,
        "testMsg": req.test_msg,
        "diffResultCode": diff_code,
        "exceptionMsg": Value::Null,
    }))
}
