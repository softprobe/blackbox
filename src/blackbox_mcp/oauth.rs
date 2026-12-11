use crate::auth::ArexAuthMode;
use crate::crypto::{
    decrypt_sp1_aes_gcm, encrypt_sp1_aes_gcm, pkce_s256_challenge, sign_jwt_hs256, verify_jwt_hs256,
};
use crate::gateway::middleware::{
    authenticate_user_bearer, bearer_token, infer_request_origin, GatewayAppState, MCP_JWT_ISSUER,
};
use axum::body::to_bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Request, StatusCode};
use axum::response::Response;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use url::{form_urlencoded, Host, Url};
use uuid::Uuid;

pub const MCP_CLIENT_AUD: &str = "mcp-oauth-client";
pub const MCP_CODE_AUD: &str = "mcp-oauth-code";
pub const MCP_ACCESS_AUD: &str = "mcp-oauth-access";
pub const MCP_REFRESH_AUD: &str = "mcp-oauth-refresh";
pub const MCP_SCOPE: &str = "softprobe";
pub const MCP_ACCESS_TOKEN_TTL_SEC: i64 = 30 * 24 * 3600;
pub const MCP_REFRESH_TOKEN_TTL_SEC: i64 = 365 * 24 * 3600;
const MCP_CORS_ALLOW_HEADERS: &str = "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name";
const MCP_PARAM_HEADER_PREFIX: &[u8] = b"mcp-param-";
const CIMD_FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const CIMD_MAX_BYTES: usize = 64 * 1024;

pub fn mcp_resource_url(origin: &str) -> String {
    format!("{}/mcp", origin.trim_end_matches('/'))
}

pub fn request_origin(headers: &HeaderMap, state: &GatewayAppState) -> String {
    infer_request_origin(headers, state)
        .unwrap_or_else(|| "https://blackbox.softprobe.ai".to_string())
        .trim_end_matches('/')
        .to_string()
}

pub fn apply_mcp_cors(out: &mut HeaderMap, req_headers: &HeaderMap) {
    let origin = req_headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("*");
    if let Ok(hv) = HeaderValue::from_str(origin) {
        out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
    }
    out.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    out.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        mcp_cors_allow_headers(req_headers),
    );
    out.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    out.insert(header::VARY, HeaderValue::from_static("Origin"));
}

/// Browsers do not honor prefix wildcards in `Access-Control-Allow-Headers`, so each
/// requested `Mcp-Param-*` header (one per `x-mcp-header` tool parameter) is echoed by name.
fn mcp_cors_allow_headers(req_headers: &HeaderMap) -> HeaderValue {
    let mut allowed = MCP_CORS_ALLOW_HEADERS.to_string();
    let requested = req_headers
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    for name in requested.split(',').map(str::trim) {
        let is_param = HeaderName::from_bytes(name.as_bytes()).is_ok()
            && name.len() > MCP_PARAM_HEADER_PREFIX.len()
            && name.as_bytes()[..MCP_PARAM_HEADER_PREFIX.len()]
                .eq_ignore_ascii_case(MCP_PARAM_HEADER_PREFIX);
        if is_param {
            allowed.push_str(", ");
            allowed.push_str(name);
        }
    }
    HeaderValue::from_str(&allowed)
        .unwrap_or_else(|_| HeaderValue::from_static(MCP_CORS_ALLOW_HEADERS))
}

pub fn oauth_json(status: StatusCode, body: Value, req_headers: &HeaderMap) -> Response {
    let mut res = axum::response::IntoResponse::into_response((status, axum::Json(body)));
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    apply_mcp_cors(res.headers_mut(), req_headers);
    res
}

pub fn www_authenticate_header(origin: &str) -> String {
    let base = origin.trim_end_matches('/');
    format!("Bearer realm=\"softprobe\", resource_metadata=\"{base}/.well-known/oauth-protected-resource\"")
}

fn is_loopback_http(url: &Url) -> bool {
    url.scheme() == "http"
        && matches!(
            url.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("::1")
        )
}

pub fn is_allowed_redirect_uri(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme == "https" {
        return true;
    }
    if scheme == "http" {
        return is_loopback_http(&parsed);
    }
    !matches!(scheme.as_str(), "javascript" | "data" | "file" | "vbscript")
}

