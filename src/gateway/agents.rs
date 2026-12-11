use crate::crypto::{
    decrypt_v1_aes_gcm, encrypt_v1_aes_gcm, mint_spk_ingestion_key, sha256_hex, spk_key_prefix,
};
use crate::gateway::middleware::{
    gateway_error, gateway_json, FixtureAgentEntry, GatewayAppState, GatewayIdentity,
};
use crate::gateway::repo::{AgentRow, CaptureSettingsRow};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use url::Url;
use uuid::Uuid;

const MAX_ORIGINS: usize = 32;
const MAX_ROUTES: usize = 256;
const MAX_SELECTORS: usize = 100;
const MAX_SELECTOR_LENGTH: usize = 256;
const MAX_BODY_BYTES: i64 = 1024 * 1024;
const ALLOWED_HTTP_METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const CAPTURE_STATUSES: &[&str] = &["receiving", "disconnected", "setup-required"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CaptureRoute {
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CaptureWorkload {
    pub kind: String,
    pub selector: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureBodyPolicy {
    pub enabled: bool,
    pub max_body_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMaskingPolicy {
    pub mask_all_inputs: bool,
    pub mask_text_selectors: Vec<String>,
    pub block_selectors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSettingsPolicy {
    pub api_origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workload: Option<CaptureWorkload>,
    pub routes: Vec<CaptureRoute>,
    pub body_capture: CaptureBodyPolicy,
    pub masking: CaptureMaskingPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSettingsRecord {
    pub agent_id: String,
    pub name: String,
    pub environment: String,
    pub status: String,
    pub settings: Value,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct AgentKeyMintBody {
    pub rotate: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct CaptureStatusPatchBody {
    pub status: Option<String>,
}

fn bounded_strings(value: &Value, name: &str, max: usize) -> Result<Vec<String>, String> {
    let arr = value
        .as_array()
        .filter(|a| a.len() <= max && a.iter().all(Value::is_string))
        .ok_or_else(|| format!("{name} must be an array of at most {max} strings"))?;
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().unwrap_or("").trim();
        if s.is_empty() || s.len() > MAX_SELECTOR_LENGTH {
            return Err(format!("{name} contains an empty or overlong value"));
        }
        if seen.insert(s.to_string()) {
            out.push(s.to_string());
        }
    }
    Ok(out)
}

fn exact_origins(value: &Value, name: &str) -> Result<Vec<String>, String> {
    let values = bounded_strings(value, name, MAX_ORIGINS)?;
    let mut out = Vec::with_capacity(values.len());
    let mut seen = HashSet::new();
    for raw in values {
        let parsed = Url::parse(&raw).map_err(|_| format!("{name} contains an invalid origin"))?;
        if (parsed.scheme() != "https" && parsed.scheme() != "http")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.path() != "/"
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(format!(
                "{name} entries must be exact HTTP(S) origins without a path"
            ));
        }
        let origin = parsed.origin().ascii_serialization();
        if seen.insert(origin.clone()) {
            out.push(origin);
        }
    }
    Ok(out)
}

pub fn validate_capture_settings_policy(value: &Value) -> Result<CaptureSettingsPolicy, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "settings must be an object".to_string())?;
    let empty_arr = Value::Array(Vec::new());
    let api_origins = exact_origins(obj.get("apiOrigins").unwrap_or(&empty_arr), "apiOrigins")?;

    let workload = if let Some(raw_wl) = obj.get("workload") {
        if raw_wl.is_null() {
            None
        } else {
            let wl = raw_wl
                .as_object()
                .ok_or_else(|| "workload must specify a host or Kubernetes selector".to_string())?;
            let kind = wl.get("kind").and_then(Value::as_str).unwrap_or("");
            let selector = wl
                .get("selector")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if (kind != "host" && kind != "kubernetes")
                || selector.is_empty()
                || selector.len() > 256
            {
                return Err("workload must specify a host or Kubernetes selector".to_string());
            }
            Some(CaptureWorkload {
                kind: kind.to_string(),
                selector: selector.to_string(),
            })
        }
    } else {
        None
    };

    let raw_routes = match obj.get("routes") {
        None => Vec::new(),
        Some(v) => v
            .as_array()
            .filter(|a| a.len() <= MAX_ROUTES)
            .ok_or_else(|| format!("routes must contain at most {MAX_ROUTES} entries"))?
            .clone(),
    };
    let mut route_keys = HashSet::new();
    let mut routes = Vec::with_capacity(raw_routes.len());
    for raw in &raw_routes {
        let robj = raw
            .as_object()
            .ok_or_else(|| "Each route must be an object".to_string())?;
        let method = robj
            .get("method")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_default();
        let raw_path = robj
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !ALLOWED_HTTP_METHODS.contains(&method.as_str())
            || raw_path.is_empty()
            || raw_path.len() > 512
        {
            return Err(
                "Each route needs a supported HTTP method and a path without query or fragment"
                    .to_string(),
            );
        }
        let explicit_origin = match robj.get("origin") {
            Some(v) if !v.is_null() => {
                let origins = exact_origins(&Value::Array(vec![v.clone()]), "route.origin")?;
                origins.into_iter().next()
            }
            _ => None,
        };
        let mut origin = explicit_origin.clone();
        let path = if raw_path.to_ascii_lowercase().starts_with("http://")
            || raw_path.to_ascii_lowercase().starts_with("https://")
        {
            let parsed = Url::parse(raw_path).map_err(|_| {
                "Each route needs a supported HTTP method and a path without query or fragment"
                    .to_string()
            })?;
            if !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
                || !parsed.path().starts_with('/')
            {
                return Err(
                    "Each route needs a supported HTTP method and a path without query or fragment"
                        .to_string(),
                );
            }
            let parsed_origin = parsed.origin().ascii_serialization();
            if let Some(exp) = explicit_origin.as_deref() {
                if exp != parsed_origin {
                    return Err("route.origin does not match full URL in route.path".to_string());
                }
            }
            origin = Some(parsed_origin);
            parsed.path().to_string()
        } else {
            if !raw_path.starts_with('/') || raw_path.contains('?') || raw_path.contains('#') {
                return Err(
                    "Each route needs a supported HTTP method and a path without query or fragment"
                        .to_string(),
                );
            }
            raw_path.to_string()
        };
        let key = format!("{} {} {}", origin.as_deref().unwrap_or(""), method, path);
        if !route_keys.insert(key.clone()) {
            return Err(format!("Duplicate route: {}", key.trim()));
        }
        routes.push(CaptureRoute {
            method,
            path,
            origin,
        });
    }

    let body_obj = obj
        .get("bodyCapture")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if body_obj.get("enabled").and_then(Value::as_bool) == Some(true) {
        return Err("Body capture is not supported by the current Softprobe OBI build".to_string());
    }
    let max_body_bytes = body_obj
        .get("maxBodyBytes")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.trunc() as i64)))
        .unwrap_or(0);
    if !(0..=MAX_BODY_BYTES).contains(&max_body_bytes) {
        return Err(format!(
            "maxBodyBytes must be between 0 and {MAX_BODY_BYTES}"
        ));
    }

    let masking_obj = obj
        .get("masking")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if masking_obj.get("maskAllInputs").and_then(Value::as_bool) == Some(false) {
        return Err("maskAllInputs must remain enabled for this capture flow".to_string());
    }
    let mask_text_selectors = bounded_strings(
        masking_obj.get("maskTextSelectors").unwrap_or(&empty_arr),
        "maskTextSelectors",
        MAX_SELECTORS,
    )?;
    let block_selectors = bounded_strings(
        masking_obj.get("blockSelectors").unwrap_or(&empty_arr),
        "blockSelectors",
        MAX_SELECTORS,
    )?;

    Ok(CaptureSettingsPolicy {
        api_origins,
        workload,
        routes,
        body_capture: CaptureBodyPolicy {
            enabled: false,
            max_body_bytes,
        },
        masking: CaptureMaskingPolicy {
            mask_all_inputs: true,
            mask_text_selectors,
            block_selectors,
        },
    })
}

fn validate_capture_settings_payload(raw: &Value) -> Result<(String, String, Value), String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "Invalid capture settings payload".to_string())?;
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let environment = obj
        .get("environment")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() || name.len() > 120 {
        return Err("name must contain 1 to 120 characters".to_string());
    }
    if environment.is_empty() || environment.len() > 80 {
        return Err("environment must contain 1 to 80 characters".to_string());
    }
    let settings_val = obj.get("settings").unwrap_or(&Value::Null);
    let parsed = validate_capture_settings_policy(settings_val)?;
    serde_json::to_value(&parsed)
        .map(|v| (name.to_string(), environment.to_string(), v))
        .map_err(|e| e.to_string())
}

