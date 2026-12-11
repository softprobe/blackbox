use crate::crypto::sign_jwt_hs256;
use crate::gateway::middleware::{
    gateway_error, gateway_error_with_code, gateway_json, verify_gateway_assertion,
    GatewayAppState, GatewayIdentity, MCP_JWT_ISSUER,
};
use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use chrono::Utc;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use softprobe_runtime::softprobe_assertion::{ASSERTION_HEADER, DEFAULT_AUD, DEFAULT_ISS};
use std::collections::HashMap;
use std::sync::OnceLock;
use url::form_urlencoded;

static INSTANCE_ID_RE: OnceLock<Regex> = OnceLock::new();
static ENV_KEY_RE: OnceLock<Regex> = OnceLock::new();

fn instance_id_re() -> &'static Regex {
    INSTANCE_ID_RE
        .get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("instance id re"))
}

fn env_key_re() -> &'static Regex {
    ENV_KEY_RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("env key re"))
}

fn percent_decode_segment(raw: &str) -> Option<String> {
    let decoded = form_urlencoded::parse(format!("v={raw}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())?;
    Some(decoded)
}

fn parse_instance_id_segment(raw: &str) -> Option<String> {
    let decoded = percent_decode_segment(raw)?;
    if decoded != "." && decoded != ".." && instance_id_re().is_match(&decoded) {
        Some(decoded)
    } else {
        None
    }
}

fn parse_safe_proxy_path(raw: Option<&str>) -> Option<String> {
    let Some(p) = raw else {
        return Some("/".to_string());
    };
    if !p.starts_with('/')
        || p.contains('\\')
        || p.contains('\0')
        || p.to_ascii_lowercase().contains("%25")
    {
        return None;
    }
    for segment in p.split('/').skip(1) {
        if segment == "." || segment == ".." {
            return None;
        }
        let decoded = percent_decode_segment(segment)?;
        if decoded == "."
            || decoded == ".."
            || decoded.contains('/')
            || decoded.contains('\\')
            || decoded.contains('\0')
            || decoded.contains('%')
        {
            return None;
        }
    }
    Some(p.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LisaRoute {
    List,
    Create,
    Get(String),
    Update(String),
    Delete(String),
    Wake(String),
    Sleep(String),
    Proxy { id: String, proxy_path: String },
}

pub fn parse_lisa_instance_route(pathname: &str, method: &Method) -> Option<LisaRoute> {
    const PREFIX: &str = "/api/lisa/instances";
    let normalized = pathname.trim_end_matches('/');
    let normalized = if normalized.is_empty() {
        "/"
    } else {
        normalized
    };

    if normalized == PREFIX {
        return match *method {
            Method::GET => Some(LisaRoute::List),
            Method::POST => Some(LisaRoute::Create),
            _ => None,
        };
    }

    let rest = pathname.strip_prefix(&format!("{PREFIX}/"))?;
    if let Some((raw_id, after)) = rest.split_once("/proxy") {
        if after.is_empty() || after.starts_with('/') {
            let id = parse_instance_id_segment(raw_id)?;
            let proxy_path =
                parse_safe_proxy_path(if after.is_empty() { None } else { Some(after) })?;
            return Some(LisaRoute::Proxy { id, proxy_path });
        }
    }

    let trimmed_rest = rest.trim_end_matches('/');
    let segments: Vec<&str> = trimmed_rest.split('/').collect();
    if segments.len() == 1 && !segments[0].is_empty() {
        let id = parse_instance_id_segment(segments[0])?;
        return match *method {
            Method::GET => Some(LisaRoute::Get(id)),
            Method::PATCH => Some(LisaRoute::Update(id)),
            Method::DELETE => Some(LisaRoute::Delete(id)),
            _ => None,
        };
    }
    if segments.len() == 2 && !segments[0].is_empty() {
        let id = parse_instance_id_segment(segments[0])?;
        if *method == Method::POST {
            if segments[1] == "wake" {
                return Some(LisaRoute::Wake(id));
            }
            if segments[1] == "sleep" {
                return Some(LisaRoute::Sleep(id));
            }
        }
    }
    None
}

#[derive(Debug, Deserialize)]
struct ScheduleItem {
    id: String,
    cron: String,
    method: Option<String>,
    path: String,
    body: Option<String>,
    enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct CreateLisaBody {
    name: String,
    idle_timeout_sec: Option<u64>,
    plugins: Option<Map<String, Value>>,
    env: Option<HashMap<String, String>>,
    schedules: Option<Vec<ScheduleItem>>,
    boot: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct UpdateLisaBody {
    idle_timeout_sec: Option<u64>,
    schedules: Option<Vec<ScheduleItem>>,
}

fn validate_schedule(item: &ScheduleItem) -> Result<(), &'static str> {
    if item.id.trim().is_empty() {
        return Err("schedule id is required");
    }
    if item.cron.trim().is_empty() {
        return Err("schedule cron is required");
    }
    if let Some(ref m) = item.method {
        if m.trim().is_empty() {
            return Err("schedule method must not be empty");
        }
    }
    let path = item.path.trim();
    if path.is_empty() {
        return Err("schedule path is required");
    }
    if !path.starts_with('/') {
        return Err("schedule path must start with '/'");
    }
    Ok(())
}

#[derive(Debug, Serialize)]
struct WorkspaceMcpTokenClaims<'a> {
    iss: &'a str,
    aud: &'a str,
    sub: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<&'a str>,
    workspace_id: &'a str,
    scope: &'static str,
    client_id: &'static str,
    exp: i64,
}

#[derive(Debug, Serialize)]
struct GuestAssertionClaims<'a> {
    iss: &'a str,
    aud: &'a str,
    sub: &'a str,
    workspace_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    roles: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<&'a str>,
    exp: i64,
}

pub fn derive_workspace_lisa_assertion_secret(
    master_secret: &str,
    workspace_id: &str,
) -> Result<String, String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(master_secret.as_bytes())
        .map_err(|e| format!("hmac key: {e}"))?;
    mac.update(format!("lisa-vm-assertion:{}", workspace_id.trim()).as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn infer_origin(headers: &HeaderMap, state: &GatewayAppState) -> String {
    if let Some(configured) = state.gateway.config.explorer_public_url.as_deref() {
        return configured.trim_end_matches('/').to_string();
    }
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1");
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| *s == "http" || *s == "https")
        .unwrap_or("https");
    format!("{proto}://{host}")
}

fn encode_uri_component(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn lisavm_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())
}

fn add_lisavm_auth(
    builder: reqwest::RequestBuilder,
    state: &GatewayAppState,
) -> reqwest::RequestBuilder {
    if let Some(tok) = state
        .gateway
        .config
        .lisavm_api_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        builder.bearer_auth(tok)
    } else {
        builder
    }
}

async fn forward_upstream_response(
    upstream: reqwest::Response,
    allow_redirect_status: bool,
) -> Response {
    let status = upstream.status();
    let code = status.as_u16();
    if !allow_redirect_status && (300..400).contains(&code) && code != 304 {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unexpected redirect from Lisa VM upstream",
        );
    }

    let mut out_headers = HeaderMap::new();
    for pass in [CONTENT_TYPE, CACHE_CONTROL] {
        if let Some(v) = upstream.headers().get(&pass) {
            out_headers.insert(pass, v.clone());
        }
    }
    if !out_headers.contains_key(CACHE_CONTROL) {
        out_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }

    let ax_status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
    if code == 204 || code == 304 {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = ax_status;
        *res.headers_mut() = out_headers;
        return res;
    }

    let bytes = match upstream.bytes().await {
        Ok(b) => b,
        Err(e) => return gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
    };
    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = ax_status;
    *res.headers_mut() = out_headers;
    res
}