pub fn matches_registered_redirect_uri(registered: &[String], candidate_raw: &str) -> bool {
    if registered.iter().any(|u| u == candidate_raw) {
        return true;
    }
    let Ok(cand) = Url::parse(candidate_raw) else {
        return false;
    };
    if !is_loopback_http(&cand) {
        return false;
    }
    for reg_raw in registered {
        let Ok(reg) = Url::parse(reg_raw) else {
            continue;
        };
        if is_loopback_http(&reg)
            && reg.host_str() == cand.host_str()
            && reg.path() == cand.path()
            && reg.query() == cand.query()
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Serialize, Deserialize)]
struct ClientRegistrationClaims {
    iss: String,
    aud: String,
    redirect_uris: Vec<String>,
    #[serde(default)]
    client_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    application_type: Option<ApplicationType>,
    iat: i64,
    exp: i64,
    #[serde(default)]
    jti: Option<String>,
}

/// OIDC `application_type` (SEP-837) accepted at registration.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ApplicationType {
    Web,
    Native,
}

#[derive(Debug, Serialize, Deserialize)]
struct SealedAuthCode {
    typ: String,
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    resource: String,
    sub: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    exp: i64,
    iat: i64,
    jti: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct SealedRefreshToken {
    typ: String,
    sub: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    client_id: String,
    resource: String,
    iat: i64,
    exp: i64,
    jti: String,
}

#[derive(Debug, Serialize)]
struct AccessTokenClaims<'a> {
    iss: &'a str,
    aud: &'a str,
    sub: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<&'a str>,
    client_id: &'a str,
    resource: &'a str,
    scope: &'static str,
    iat: i64,
    exp: i64,
    jti: String,
}