fn map_capture_settings_row(row: CaptureSettingsRow) -> CaptureSettingsRecord {
    let normalized = validate_capture_settings_policy(&row.settings)
        .ok()
        .and_then(|p| serde_json::to_value(p).ok())
        .unwrap_or(row.settings);
    CaptureSettingsRecord {
        agent_id: row.agent_id,
        name: row.name,
        environment: row.environment,
        status: if row.status == "paused" {
            "paused".to_string()
        } else {
            "active".to_string()
        },
        settings: normalized,
        created_at: row.created_at.to_rfc3339(),
        updated_at: row.updated_at.to_rfc3339(),
    }
}

fn parse_agent_payload(
    body: &Value,
    existing: Option<&AgentRow>,
    workspace_id: Uuid,
) -> Result<AgentRow, String> {
    let obj = body
        .as_object()
        .ok_or_else(|| "Invalid agent payload".to_string())?;
    let id_raw = obj
        .get("id")
        .or_else(|| obj.get("agent_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.map(|e| e.id.as_str()))
        .ok_or_else(|| "Missing agent id".to_string())?;
    let name_raw = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.map(|e| e.name.as_str()))
        .ok_or_else(|| "Missing agent name".to_string())?;

    let capture = obj
        .get("capture")
        .and_then(Value::as_str)
        .filter(|s| CAPTURE_STATUSES.contains(s))
        .map(str::to_string)
        .unwrap_or_else(|| {
            existing
                .map(|e| e.capture.clone())
                .unwrap_or_else(|| "setup-required".to_string())
        });
    let framework = obj
        .get("framework")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            existing
                .map(|e| e.framework.clone())
                .unwrap_or_else(|| "OpenCode".to_string())
        });
    let environment = obj
        .get("environment")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            existing
                .map(|e| e.environment.clone())
                .unwrap_or_else(|| "Production".to_string())
        });

    let last_capture = match obj.get("lastCapture").or_else(|| obj.get("last_capture")) {
        Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => existing.and_then(|e| e.last_capture.clone()),
    };
    let slack_channel = match obj.get("slack").or_else(|| obj.get("slack_channel")) {
        Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => existing.and_then(|e| e.slack_channel.clone()),
    };

    Ok(AgentRow {
        id: id_raw.to_string(),
        workspace_id,
        name: name_raw.to_string(),
        framework,
        environment,
        capture,
        last_capture,
        slack_channel,
        ingestion_key_prefix: existing.and_then(|e| e.ingestion_key_prefix.clone()),
        created_at: existing.and_then(|e| e.created_at),
        updated_at: Some(Utc::now()),
    })
}