async fn fetch_owned_instance(
    client: &reqwest::Client,
    base_url: &str,
    state: &GatewayAppState,
    instance_id: &str,
    workspace_id: &str,
) -> Result<Value, Box<Response>> {
    let url = format!(
        "{base_url}/v1/instances/{}",
        encode_uri_component(instance_id)
    );
    let resp = add_lisavm_auth(client.get(&url), state)
        .send()
        .await
        .map_err(|e| Box::new(gateway_error(StatusCode::BAD_GATEWAY, e.to_string())))?;

    let status = resp.status();
    let code = status.as_u16();
    if (300..400).contains(&code) && code != 304 {
        return Err(Box::new(gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unexpected redirect from Lisa VM upstream",
        )));
    }
    if code == 404 {
        return Err(Box::new(gateway_error_with_code(
            StatusCode::NOT_FOUND,
            "Lisa instance not found",
            "not_found",
        )));
    }
    if !status.is_success() {
        let detail = resp.text().await.unwrap_or_default();
        let out_code = if code >= 500 {
            StatusCode::BAD_GATEWAY
        } else {
            StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY)
        };
        let msg = if detail.is_empty() {
            format!("Lisa VM upstream error ({code})")
        } else {
            detail
        };
        return Err(Box::new(gateway_error(out_code, msg)));
    }

    let body: Value = resp.json().await.map_err(|_| {
        Box::new(gateway_error(
            StatusCode::BAD_GATEWAY,
            "Invalid JSON from Lisa VM upstream",
        ))
    })?;
    let Some(obj) = body.as_object() else {
        return Err(Box::new(gateway_error(
            StatusCode::BAD_GATEWAY,
            "Invalid instance payload from Lisa VM",
        )));
    };
    let owner_id = obj.get("owner_id").and_then(Value::as_str).unwrap_or("");
    if owner_id != workspace_id {
        return Err(Box::new(gateway_error_with_code(
            StatusCode::FORBIDDEN,
            "Lisa instance does not belong to this workspace",
            "forbidden",
        )));
    }
    Ok(body)
}