fn is_valid_pkce_challenge(s: &str) -> bool {
    (43..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_pkce_verifier(s: &str) -> bool {
    (43..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

fn consume_oauth_jti(state: &GatewayAppState, jti: &str, exp: i64, now: i64) -> bool {
    let key = jti.trim();
    if key.is_empty() {
        return false;
    }
    state.gateway.consumed_oauth_jtis.retain(|_, v| *v >= now);
    match state.gateway.consumed_oauth_jtis.entry(key.to_string()) {
        dashmap::mapref::entry::Entry::Occupied(_) => false,
        dashmap::mapref::entry::Entry::Vacant(v) => {
            v.insert(exp);
            true
        }
    }
}

fn verify_client(secret: &str, client_id: &str) -> Option<ClientRegistrationClaims> {
    let now = Utc::now().timestamp();
    let claims = verify_jwt_hs256::<ClientRegistrationClaims>(client_id, secret, now).ok()?;
    if claims.iss == MCP_JWT_ISSUER
        && claims.aud == MCP_CLIENT_AUD
        && !claims.redirect_uris.is_empty()
        && claims
            .redirect_uris
            .iter()
            .all(|u| is_allowed_redirect_uri(u))
    {
        Some(claims)
    } else {
        None
    }
}

/// A `client_id` containing `://` is a Client ID Metadata Document URL; anything else is a DCR client JWT.
async fn resolve_client(
    state: &GatewayAppState,
    secret: &str,
    client_id: &str,
) -> Option<ClientRegistrationClaims> {
    if client_id.contains("://") {
        cimd_client_url(client_id)?;
        fetch_cimd_client(&state.gateway.http_client, client_id).await
    } else {
        verify_client(secret, client_id)
    }
}

/// CIMD `client_id` must be an https URL with a path and a DNS host (no IP literals or
/// `localhost`, so the fetch cannot be pointed at internal services by address).
fn cimd_client_url(client_id: &str) -> Option<Url> {
    let url = Url::parse(client_id).ok()?;
    let host_ok = match url.host() {
        Some(Host::Domain(d)) => !d.eq_ignore_ascii_case("localhost"),
        _ => false,
    };
    (url.scheme() == "https"
        && host_ok
        && url.path().len() > 1
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

async fn fetch_cimd_client(
    http: &reqwest::Client,
    client_id: &str,
) -> Option<ClientRegistrationClaims> {
    let mut resp = http
        .get(client_id)
        .header(header::ACCEPT, "application/json")
        .timeout(CIMD_FETCH_TIMEOUT)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if body.len() + chunk.len() > CIMD_MAX_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    let doc: Value = serde_json::from_slice(&body).ok()?;
    if doc.get("client_id").and_then(Value::as_str) != Some(client_id) {
        return None;
    }
    let redirect_uris: Vec<String> = doc
        .get("redirect_uris")?
        .as_array()?
        .iter()
        .map(|u| u.as_str().map(str::to_string))
        .collect::<Option<_>>()?;
    if redirect_uris.is_empty() || !redirect_uris.iter().all(|u| is_allowed_redirect_uri(u)) {
        return None;
    }
    let now = Utc::now().timestamp();
    Some(ClientRegistrationClaims {
        iss: MCP_JWT_ISSUER.to_string(),
        aud: MCP_CLIENT_AUD.to_string(),
        redirect_uris,
        client_name: doc
            .get("client_name")
            .and_then(Value::as_str)
            .map(|s| s.chars().take(120).collect()),
        application_type: None,
        iat: now,
        exp: now + MCP_REFRESH_TOKEN_TTL_SEC,
        jti: None,
    })
}

pub async fn oauth_options_handler(headers: HeaderMap) -> Response {
    let mut res = axum::response::IntoResponse::into_response(StatusCode::NO_CONTENT);
    apply_mcp_cors(res.headers_mut(), &headers);
    res
}

pub async fn protected_resource_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
) -> Response {
    let origin = request_origin(&headers, &state);
    let body = json!({
        "resource": mcp_resource_url(&origin),
        "authorization_servers": [origin],
        "bearer_methods_supported": ["header"],
        "scopes_supported": [MCP_SCOPE],
    });
    oauth_json(StatusCode::OK, body, &headers)
}

pub async fn authorization_server_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
) -> Response {
    let origin = request_origin(&headers, &state);
    let body = json!({
        "issuer": origin,
        "authorization_endpoint": format!("{origin}/oauth/authorize"),
        "token_endpoint": format!("{origin}/oauth/token"),
        "registration_endpoint": format!("{origin}/oauth/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "scopes_supported": [MCP_SCOPE],
        "client_id_metadata_document_supported": true,
        "authorization_response_iss_parameter_supported": true,
    });
    oauth_json(StatusCode::OK, body, &headers)
}

pub async fn oauth_register_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    let uris: Vec<String> = body
        .get("redirect_uris")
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
    if uris.is_empty() {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_client_metadata", "error_description": "redirect_uris required" }),
            &headers,
        );
    }
    for uri in &uris {
        if !is_allowed_redirect_uri(uri) {
            return oauth_json(
                StatusCode::BAD_REQUEST,
                json!({ "error": "invalid_client_metadata", "error_description": format!("redirect_uri not allowed: {uri}") }),
                &headers,
            );
        }
    }
    let client_name = body
        .get("client_name")
        .and_then(Value::as_str)
        .map(|s| s.chars().take(120).collect::<String>())
        .unwrap_or_else(|| "mcp-client".to_string());
    let application_type = match body.get("application_type") {
        None | Some(Value::Null) => None,
        Some(v) => match serde_json::from_value::<ApplicationType>(v.clone()) {
            Ok(t) => Some(t),
            Err(_) => {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_client_metadata", "error_description": "application_type must be \"web\" or \"native\"" }),
                    &headers,
                )
            }
        },
    };
    let now = Utc::now().timestamp();
    let claims = ClientRegistrationClaims {
        iss: MCP_JWT_ISSUER.to_string(),
        aud: MCP_CLIENT_AUD.to_string(),
        redirect_uris: uris.clone(),
        client_name: Some(client_name),
        application_type,
        iat: now,
        exp: now + MCP_REFRESH_TOKEN_TTL_SEC,
        jti: Some(Uuid::new_v4().to_string()),
    };
    let Some(secret) = state.try_assertion_secret() else {
        return oauth_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "server_error", "error_description": "Assertion secret is not configured" }),
            &headers,
        );
    };
    let client_id = match sign_jwt_hs256(&claims, secret) {
        Ok(t) => t,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    let mut registered = json!({
        "client_id": client_id,
        "client_id_issued_at": now,
        "redirect_uris": uris,
    });
    if let Some(t) = application_type {
        registered["application_type"] = json!(t);
    }
    oauth_json(StatusCode::CREATED, registered, &headers)
}