fn public_agent_json(agent: &AgentRow) -> Value {
    json!({
        "id": agent.id,
        "name": agent.name,
        "framework": agent.framework,
        "environment": agent.environment,
        "capture": agent.capture,
        "lastCapture": agent.last_capture,
        "slack": agent.slack_channel,
        "ingestionKeyPrefix": agent.ingestion_key_prefix,
    })
}

#[allow(clippy::result_large_err)]
fn require_agent_workspace_id(
    identity: &GatewayIdentity,
    state: &GatewayAppState,
) -> Result<Uuid, Response> {
    match identity.workspace_id {
        Some(id) => Ok(id),
        None if state.is_local_mode() => Ok(state.gateway.config.local_workspace_id.as_uuid()),
        None => Err(gateway_error(
            StatusCode::FORBIDDEN,
            "Active workspace is required",
        )),
    }
}

#[allow(clippy::result_large_err)]
fn mint_agent_secret(
    state: &GatewayAppState,
) -> Result<(String, String, String, String), Response> {
    let secret = state
        .gateway
        .config
        .ingestion_key_encryption_secret()
        .map_err(|e| gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let plaintext = mint_spk_ingestion_key();
    let hash = sha256_hex(plaintext.as_bytes());
    let prefix = spk_key_prefix(&plaintext);
    let ciphertext = encrypt_v1_aes_gcm(&plaintext, secret)
        .map_err(|e| gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok((plaintext, hash, prefix, ciphertext))
}

pub async fn list_agents_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    if let Some(repo) = state.repo() {
        match repo.list_agents(workspace_id).await {
            Ok(rows) => {
                let agents: Vec<Value> = rows.iter().map(public_agent_json).collect();
                return gateway_json(StatusCode::OK, json!({ "agents": agents }));
            }
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }
    let store = state.fixtures.read().await;
    let agents: Vec<Value> = store
        .agents
        .iter()
        .filter(|a| a.row.workspace_id == workspace_id)
        .map(|a| public_agent_json(&a.row))
        .collect();
    gateway_json(StatusCode::OK, json!({ "agents": agents }))
}

pub async fn get_agent_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    if let Some(repo) = state.repo() {
        match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(row)) => {
                return gateway_json(StatusCode::OK, json!({ "agent": public_agent_json(&row) }))
            }
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }
    let store = state.fixtures.read().await;
    let found = store
        .agents
        .iter()
        .find(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id);
    match found {
        Some(a) => gateway_json(
            StatusCode::OK,
            json!({ "agent": public_agent_json(&a.row) }),
        ),
        None => gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
    }
}