#[allow(clippy::result_large_err)]
fn extract_lisa_claims(
    req: &Request<Body>,
    state: &GatewayAppState,
) -> Result<GatewayIdentity, Response> {
    if let Some(raw_assertion) = req
        .headers()
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let Some(secret) = state.try_assertion_secret() else {
            return Err(gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Assertion secret is not configured",
            ));
        };
        return verify_gateway_assertion(raw_assertion, secret)
            .ok_or_else(|| gateway_error(StatusCode::UNAUTHORIZED, "Invalid Softprobe assertion"));
    }
    if let Some(ext) = req.extensions().get::<GatewayIdentity>() {
        return Ok(ext.clone());
    }
    Err(gateway_error(
        StatusCode::UNAUTHORIZED,
        format!("Missing {ASSERTION_HEADER}"),
    ))
}

pub async fn handle_lisa_instances_route(
    State(state): State<GatewayAppState>,
    req: Request<Body>,
) -> Response {
    let claims = match extract_lisa_claims(&req, &state) {
        Ok(c) => c,
        Err(res) => return res,
    };
    if claims.is_ingestion_key() {
        return gateway_error_with_code(
            StatusCode::FORBIDDEN,
            "Lisa instances can only be managed by workspace users",
            "forbidden",
        );
    }

    let Some(ws_uuid) = claims.workspace_id else {
        return gateway_error(StatusCode::FORBIDDEN, "Active workspace is required");
    };
    let ws_id_owned = ws_uuid.to_string();
    let workspace_id = ws_id_owned.as_str();

    let Some(base_url) = state
        .gateway
        .config
        .lisavm_base_url
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
    else {
        return gateway_error_with_code(
            StatusCode::SERVICE_UNAVAILABLE,
            "Lisa VM service is not configured (LISAVM_BASE_URL is missing)",
            "lisa_vm_not_configured",
        );
    };

    let pathname = req.uri().path().to_string();
    let query_str = req.uri().query().map(str::to_string);
    let method = req.method().clone();
    let Some(route) = parse_lisa_instance_route(&pathname, &method) else {
        return gateway_error(StatusCode::NOT_FOUND, "Not found");
    };

    let client = match lisavm_client() {
        Ok(c) => c,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };

    match route {
        LisaRoute::List => {
            let url = format!(
                "{base_url}/v1/instances?owner_id={}",
                encode_uri_component(workspace_id)
            );
            match add_lisavm_auth(client.get(&url), &state).send().await {
                Ok(resp) => forward_upstream_response(resp, false).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
        LisaRoute::Create => {
            let origin = infer_origin(req.headers(), &state);
            let max_body = state.thelake.workspaces.config().server.max_body_size;
            let bytes = match to_bytes(req.into_body(), max_body).await {
                Ok(b) => b,
                Err(_) => return gateway_error(StatusCode::PAYLOAD_TOO_LARGE, "Payload too large"),
            };
            let parsed: CreateLisaBody = match serde_json::from_slice(&bytes) {
                Ok(b) => b,
                Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
            };
            let name = parsed.name.trim().to_string();
            if name.is_empty() {
                return gateway_error(StatusCode::BAD_REQUEST, "name is required");
            }
            let mut plugins = parsed.plugins.unwrap_or_default();
            for (k, v) in &plugins {
                if k.trim().is_empty() {
                    return gateway_error(StatusCode::BAD_REQUEST, "plugin name must not be empty");
                }
                if k.trim().eq_ignore_ascii_case("lisa") {
                    return gateway_error(
                        StatusCode::BAD_REQUEST,
                        "plugin name 'lisa' is reserved and cannot be overridden",
                    );
                }
                if k.trim().eq_ignore_ascii_case("blackbox") {
                    return gateway_error(
                        StatusCode::BAD_REQUEST,
                        "plugin name 'blackbox' is reserved and cannot be overridden",
                    );
                }
                if !v.is_object() {
                    return gateway_error(
                        StatusCode::BAD_REQUEST,
                        "plugin config must be an object",
                    );
                }
            }
            let mut env_map = parsed.env.unwrap_or_default();
            for k in env_map.keys() {
                if !env_key_re().is_match(k) {
                    return gateway_error(
                        StatusCode::BAD_REQUEST,
                        "env keys must be valid identifiers ([A-Za-z_][A-Za-z0-9_]*)",
                    );
                }
            }
            if let Some(ref schedules) = parsed.schedules {
                for s in schedules {
                    if let Err(msg) = validate_schedule(s) {
                        return gateway_error(StatusCode::BAD_REQUEST, msg);
                    }
                }
            }

            let Some(secret) = state.try_assertion_secret() else {
                return gateway_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Assertion secret is not configured",
                );
            };
            let mcp_aud = format!("{origin}/mcp");
            let now = Utc::now().timestamp();
            let mcp_token = match sign_jwt_hs256(
                &WorkspaceMcpTokenClaims {
                    iss: MCP_JWT_ISSUER,
                    aud: &mcp_aud,
                    sub: &claims.sub,
                    email: claims.email.as_deref(),
                    workspace_id,
                    scope: "softprobe",
                    client_id: "lisa-workspace-vm",
                    exp: now + 365 * 86400,
                },
                secret,
            ) {
                Ok(t) => t,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            let guest_secret = match derive_workspace_lisa_assertion_secret(secret, workspace_id) {
                Ok(s) => s,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e),
            };

            if !plugins.contains_key("blackbox") {
                plugins.insert(
                    "blackbox".to_string(),
                    json!({
                        "transport": "http",
                        "url": mcp_aud,
                        "headers": {
                            "Authorization": format!("Bearer {mcp_token}"),
                        },
                    }),
                );
            }
            env_map.insert("LISA_WORKSPACE_ID".to_string(), workspace_id.to_string());
            env_map.insert("SOFTPROBE_ASSERTION_HMAC_SECRET".to_string(), guest_secret);
            env_map
                .entry("BLACKBOX_MCP_URL".to_string())
                .or_insert(mcp_aud);
            env_map
                .entry("BLACKBOX_API_TOKEN".to_string())
                .or_insert(mcp_token);

            let mut payload = Map::new();
            payload.insert("owner_id".to_string(), json!(workspace_id));
            payload.insert("name".to_string(), json!(name));
            if let Some(idle) = parsed.idle_timeout_sec {
                payload.insert("idle_timeout_sec".to_string(), json!(idle));
            }
            payload.insert("plugins".to_string(), Value::Object(plugins));
            payload.insert("env".to_string(), json!(env_map));
            if let Some(schedules) = parsed.schedules {
                let s_json: Vec<Value> = schedules
                    .into_iter()
                    .map(|s| {
                        let mut o = Map::new();
                        o.insert("id".to_string(), json!(s.id.trim()));
                        o.insert("cron".to_string(), json!(s.cron.trim()));
                        if let Some(m) = s.method {
                            o.insert("method".to_string(), json!(m.trim()));
                        }
                        o.insert("path".to_string(), json!(s.path.trim()));
                        if let Some(b) = s.body {
                            o.insert("body".to_string(), json!(b));
                        }
                        if let Some(en) = s.enabled {
                            o.insert("enabled".to_string(), json!(en));
                        }
                        Value::Object(o)
                    })
                    .collect();
                payload.insert("schedules".to_string(), Value::Array(s_json));
            }
            if let Some(boot) = parsed.boot {
                payload.insert("boot".to_string(), json!(boot));
            }

            let url = format!("{base_url}/v1/instances");
            match add_lisavm_auth(client.post(&url), &state)
                .json(&Value::Object(payload))
                .send()
                .await
            {
                Ok(resp) => forward_upstream_response(resp, false).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
        LisaRoute::Get(ref id) => {
            match fetch_owned_instance(&client, &base_url, &state, id, workspace_id).await {
                Ok(inst) => gateway_json(StatusCode::OK, inst),
                Err(res) => *res,
            }
        }
        LisaRoute::Update(ref id) => {
            if let Err(res) =
                fetch_owned_instance(&client, &base_url, &state, id, workspace_id).await
            {
                return *res;
            }
            let max_body = state.thelake.workspaces.config().server.max_body_size;
            let bytes = match to_bytes(req.into_body(), max_body).await {
                Ok(b) => b,
                Err(_) => return gateway_error(StatusCode::PAYLOAD_TOO_LARGE, "Payload too large"),
            };
            let parsed: UpdateLisaBody = match serde_json::from_slice(&bytes) {
                Ok(b) => b,
                Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
            };
            if parsed.idle_timeout_sec.is_none() && parsed.schedules.is_none() {
                return gateway_error(
                    StatusCode::BAD_REQUEST,
                    "At least one of idle_timeout_sec or schedules is required",
                );
            }
            if let Some(ref schedules) = parsed.schedules {
                for s in schedules {
                    if let Err(msg) = validate_schedule(s) {
                        return gateway_error(StatusCode::BAD_REQUEST, msg);
                    }
                }
            }
            let mut body_obj = Map::new();
            if let Some(idle) = parsed.idle_timeout_sec {
                body_obj.insert("idle_timeout_sec".to_string(), json!(idle));
            }
            if let Some(schedules) = parsed.schedules {
                let s_json: Vec<Value> = schedules
                    .into_iter()
                    .map(|s| {
                        let mut o = Map::new();
                        o.insert("id".to_string(), json!(s.id.trim()));
                        o.insert("cron".to_string(), json!(s.cron.trim()));
                        if let Some(m) = s.method {
                            o.insert("method".to_string(), json!(m.trim()));
                        }
                        o.insert("path".to_string(), json!(s.path.trim()));
                        if let Some(b) = s.body {
                            o.insert("body".to_string(), json!(b));
                        }
                        if let Some(en) = s.enabled {
                            o.insert("enabled".to_string(), json!(en));
                        }
                        Value::Object(o)
                    })
                    .collect();
                body_obj.insert("schedules".to_string(), Value::Array(s_json));
            }
            let url = format!("{base_url}/v1/instances/{}", encode_uri_component(id));
            match add_lisavm_auth(client.patch(&url), &state)
                .json(&Value::Object(body_obj))
                .send()
                .await
            {
                Ok(resp) => forward_upstream_response(resp, false).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
        LisaRoute::Delete(ref id) => {
            if let Err(res) =
                fetch_owned_instance(&client, &base_url, &state, id, workspace_id).await
            {
                return *res;
            }
            let url = format!("{base_url}/v1/instances/{}", encode_uri_component(id));
            match add_lisavm_auth(client.delete(&url), &state).send().await {
                Ok(resp) => forward_upstream_response(resp, false).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
        LisaRoute::Wake(ref id) | LisaRoute::Sleep(ref id) => {
            if let Err(res) =
                fetch_owned_instance(&client, &base_url, &state, id, workspace_id).await
            {
                return *res;
            }
            let action = if matches!(route, LisaRoute::Wake(_)) {
                "wake"
            } else {
                "sleep"
            };
            let url = format!(
                "{base_url}/v1/instances/{}/{action}",
                encode_uri_component(id)
            );
            match add_lisavm_auth(client.post(&url), &state).send().await {
                Ok(resp) => forward_upstream_response(resp, false).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
        LisaRoute::Proxy {
            ref id,
            ref proxy_path,
        } => {
            if let Err(res) =
                fetch_owned_instance(&client, &base_url, &state, id, workspace_id).await
            {
                return *res;
            }
            let Some(secret) = state.try_assertion_secret() else {
                return gateway_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Assertion secret is not configured",
                );
            };
            let guest_secret = match derive_workspace_lisa_assertion_secret(secret, workspace_id) {
                Ok(s) => s,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e),
            };
            let now = Utc::now().timestamp();
            let roles_slice = if claims.roles.is_empty() {
                None
            } else {
                Some(claims.roles.as_slice())
            };
            let guest_assertion = match sign_jwt_hs256(
                &GuestAssertionClaims {
                    iss: DEFAULT_ISS,
                    aud: DEFAULT_AUD,
                    sub: &claims.sub,
                    workspace_id,
                    roles: roles_slice,
                    email: claims.email.as_deref(),
                    exp: now + 300,
                },
                &guest_secret,
            ) {
                Ok(t) => t,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };

            let target = match query_str.as_deref() {
                Some(q) if !q.is_empty() => format!(
                    "{base_url}/v1/instances/{}/proxy{proxy_path}?{q}",
                    encode_uri_component(id)
                ),
                _ => format!(
                    "{base_url}/v1/instances/{}/proxy{proxy_path}",
                    encode_uri_component(id)
                ),
            };
            let req_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
                .unwrap_or(reqwest::Method::GET);
            let mut rb = add_lisavm_auth(client.request(req_method, &target), &state)
                .header(ASSERTION_HEADER, guest_assertion);
            if let Some(ct) = req
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
            {
                rb = rb.header(CONTENT_TYPE, ct);
            }
            if let Some(ac) = req
                .headers()
                .get(axum::http::header::ACCEPT)
                .and_then(|v| v.to_str().ok())
            {
                rb = rb.header(axum::http::header::ACCEPT, ac);
            }
            if method != Method::GET && method != Method::HEAD {
                let max_body = state.thelake.workspaces.config().server.max_body_size;
                let bytes = match to_bytes(req.into_body(), max_body).await {
                    Ok(b) => b,
                    Err(_) => {
                        return gateway_error(StatusCode::PAYLOAD_TOO_LARGE, "Payload too large")
                    }
                };
                if !bytes.is_empty() {
                    rb = rb.body(bytes);
                }
            }
            match rb.send().await {
                Ok(resp) => forward_upstream_response(resp, true).await,
                Err(e) => gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
            }
        }
    }
}