pub async fn oauth_complete_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    let origin = request_origin(&headers, &state);
    let token = bearer_token(&headers);
    if token.is_empty() && state.gateway.config.auth_mode != ArexAuthMode::Local {
        return oauth_json(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "unauthorized", "error_description": "Bearer required" }),
            &headers,
        );
    }

    let client_id = body
        .get("client_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let redirect_uri = body
        .get("redirect_uri")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let code_challenge = body
        .get("code_challenge")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let method = body
        .get("code_challenge_method")
        .and_then(Value::as_str)
        .unwrap_or("S256")
        .to_ascii_uppercase();
    let req_state = body.get("state").and_then(Value::as_str);
    let resource = body.get("resource").and_then(Value::as_str);

    let Some(secret) = state.try_assertion_secret() else {
        return oauth_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "server_error", "error_description": "Assertion secret is not configured" }),
            &headers,
        );
    };
    let Some(client) = resolve_client(&state, secret, client_id).await else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "Invalid client_id" }),
            &headers,
        );
    };
    if !matches_registered_redirect_uri(&client.redirect_uris, redirect_uri)
        || !is_allowed_redirect_uri(redirect_uri)
    {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "redirect_uri not registered for client" }),
            &headers,
        );
    }
    if method != "S256" || !is_valid_pkce_challenge(code_challenge) {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "Valid S256 code_challenge required" }),
            &headers,
        );
    }
    let expected_resource = mcp_resource_url(&origin);
    if let Some(res) = resource {
        if res.trim_end_matches('/') != expected_resource {
            return oauth_json(
                StatusCode::BAD_REQUEST,
                json!({ "error": "invalid_request", "error_description": format!("resource must be {expected_resource}") }),
                &headers,
            );
        }
    }

    let (sub, email) = if state.gateway.config.auth_mode == ArexAuthMode::Local && token.is_empty()
    {
        ("local-user".to_string(), None)
    } else if state.is_fixture_mode() && token == crate::gateway::config::FIXTURE_BEARER_TOKEN {
        (crate::gateway::config::FIXTURE_USER_UUID.to_string(), None)
    } else {
        match authenticate_user_bearer(&state, &token, Some(&origin)).await {
            Some(user) if user.workspace_id.is_none() => (user.id, user.email),
            _ => {
                return oauth_json(
                    StatusCode::UNAUTHORIZED,
                    json!({ "error": "unauthorized", "error_description": "Invalid or expired user access token" }),
                    &headers,
                );
            }
        }
    };

    let now = Utc::now().timestamp();
    let sealed = SealedAuthCode {
        typ: MCP_CODE_AUD.to_string(),
        client_id: client_id.to_string(),
        redirect_uri: redirect_uri.to_string(),
        code_challenge: code_challenge.to_string(),
        resource: expected_resource,
        sub,
        email,
        exp: now + 60,
        iat: now,
        jti: Uuid::new_v4().to_string(),
    };
    let sealed_json = match serde_json::to_string(&sealed) {
        Ok(s) => s,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    let code = match encrypt_sp1_aes_gcm(&sealed_json, secret) {
        Ok(c) => c,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    let Ok(mut redir) = Url::parse(redirect_uri) else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "Invalid redirect_uri" }),
            &headers,
        );
    };
    {
        let mut pairs = redir.query_pairs_mut();
        pairs.append_pair("code", &code);
        pairs.append_pair("iss", &origin);
        if let Some(st) = req_state {
            pairs.append_pair("state", st);
        }
    }
    oauth_json(
        StatusCode::OK,
        json!({ "redirect_url": redir.as_str() }),
        &headers,
    )
}

pub async fn oauth_deny_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    let client_id = body
        .get("client_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let redirect_uri = body
        .get("redirect_uri")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let req_state = body.get("state").and_then(Value::as_str);

    let Some(secret) = state.try_assertion_secret() else {
        return oauth_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "server_error", "error_description": "Assertion secret is not configured" }),
            &headers,
        );
    };
    let Some(client) = resolve_client(&state, secret, client_id).await else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "Invalid client_id" }),
            &headers,
        );
    };
    if !matches_registered_redirect_uri(&client.redirect_uris, redirect_uri)
        || !is_allowed_redirect_uri(redirect_uri)
    {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "redirect_uri not registered" }),
            &headers,
        );
    }
    let Ok(mut redir) = Url::parse(redirect_uri) else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "error_description": "Invalid redirect_uri" }),
            &headers,
        );
    };
    {
        let mut pairs = redir.query_pairs_mut();
        pairs.append_pair("error", "access_denied");
        pairs.append_pair("iss", &request_origin(&headers, &state));
        if let Some(st) = req_state {
            pairs.append_pair("state", st);
        }
    }
    oauth_json(
        StatusCode::OK,
        json!({ "redirect_url": redir.as_str() }),
        &headers,
    )
}