pub async fn upsert_agent_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    let Ok(Json(raw_body)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body");
    };
    let mut agent = match parse_agent_payload(&raw_body, None, workspace_id) {
        Ok(a) => a,
        Err(msg) => return gateway_error(StatusCode::BAD_REQUEST, msg),
    };

    if let Some(repo) = state.repo() {
        if state.is_local_mode() {
            if let Err(err_resp) = state.ensure_local_workspace_row(workspace_id).await {
                return *err_resp;
            }
        }
        let existing_secret = match repo.get_agent_secret(workspace_id, &agent.id).await {
            Ok(s) => s,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let (minted_plain, key_hash, key_prefix, key_ct) = if let Some(existing) = existing_secret
            .filter(|s| s.ingestion_key_hash.is_some() && s.ingestion_key_prefix.is_some())
        {
            agent.ingestion_key_prefix = existing.ingestion_key_prefix.clone();
            (None, None, None, None)
        } else {
            let (plain, hash, prefix, ct) = match mint_agent_secret(&state) {
                Ok(m) => m,
                Err(err_resp) => return err_resp,
            };
            agent.ingestion_key_prefix = Some(prefix.clone());
            (Some(plain), Some(hash), Some(prefix), Some(ct))
        };

        let saved = match repo
            .upsert_agent(
                workspace_id,
                &agent.id,
                &agent.name,
                &agent.framework,
                &agent.environment,
                &agent.capture,
                agent.last_capture.as_deref(),
                agent.slack_channel.as_deref(),
                key_hash.as_deref(),
                key_prefix.as_deref(),
                key_ct.as_deref(),
            )
            .await
        {
            Ok(a) => a,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let mut resp = Map::new();
        resp.insert("agent".to_string(), public_agent_json(&saved));
        if let Some(plain) = minted_plain {
            resp.insert("ingestionKey".to_string(), json!(plain));
        }
        return gateway_json(StatusCode::CREATED, Value::Object(resp));
    }

    let mut store = state.fixtures.write().await;
    let idx = store
        .agents
        .iter()
        .position(|a| a.row.workspace_id == workspace_id && a.row.id == agent.id);
    let (minted_plain, key_hash, key_ct) = if let Some(i) = idx {
        let prev = &store.agents[i];
        agent.ingestion_key_prefix = prev.row.ingestion_key_prefix.clone();
        (None, prev.key_hash.clone(), prev.key_ciphertext.clone())
    } else {
        drop(store);
        let (plain, hash, prefix, ct) = match mint_agent_secret(&state) {
            Ok(m) => m,
            Err(err_resp) => return err_resp,
        };
        agent.ingestion_key_prefix = Some(prefix);
        store = state.fixtures.write().await;
        (Some(plain), Some(hash), Some(ct))
    };
    let stored = FixtureAgentEntry {
        row: agent.clone(),
        key_hash,
        key_ciphertext: key_ct,
        plaintext: minted_plain
            .clone()
            .or_else(|| idx.and_then(|i| store.agents[i].plaintext.clone())),
    };
    if let Some(i) = idx {
        store.agents[i] = stored;
    } else {
        store.agents.push(stored);
    }
    let mut resp = Map::new();
    resp.insert("agent".to_string(), public_agent_json(&agent));
    if let Some(plain) = minted_plain {
        resp.insert("ingestionKey".to_string(), json!(plain));
    }
    gateway_json(StatusCode::CREATED, Value::Object(resp))
}

pub async fn update_agent_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    let Ok(Json(raw_body)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body");
    };

    if let Some(repo) = state.repo() {
        let existing = match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(a)) => a,
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let mut merged = raw_body.as_object().cloned().unwrap_or_default();
        merged.insert("id".to_string(), json!(agent_id));
        let agent = match parse_agent_payload(&Value::Object(merged), Some(&existing), workspace_id)
        {
            Ok(a) => a,
            Err(msg) => return gateway_error(StatusCode::BAD_REQUEST, msg),
        };
        let has_slack_key = raw_body
            .as_object()
            .is_some_and(|o| o.contains_key("slack") || o.contains_key("slack_channel"));
        match repo
            .update_agent(
                workspace_id,
                &agent_id,
                Some(&agent.name),
                Some(&agent.framework),
                Some(&agent.environment),
                Some(&agent.capture),
                agent.last_capture.as_deref(),
                has_slack_key,
                agent.slack_channel.as_deref(),
            )
            .await
        {
            Ok(Some(updated)) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "agent": public_agent_json(&updated) }),
                )
            }
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    let Some(idx) = store
        .agents
        .iter()
        .position(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    };
    let existing = store.agents[idx].row.clone();
    let mut merged = raw_body.as_object().cloned().unwrap_or_default();
    merged.insert("id".to_string(), json!(agent_id));
    let agent = match parse_agent_payload(&Value::Object(merged), Some(&existing), workspace_id) {
        Ok(a) => a,
        Err(msg) => return gateway_error(StatusCode::BAD_REQUEST, msg),
    };
    store.agents[idx].row = agent.clone();
    gateway_json(
        StatusCode::OK,
        json!({ "agent": public_agent_json(&agent) }),
    )
}

pub async fn delete_agent_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    if let Some(repo) = state.repo() {
        let existing = match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(a)) => a,
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        if let Err(e) = repo.delete_agent(workspace_id, &agent_id).await {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        return gateway_json(
            StatusCode::OK,
            json!({ "deleted": public_agent_json(&existing) }),
        );
    }
    let mut store = state.fixtures.write().await;
    let Some(idx) = store
        .agents
        .iter()
        .position(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    };
    let removed = store.agents.remove(idx);
    gateway_json(
        StatusCode::OK,
        json!({ "deleted": public_agent_json(&removed.row) }),
    )
}

pub async fn agent_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    body: Option<Json<AgentKeyMintBody>>,
) -> Response {
    if let Some(Json(b)) = body {
        if b.rotate == Some(true) {
            return gateway_error(
                StatusCode::BAD_REQUEST,
                "Connection reset requires POST /api/agents/:id/disconnect",
            );
        }
    }
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    let secret = match state.gateway.config.ingestion_key_encryption_secret() {
        Ok(s) => s,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    if let Some(repo) = state.repo() {
        let row = match repo.get_agent_secret(workspace_id, &agent_id).await {
            Ok(Some(r)) => r,
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        if row.ingestion_key_hash.is_some() {
            if let Some(ct) = row.ingestion_key_ciphertext.as_deref() {
                let plain = match decrypt_v1_aes_gcm(ct, secret) {
                    Ok(p) => p,
                    Err(e) => {
                        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                    }
                };
                return gateway_json(
                    StatusCode::OK,
                    json!({
                        "agentId": agent_id,
                        "ingestionKey": plain,
                        "ingestionKeyPrefix": row.ingestion_key_prefix.unwrap_or_else(|| spk_key_prefix(&plain)),
                        "created": false,
                    }),
                );
            }
            return gateway_error(
                StatusCode::CONFLICT,
                "Connection secret unavailable. Disconnect the agent to create a new one, then Connect again.",
            );
        }

        let (plain, hash, prefix, ct) = match mint_agent_secret(&state) {
            Ok(m) => m,
            Err(err_resp) => return err_resp,
        };
        if let Err(e) = repo
            .update_agent_ingestion_key(workspace_id, &agent_id, &hash, &prefix, &ct, false)
            .await
        {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        return gateway_json(
            StatusCode::CREATED,
            json!({
                "agentId": agent_id,
                "ingestionKey": plain,
                "ingestionKeyPrefix": prefix,
                "created": true,
            }),
        );
    }

    let store = state.fixtures.read().await;
    let Some(idx) = store
        .agents
        .iter()
        .position(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    };
    if let Some(plain) = store.agents[idx].plaintext.clone() {
        let prefix = store.agents[idx]
            .row
            .ingestion_key_prefix
            .clone()
            .unwrap_or_else(|| spk_key_prefix(&plain));
        return gateway_json(
            StatusCode::OK,
            json!({
                "agentId": agent_id,
                "ingestionKey": plain,
                "ingestionKeyPrefix": prefix,
                "created": false,
            }),
        );
    }
    drop(store);
    let (plain, hash, prefix, ct) = match mint_agent_secret(&state) {
        Ok(m) => m,
        Err(err_resp) => return err_resp,
    };
    let mut store = state.fixtures.write().await;
    store.agents[idx].plaintext = Some(plain.clone());
    store.agents[idx].key_hash = Some(hash);
    store.agents[idx].key_ciphertext = Some(ct);
    store.agents[idx].row.ingestion_key_prefix = Some(prefix.clone());
    gateway_json(
        StatusCode::CREATED,
        json!({
            "agentId": agent_id,
            "ingestionKey": plain,
            "ingestionKeyPrefix": prefix,
            "created": true,
        }),
    )
}

pub async fn disconnect_agent_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
) -> Response {
    let workspace_id = match require_agent_workspace_id(&identity, &state) {
        Ok(id) => id,
        Err(res) => return res,
    };
    let (_plain, hash, prefix, ct) = match mint_agent_secret(&state) {
        Ok(m) => m,
        Err(err_resp) => return err_resp,
    };
    if let Some(repo) = state.repo() {
        let updated = match repo
            .update_agent_ingestion_key(workspace_id, &agent_id, &hash, &prefix, &ct, true)
            .await
        {
            Ok(Some(a)) => a,
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        return gateway_json(
            StatusCode::OK,
            json!({ "agent": public_agent_json(&updated), "reset": true }),
        );
    }
    let mut store = state.fixtures.write().await;
    let Some(entry) = store
        .agents
        .iter_mut()
        .find(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    };
    entry.row.capture = "disconnected".to_string();
    entry.row.ingestion_key_prefix = Some(prefix);
    entry.key_hash = Some(hash);
    entry.key_ciphertext = Some(ct);
    entry.plaintext = Some(_plain);
    gateway_json(
        StatusCode::OK,
        json!({ "agent": public_agent_json(&entry.row), "reset": true }),
    )
}

#[allow(clippy::result_large_err)]
fn require_user_capture_settings_workspace(
    identity: &GatewayIdentity,
    query: &HashMap<String, String>,
    headers: &HeaderMap,
) -> Result<(Uuid, String), Response> {
    if identity.is_ingestion_key() {
        return Err(gateway_error(
            StatusCode::FORBIDDEN,
            "Capture settings can only be managed by workspace users",
        ));
    }
    let Some(ws_id) = identity.workspace_id else {
        return Err(gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace is required",
        ));
    };
    let requested = query
        .get("workspace_id")
        .map(String::as_str)
        .or_else(|| headers.get("x-workspace-id").and_then(|v| v.to_str().ok()));
    if let Some(req_ws) = requested {
        if Uuid::parse_str(req_ws.trim()).ok() != Some(ws_id) {
            return Err(gateway_error(
                StatusCode::FORBIDDEN,
                "Workspace does not match authenticated identity",
            ));
        }
    }
    Ok((ws_id, identity.sub.clone()))
}

pub async fn get_capture_settings_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let (workspace_id, _) =
        match require_user_capture_settings_workspace(&identity, &query, &headers) {
            Ok(x) => x,
            Err(err) => return err,
        };
    if agent_id.is_empty() || agent_id.len() > 200 {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid Agent id");
    }

    if let Some(repo) = state.repo() {
        match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
        match repo
            .get_agent_capture_settings(workspace_id, &agent_id)
            .await
        {
            Ok(Some(row)) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "settings": map_capture_settings_row(row) }),
                )
            }
            Ok(None) => return gateway_json(StatusCode::OK, json!({ "settings": Value::Null })),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let store = state.fixtures.read().await;
    if !store
        .agents
        .iter()
        .any(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    }
    let found = store
        .capture_settings
        .get(&(workspace_id, agent_id))
        .cloned();
    gateway_json(StatusCode::OK, json!({ "settings": found }))
}