pub async fn oauth_token_handler(
    State(state): State<GatewayAppState>,
    req: Request<axum::body::Body>,
) -> Response {
    let headers = req.headers().clone();
    let origin = request_origin(&headers, &state);
    let max_body = state.thelake.workspaces.config().server.max_body_size;
    let ctype = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let Ok(bytes) = to_bytes(req.into_body(), max_body).await else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_grant", "error_description": "Body read error" }),
            &headers,
        );
    };
    let body_obj: serde_json::Map<String, Value> =
        if ctype.contains("application/x-www-form-urlencoded") {
            let mut m = serde_json::Map::new();
            for (k, v) in form_urlencoded::parse(&bytes) {
                m.insert(k.into_owned(), Value::String(v.into_owned()));
            }
            m
        } else {
            serde_json::from_slice::<serde_json::Map<String, Value>>(&bytes).unwrap_or_default()
        };

    let Some(secret) = state.try_assertion_secret() else {
        return oauth_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "server_error", "error_description": "Assertion secret is not configured" }),
            &headers,
        );
    };
    let client_id = body_obj
        .get("client_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(client) = resolve_client(&state, secret, client_id).await else {
        return oauth_json(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_grant", "error_description": "invalid_client" }),
            &headers,
        );
    };
    let expected_resource = mcp_resource_url(&origin);
    let now = Utc::now().timestamp();
    let grant_type = body_obj
        .get("grant_type")
        .and_then(Value::as_str)
        .unwrap_or("");

    let (sub, email) = match grant_type {
        "authorization_code" => {
            let code = body_obj.get("code").and_then(Value::as_str).unwrap_or("");
            let redirect_uri = body_obj
                .get("redirect_uri")
                .and_then(Value::as_str)
                .unwrap_or("");
            let verifier = body_obj
                .get("code_verifier")
                .and_then(Value::as_str)
                .unwrap_or("");
            if code.is_empty() || redirect_uri.is_empty() || !is_valid_pkce_verifier(verifier) {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "code, redirect_uri, and valid code_verifier are required" }),
                    &headers,
                );
            }
            if !matches_registered_redirect_uri(&client.redirect_uris, redirect_uri) {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            }
            let Ok(raw_payload) = decrypt_sp1_aes_gcm(code, secret) else {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            };
            let Ok(payload) = serde_json::from_str::<SealedAuthCode>(&raw_payload) else {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            };
            if payload.typ != MCP_CODE_AUD
                || payload.exp < now
                || payload.client_id != client_id
                || payload.redirect_uri != redirect_uri
                || payload.resource.trim_end_matches('/') != expected_resource
                || pkce_s256_challenge(verifier) != payload.code_challenge
                || payload.sub.trim().is_empty()
                || !consume_oauth_jti(&state, &payload.jti, payload.exp, now)
            {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            }
            (payload.sub.trim().to_string(), payload.email)
        }
        "refresh_token" => {
            let tok = body_obj
                .get("refresh_token")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Ok(raw_payload) = decrypt_sp1_aes_gcm(tok, secret) else {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            };
            let Ok(payload) = serde_json::from_str::<SealedRefreshToken>(&raw_payload) else {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            };
            if payload.typ != MCP_REFRESH_AUD
                || payload.exp < now
                || payload.client_id != client_id
                || payload.resource.trim_end_matches('/') != expected_resource
                || payload.sub.trim().is_empty()
                || !consume_oauth_jti(&state, &payload.jti, payload.exp, now)
            {
                return oauth_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "invalid_grant" }),
                    &headers,
                );
            }
            (payload.sub.trim().to_string(), payload.email)
        }
        _ => {
            return oauth_json(
                StatusCode::BAD_REQUEST,
                json!({ "error": "invalid_grant", "error_description": "unsupported_grant_type" }),
                &headers,
            )
        }
    };

    let access_claims = AccessTokenClaims {
        iss: MCP_JWT_ISSUER,
        aud: MCP_ACCESS_AUD,
        sub: &sub,
        email: email.as_deref(),
        client_id,
        resource: &expected_resource,
        scope: MCP_SCOPE,
        iat: now,
        exp: now + MCP_ACCESS_TOKEN_TTL_SEC,
        jti: Uuid::new_v4().to_string(),
    };
    let access_token = match sign_jwt_hs256(&access_claims, secret) {
        Ok(t) => t,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    let refresh_payload = SealedRefreshToken {
        typ: MCP_REFRESH_AUD.to_string(),
        sub,
        email,
        client_id: client_id.to_string(),
        resource: expected_resource,
        iat: now,
        exp: now + MCP_REFRESH_TOKEN_TTL_SEC,
        jti: Uuid::new_v4().to_string(),
    };
    let refresh_json = match serde_json::to_string(&refresh_payload) {
        Ok(s) => s,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    let refresh_token = match encrypt_sp1_aes_gcm(&refresh_json, secret) {
        Ok(t) => t,
        Err(e) => {
            return oauth_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "server_error", "error_description": e.to_string() }),
                &headers,
            )
        }
    };
    oauth_json(
        StatusCode::OK,
        json!({
            "access_token": access_token,
            "token_type": "bearer",
            "expires_in": MCP_ACCESS_TOKEN_TTL_SEC,
            "scope": MCP_SCOPE,
            "refresh_token": refresh_token,
        }),
        &headers,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn serve(body: ResponseTemplate) -> (MockServer, String) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/client.json"))
            .respond_with(body)
            .mount(&server)
            .await;
        let url = format!("{}/client.json", server.uri());
        (server, url)
    }

    fn doc(client_id: &str, redirect_uris: Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(json!({
            "client_id": client_id,
            "client_name": "Fake CIMD client",
            "redirect_uris": redirect_uris,
        }))
    }

    #[tokio::test]
    async fn cimd_document_with_matching_client_id_is_accepted() {
        let server = MockServer::start().await;
        let url = format!("{}/client.json", server.uri());
        Mock::given(method("GET"))
            .and(path("/client.json"))
            .respond_with(doc(&url, json!(["http://127.0.0.1:4444/callback"])))
            .mount(&server)
            .await;
        let client = fetch_cimd_client(&reqwest::Client::new(), &url)
            .await
            .expect("accepted");
        assert_eq!(client.redirect_uris, ["http://127.0.0.1:4444/callback"]);
        assert_eq!(client.client_name.as_deref(), Some("Fake CIMD client"));
    }

    #[tokio::test]
    async fn cimd_document_with_other_client_id_is_rejected() {
        let (_server, url) = serve(doc(
            "https://other.example.test/client.json",
            json!(["http://127.0.0.1:4444/callback"]),
        ))
        .await;
        assert!(fetch_cimd_client(&reqwest::Client::new(), &url)
            .await
            .is_none());
    }

    #[tokio::test]
    async fn cimd_document_with_bad_redirect_uris_is_rejected() {
        for uris in [
            json!([]),
            json!(["javascript:alert(1)"]),
            json!("x"),
            json!([1]),
        ] {
            let server = MockServer::start().await;
            let url = format!("{}/client.json", server.uri());
            Mock::given(method("GET"))
                .and(path("/client.json"))
                .respond_with(doc(&url, uris.clone()))
                .mount(&server)
                .await;
            assert!(
                fetch_cimd_client(&reqwest::Client::new(), &url)
                    .await
                    .is_none(),
                "{uris}"
            );
        }
    }

    #[tokio::test]
    async fn cimd_oversized_or_failed_fetch_is_rejected() {
        let padding = "a".repeat(CIMD_MAX_BYTES);
        let (_big, url) = serve(
            ResponseTemplate::new(200).set_body_json(json!({ "client_id": "x", "pad": padding })),
        )
        .await;
        assert!(fetch_cimd_client(&reqwest::Client::new(), &url)
            .await
            .is_none());
        let (_missing, url) = serve(ResponseTemplate::new(404)).await;
        assert!(fetch_cimd_client(&reqwest::Client::new(), &url)
            .await
            .is_none());
    }

    #[test]
    fn cimd_client_id_must_be_https_url_with_path_and_dns_host() {
        assert!(cimd_client_url("https://app.example.com/client.json").is_some());
        assert!(cimd_client_url("https://app.example.com:8443/a/b").is_some());
        for bad in [
            "http://app.example.com/client.json",
            "https://app.example.com",
            "https://app.example.com/",
            "https://app.example.com/c#frag",
            "https://u:p@app.example.com/c",
            "https://127.0.0.1/c",
            "https://[::1]/c",
            "https://localhost/c",
            "not a url",
        ] {
            assert!(cimd_client_url(bad).is_none(), "{bad}");
        }
    }
}