pub async fn put_capture_settings_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, _) =
        match require_user_capture_settings_workspace(&identity, &query, &headers) {
            Ok(x) => x,
            Err(err) => return err,
        };
    if agent_id.is_empty() || agent_id.len() > 200 {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid Agent id");
    }
    let Ok(Json(raw_body)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let (name, environment, settings_val) = match validate_capture_settings_payload(&raw_body) {
        Ok(x) => x,
        Err(msg) => return gateway_error(StatusCode::BAD_REQUEST, msg),
    };
    let created_by = identity.user_uuid().unwrap_or(workspace_id);

    if let Some(repo) = state.repo() {
        match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
        match repo
            .upsert_agent_capture_settings(
                workspace_id,
                &agent_id,
                &name,
                &environment,
                &settings_val,
                created_by,
            )
            .await
        {
            Ok(row) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "settings": map_capture_settings_row(row) }),
                )
            }
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    if !store
        .agents
        .iter()
        .any(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    }
    let now = Utc::now().to_rfc3339();
    let rec = CaptureSettingsRecord {
        agent_id: agent_id.clone(),
        name,
        environment,
        status: "active".to_string(),
        settings: settings_val,
        created_at: store
            .capture_settings
            .get(&(workspace_id, agent_id.clone()))
            .map(|r| r.created_at.clone())
            .unwrap_or_else(|| now.clone()),
        updated_at: now,
    };
    store
        .capture_settings
        .insert((workspace_id, agent_id), rec.clone());
    gateway_json(StatusCode::OK, json!({ "settings": rec }))
}

pub async fn patch_capture_settings_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Result<Json<CaptureStatusPatchBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let (workspace_id, _) =
        match require_user_capture_settings_workspace(&identity, &query, &headers) {
            Ok(x) => x,
            Err(err) => return err,
        };
    if agent_id.is_empty() || agent_id.len() > 200 {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid Agent id");
    }
    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body");
    };
    let status = payload.status.as_deref().unwrap_or("");
    if status != "active" && status != "paused" {
        return gateway_error(StatusCode::BAD_REQUEST, "status must be active or paused");
    }

    if let Some(repo) = state.repo() {
        match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
        match repo
            .update_agent_capture_settings_status(workspace_id, &agent_id, status)
            .await
        {
            Ok(Some(row)) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "settings": map_capture_settings_row(row) }),
                )
            }
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Capture settings not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    if !store
        .agents
        .iter()
        .any(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    }
    let Some(rec) = store.capture_settings.get_mut(&(workspace_id, agent_id)) else {
        return gateway_error(StatusCode::NOT_FOUND, "Capture settings not found");
    };
    rec.status = status.to_string();
    rec.updated_at = Utc::now().to_rfc3339();
    gateway_json(StatusCode::OK, json!({ "settings": rec.clone() }))
}

pub async fn delete_capture_settings_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(agent_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let (workspace_id, _) =
        match require_user_capture_settings_workspace(&identity, &query, &headers) {
            Ok(x) => x,
            Err(err) => return err,
        };
    if agent_id.is_empty() || agent_id.len() > 200 {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid Agent id");
    }

    if let Some(repo) = state.repo() {
        match repo.get_agent(workspace_id, &agent_id).await {
            Ok(Some(_)) => {}
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Agent not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
        match repo
            .delete_agent_capture_settings(workspace_id, &agent_id)
            .await
        {
            Ok(Some(row)) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "deleted": map_capture_settings_row(row) }),
                )
            }
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Capture settings not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    if !store
        .agents
        .iter()
        .any(|a| a.row.workspace_id == workspace_id && a.row.id == agent_id)
    {
        return gateway_error(StatusCode::NOT_FOUND, "Agent not found");
    }
    match store.capture_settings.remove(&(workspace_id, agent_id)) {
        Some(deleted) => gateway_json(StatusCode::OK, json!({ "deleted": deleted })),
        None => gateway_error(StatusCode::NOT_FOUND, "Capture settings not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_capture_settings_policy_strictly() {
        let valid = json!({
            "apiOrigins": ["https://api.example.com/"],
            "workload": { "kind": "kubernetes", "selector": "app=checkout" },
            "routes": [
                { "method": "post", "path": "/v1/orders" },
                { "method": "GET", "path": "https://api.example.com/v1/health" }
            ],
            "bodyCapture": { "enabled": false, "maxBodyBytes": 4096 },
            "masking": { "maskAllInputs": true, "maskTextSelectors": [".pii"], "blockSelectors": [] }
        });
        let parsed = validate_capture_settings_policy(&valid).expect("valid settings");
        assert_eq!(parsed.api_origins, vec!["https://api.example.com"]);
        assert_eq!(parsed.routes.len(), 2);
        assert_eq!(parsed.routes[0].method, "POST");
        assert_eq!(
            parsed.routes[1].origin.as_deref(),
            Some("https://api.example.com")
        );

        let body_enabled = json!({
            "apiOrigins": [],
            "routes": [],
            "bodyCapture": { "enabled": true, "maxBodyBytes": 0 }
        });
        assert!(validate_capture_settings_policy(&body_enabled)
            .unwrap_err()
            .contains("Body capture is not supported"));

        let unmasked = json!({
            "apiOrigins": [],
            "routes": [],
            "masking": { "maskAllInputs": false }
        });
        assert!(validate_capture_settings_policy(&unmasked)
            .unwrap_err()
            .contains("maskAllInputs"));

        let dup_route = json!({
            "apiOrigins": [],
            "routes": [
                { "method": "GET", "path": "/a" },
                { "method": "get", "path": "/a" }
            ]
        });
        assert!(validate_capture_settings_policy(&dup_route)
            .unwrap_err()
            .contains("Duplicate route"));
    }
}
