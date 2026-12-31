use crate::auth::ArexAuthMode;
use crate::crypto::{
    decode_jwt_payload_unverified, is_workspace_uuid, sha256_hex, sign_jwt_hs256, verify_jwt_hs256,
    JwtAudience, DEV_ASSERTION_SECRET,
};
use crate::gateway::agents::CaptureSettingsRecord;
use crate::gateway::config::{
    CachedSupabaseUser, GatewayState, DEFAULT_LOCAL_WORKSPACE_UUID, FIXTURE_BEARER_TOKEN,
    FIXTURE_USER_UUID, FIXTURE_WORKSPACE_UUID,
};
use crate::gateway::repo::{
    AgentRow, EvalFindingRow, GatewayRepository, PolicyRecommendationRow, PolicyRow, PolicyRuleRow,
    PolicySourceRow, ResolvedIngestionKey, WorkspaceIngestionKeyRow,
};
use axum::extract::{FromRequestParts, State};
use axum::http::header::{HeaderName, HeaderValue};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use softprobe_runtime::api::AppState;
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::softprobe_assertion::{
    is_ingestion_key_resolve_configured, resolve_ingestion_key, verify_softprobe_assertion,
    IngestionKeyResolveError, SoftprobeAssertionClaims, ASSERTION_HEADER, DEFAULT_AUD, DEFAULT_ISS,
};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use uuid::Uuid;

pub const DEMO_HEADER: &str = "x-softprobe-demo";
pub const TENANT_HINT_HEADER: &str = "x-sp-tenant-id";
pub const MCP_JWT_ISSUER: &str = "softprobe-explorer-mcp";
pub const INTERNAL_THELAKE_ISS: &str = "softprobe-thelake";
pub const INTERNAL_EXPLORER_AUD: &str = "sp-explorer";

const SPOOFABLE_HEADERS: &[&str] = &[
    TENANT_HINT_HEADER,
    "x-user-id",
    "x-user-email",
    "x-tenant-id",
    "x-workspace-id",
    "x-softprobe-user",
    "x-softprobe-tenant",
];

#[derive(Clone)]
pub struct GatewayAppState {
    pub gateway: GatewayState,
    pub thelake: AppState,
    pub thelake_router: Router,
    pub fixtures: Arc<RwLock<GatewayFixtureStore>>,
}

impl GatewayAppState {
    pub fn new(gateway: GatewayState, thelake: AppState, thelake_router: Router) -> Self {
        Self {
            gateway,
            thelake,
            thelake_router,
            fixtures: Arc::new(RwLock::new(GatewayFixtureStore::seeded())),
        }
    }

    pub fn try_assertion_secret(&self) -> Option<&str> {
        let s = self.gateway.config.assertion_hmac_secret.trim();
        if self.is_local_mode() || self.is_fixture_mode() {
            if s.is_empty() {
                Some(DEV_ASSERTION_SECRET)
            } else {
                Some(s)
            }
        } else if s.is_empty() || s == DEV_ASSERTION_SECRET {
            None
        } else {
            Some(s)
        }
    }

    pub fn repo(&self) -> Option<&GatewayRepository> {
        self.gateway.repo.as_ref()
    }

    pub fn is_fixture_mode(&self) -> bool {
        self.gateway.config.dev_fixtures
    }

    pub fn is_local_mode(&self) -> bool {
        self.gateway.config.auth_mode == ArexAuthMode::Local
    }

    pub async fn ensure_local_workspace_row(
        &self,
        workspace_id: Uuid,
    ) -> Result<(), Box<Response>> {
        if let Some(repo) = self.repo() {
            let name = if workspace_id == self.gateway.config.local_workspace_id.as_uuid() {
                "Local Workspace"
            } else {
                "Workspace"
            };
            repo.ensure_local_workspace(workspace_id, name)
                .await
                .map_err(|e| {
                    Box::new(gateway_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        e.to_string(),
                    ))
                })?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct FixtureWorkspace {
    pub id: Uuid,
    pub name: String,
    pub status: String,
    pub role: String,
}

#[derive(Debug, Clone)]
pub struct FixtureWorkspaceKey {
    pub row: WorkspaceIngestionKeyRow,
    pub key_hash: String,
    pub key_ciphertext: Option<String>,
    pub plaintext: Option<String>,
    pub created_by: String,
}

#[derive(Debug, Clone)]
pub struct FixtureAgentEntry {
    pub row: AgentRow,
    pub key_hash: Option<String>,
    pub key_ciphertext: Option<String>,
    pub plaintext: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FixturePolicyBundle {
    pub policy: PolicyRow,
    pub agent_ids: Vec<String>,
    pub sources: Vec<PolicySourceRow>,
    pub rules: Vec<PolicyRuleRow>,
    pub recommendations: Vec<PolicyRecommendationRow>,
}

#[derive(Debug, Clone, Default)]
pub struct GatewayFixtureStore {
    pub workspaces: Vec<FixtureWorkspace>,
    pub memberships: HashMap<String, Vec<Uuid>>,
    pub selections: HashMap<String, Uuid>,
    pub workspace_keys: HashMap<Uuid, Vec<FixtureWorkspaceKey>>,
    pub agents: Vec<FixtureAgentEntry>,
    pub capture_settings: HashMap<(Uuid, String), CaptureSettingsRecord>,
    pub findings: HashMap<(Uuid, String), EvalFindingRow>,
    pub policies: HashMap<(Uuid, String), FixturePolicyBundle>,
}

impl GatewayFixtureStore {
    pub fn seeded() -> Self {
        let mut store = Self::default();
        if let (Ok(ws_id), Ok(user_id)) = (
            Uuid::parse_str(FIXTURE_WORKSPACE_UUID),
            Uuid::parse_str(FIXTURE_USER_UUID),
        ) {
            store.workspaces.push(FixtureWorkspace {
                id: ws_id,
                name: "Explorer demo workspace".to_string(),
                status: "active".to_string(),
                role: "owner".to_string(),
            });
            store.memberships.insert(user_id.to_string(), vec![ws_id]);
            store.selections.insert(user_id.to_string(), ws_id);
        }
        store
    }

    pub fn resolve_ingestion_key(&self, raw_key: &str) -> Option<ResolvedIngestionKey> {
        let trimmed = raw_key.trim();
        let key_hash = sha256_hex(trimmed.as_bytes());
        for keys in self.workspace_keys.values() {
            for k in keys {
                if k.row.revoked_at.is_none()
                    && (k.key_hash == key_hash || k.plaintext.as_deref() == Some(trimmed))
                {
                    return Some(ResolvedIngestionKey {
                        workspace_id: k.row.workspace_id,
                        created_by: k.created_by.clone(),
                        key_id: Some(k.row.key_id),
                        key_name: Some(k.row.name.clone()),
                        agent_id: None,
                        agent_name: None,
                    });
                }
            }
        }
        for agent in &self.agents {
            if agent.key_hash.as_deref() == Some(key_hash.as_str())
                || agent.plaintext.as_deref() == Some(trimmed)
            {
                return Some(ResolvedIngestionKey {
                    workspace_id: agent.row.workspace_id,
                    created_by: agent.row.workspace_id.to_string(),
                    key_id: None,
                    key_name: None,
                    agent_id: Some(agent.row.id.clone()),
                    agent_name: Some(agent.row.name.clone()),
                });
            }
        }
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayAssertionClaims {
    pub iss: String,
    pub aud: JwtAudience,
    pub sub: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exp: Option<i64>,
}

/// In-process MCP tool calls set this request extension to scope a single
/// gateway request to a workspace without mutating selected-workspace state.
/// External HTTP clients cannot set request extensions, so this is not spoofable.
#[derive(Debug, Clone, Copy)]
pub struct McpWorkspaceOverride(pub Uuid);

#[derive(Debug, Clone)]
pub struct GatewayIdentity {
    pub sub: String,
    pub email: Option<String>,
    pub workspace_id: Option<Uuid>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub capabilities: Vec<String>,
    pub roles: Vec<String>,
    pub workspace_pinned: bool,
}

impl GatewayIdentity {
    pub fn user_uuid(&self) -> Option<Uuid> {
        Uuid::parse_str(self.sub.trim()).ok()
    }

    pub fn is_ingestion_key(&self) -> bool {
        self.agent_id.is_some() || self.capabilities.iter().any(|c| c == "ingest")
    }
}

impl FromRequestParts<GatewayAppState> for GatewayIdentity {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &GatewayAppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(ext) = parts.extensions.get::<GatewayIdentity>() {
            return Ok(ext.clone());
        }
        let raw = parts
            .headers
            .get(ASSERTION_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                gateway_error(StatusCode::UNAUTHORIZED, "Missing X-Softprobe-Assertion")
            })?;

        let secret = state.try_assertion_secret().ok_or_else(|| {
            gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Assertion secret is not configured",
            )
        })?;
        verify_gateway_assertion(raw, secret)
            .ok_or_else(|| gateway_error(StatusCode::UNAUTHORIZED, "Invalid Softprobe assertion"))
    }
}

pub fn verify_gateway_assertion(token: &str, secret: &str) -> Option<GatewayIdentity> {
    let now = Utc::now().timestamp();
    let claims: GatewayAssertionClaims = verify_jwt_hs256(token, secret, now).ok()?;
    if claims.iss != DEFAULT_ISS
        || !claims.aud.contains(DEFAULT_AUD)
        || claims.sub.trim().is_empty()
    {
        return None;
    }
    let workspace_id = claims
        .workspace_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s.trim()).ok());
    Some(GatewayIdentity {
        sub: claims.sub,
        email: claims.email,
        workspace_id,
        agent_id: claims.agent_id,
        agent_name: claims.agent_name,
        capabilities: claims.capabilities.unwrap_or_default(),
        roles: claims.roles.unwrap_or_default(),
        workspace_pinned: claims.workspace_pinned.unwrap_or(false),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn mint_gateway_assertion(
    sub: &str,
    workspace_id: Option<Uuid>,
    email: Option<&str>,
    roles: Vec<String>,
    capabilities: Option<Vec<String>>,
    agent_id: Option<&str>,
    agent_name: Option<&str>,
    workspace_pinned: bool,
    secret: &str,
) -> Result<String, anyhow::Error> {
    let now = Utc::now().timestamp();
    let claims = GatewayAssertionClaims {
        iss: DEFAULT_ISS.to_string(),
        aud: JwtAudience::One(DEFAULT_AUD.to_string()),
        sub: sub.to_string(),
        workspace_id: workspace_id.map(|w| w.to_string()),
        roles: if roles.is_empty() {
            Some(vec!["member".to_string()])
        } else {
            Some(roles)
        },
        capabilities,
        email: email.map(str::to_string),
        agent_id: agent_id.map(str::to_string),
        agent_name: agent_name.map(str::to_string),
        workspace_pinned: if workspace_pinned { Some(true) } else { None },
        exp: Some(now + 300),
    };
    sign_jwt_hs256(&claims, secret)
}

pub(crate) fn request_has_body_framing(headers: &HeaderMap) -> bool {
    let has_nonzero_content_length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .is_some_and(|len| len > 0);
    has_nonzero_content_length || headers.contains_key(header::TRANSFER_ENCODING)
}

pub(crate) fn with_connection_close_if_unread_body(has_body: bool, mut res: Response) -> Response {
    if has_body && !res.headers().contains_key(header::CONNECTION) {
        res.headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    res
}

pub fn gateway_json(status: StatusCode, payload: Value) -> Response {
    let mut res = (status, Json(payload)).into_response();
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

pub fn gateway_error(status: StatusCode, message: impl Into<String>) -> Response {
    gateway_json(status, json!({ "message": message.into() }))
}

pub fn gateway_error_with_code(
    status: StatusCode,
    message: impl Into<String>,
    code: &str,
) -> Response {
    gateway_json(status, json!({ "message": message.into(), "code": code }))
}

pub fn is_opaque_ingestion_key(token: &str) -> bool {
    let t = token.trim();
    if !t.starts_with("spk_") || t.contains('.') {
        return false;
    }
    let suffix = &t[4..];
    suffix.len() >= 24
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, rest) = raw.split_once(char::is_whitespace)?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let tok = rest.trim();
    if tok.is_empty() {
        None
    } else {
        Some(tok.to_string())
    }
}

pub fn bearer_token(headers: &HeaderMap) -> String {
    extract_bearer_token(headers).unwrap_or_default()
}

pub fn is_allowed_demo_read_request(pathname: &str, method: &Method) -> bool {
    let p = pathname.trim_end_matches('/');
    let p = if p.is_empty() { "/" } else { p };
    if *method == Method::GET
        && (p == "/api/ops/findings"
            || p.starts_with("/api/ops/findings/")
            || p == "/api/ops/policies"
            || p.starts_with("/api/ops/policies/")
            || p == "/api/agents")
    {
        return true;
    }

    if *method == Method::GET {
        if p.starts_with("/v1/sessions/")
            || p.starts_with("/v1/traces/")
            || p.starts_with("/v1/spans/")
            || p == "/v1/fields"
            || p.starts_with("/v1/fields/")
            || p == "/v1/score-configs"
            || p == "/api/search"
            || p == "/api/search/tags"
        {
            return true;
        }
        if let Some(rest) = p.strip_prefix("/api/search/tag/") {
            return rest.ends_with("/values") && !rest.trim_end_matches("/values").contains('/');
        }
        if let Some(rest) = p.strip_prefix("/api/traces/") {
            return !rest.is_empty() && !rest.contains('/');
        }
        if let Some(rest) = p.strip_prefix("/api/v2/traces/") {
            return !rest.is_empty() && !rest.contains('/');
        }
        return false;
    }
    if *method == Method::POST {
        return matches!(
            p,
            "/v1/sessions/search"
                | "/v1/sessions/details"
                | "/v1/traces/search"
                | "/v1/traces/details"
                | "/v1/spans/search"
        );
    }
    false
}

pub fn is_ingestion_key_ingest_request(pathname: &str, method: &Method) -> bool {
    if !matches!(*method, Method::POST | Method::OPTIONS) {
        return false;
    }
    let canonical = pathname.trim_end_matches('/');
    matches!(
        canonical,
        "/v1/traces" | "/v1/logs" | "/v1/metrics" | "/v1/scores"
    )
}

pub fn gateway_applies(pathname: &str) -> bool {
    if !pathname.starts_with("/api/") {
        return false;
    }
    if pathname == "/api/auth/config" {
        return false;
    }
    if pathname.starts_with("/api/internal/") {
        return false;
    }
    if pathname.starts_with("/api/integrations/slack/oauth/callback") {
        return false;
    }
    true
}

pub fn gateway_allows_without_workspace(pathname: &str, method: &Method) -> bool {
    let p = pathname.trim_end_matches('/');
    let p = if p.is_empty() { "/" } else { p };
    if p == "/api/workspaces" {
        return true;
    }
    if *method == Method::POST && p == "/api/invites/accept" {
        return true;
    }
    if *method == Method::DELETE && p == "/api/account" {
        return true;
    }
    if *method == Method::POST {
        if let Some(rest) = p.strip_prefix("/api/workspaces/") {
            if let Some(ws) = rest
                .strip_suffix("/select")
                .or_else(|| rest.strip_suffix("/review-access"))
            {
                return !ws.is_empty() && !ws.contains('/');
            }
        }
    }
    false
}

pub fn is_disallowed_for_workspace_pinned_token(
    pathname: &str,
    method: &Method,
    pinned_workspace_id: Uuid,
) -> bool {
    let p = pathname.trim_end_matches('/');
    let p = if p.is_empty() { "/" } else { p };
    if p == "/api/account" || p == "/api/invites" || p.starts_with("/api/invites/") {
        return true;
    }
    if p == "/api/workspaces" {
        return *method != Method::GET;
    }
    if let Some(rest) = p.strip_prefix("/api/workspaces/") {
        let mut split = rest.splitn(2, '/');
        let raw_ws = split.next().unwrap_or("");
        let subpath = split.next().unwrap_or("");
        let Ok(target_ws) = Uuid::parse_str(raw_ws) else {
            return true;
        };
        if target_ws != pinned_workspace_id {
            return true;
        }
        if subpath == "ingestion-keys" || subpath.starts_with("ingestion-keys/") {
            return !matches!(*method, Method::GET | Method::POST | Method::DELETE);
        }
        return *method != Method::GET;
    }
    (p == "/api/lisa/instances" || p.starts_with("/api/lisa/instances/")) && *method != Method::GET
}

pub fn mcp_workspace_override_allowed(
    memberships: &[Uuid],
    override_ws: Uuid,
    local_workspace: Option<Uuid>,
) -> bool {
    if let Some(local) = local_workspace {
        return override_ws == local;
    }
    memberships.contains(&override_ws)
}

pub fn pick_workspace_id(memberships: &[Uuid], selected: Option<Uuid>) -> (Option<Uuid>, bool) {
    if memberships.is_empty() {
        return (None, false);
    }
    if let Some(sel) = selected {
        if memberships.contains(&sel) {
            return (Some(sel), false);
        }
    }
    if memberships.len() == 1 {
        return (Some(memberships[0]), false);
    }
    (None, true)
}

#[derive(Debug, Clone)]
pub struct AuthenticatedUser {
    pub id: String,
    pub email: Option<String>,
    pub workspace_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
struct McpJwtClaims {
    iss: String,
    #[serde(default)]
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    aud: Option<Value>,
    #[serde(default)]
    resource: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SupabaseJwtClaims {
    #[serde(default)]
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    aud: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct SupabaseAuthUserResponse {
    id: Option<String>,
    email: Option<String>,
}

fn audience_matches(aud: &Option<Value>, expected: &str) -> bool {
    let Some(val) = aud else {
        return false;
    };
    match val {
        Value::String(s) => s == expected,
        Value::Array(arr) => arr.iter().any(|item| item.as_str() == Some(expected)),
        _ => false,
    }
}

pub fn is_mcp_issued_jwt(token: &str) -> bool {
    decode_jwt_payload_unverified::<Value>(token)
        .ok()
        .and_then(|v| {
            v.get("iss")
                .and_then(Value::as_str)
                .map(|s| s == MCP_JWT_ISSUER)
        })
        .unwrap_or(false)
}

pub fn verify_mcp_access_token(
    token: &str,
    secret: &str,
    expected_origin: Option<&str>,
) -> Option<AuthenticatedUser> {
    let now = Utc::now().timestamp();
    let claims: McpJwtClaims = verify_jwt_hs256(token, secret, now).ok()?;
    if claims.iss != MCP_JWT_ISSUER || claims.sub.trim().is_empty() {
        return None;
    }
    let is_standard_mcp_aud = audience_matches(&claims.aud, "mcp-oauth-access");
    if is_standard_mcp_aud {
        if let (Some(origin), Some(res)) = (expected_origin, claims.resource.as_deref()) {
            let want_res = format!("{}/mcp", origin.trim_end_matches('/'));
            if res.trim_end_matches('/') != want_res {
                return None;
            }
        }
    } else if let Some(origin) = expected_origin {
        let want_aud = format!("{}/mcp", origin.trim_end_matches('/'));
        if !audience_matches(&claims.aud, &want_aud)
            && !audience_matches(&claims.aud, origin.trim_end_matches('/'))
        {
            return None;
        }
    }
    let workspace_id = claims
        .workspace_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s.trim()).ok());
    Some(AuthenticatedUser {
        id: claims.sub,
        email: claims.email,
        workspace_id,
    })
}

pub async fn authenticate_user_bearer(
    state: &GatewayAppState,
    access_token: &str,
    origin: Option<&str>,
) -> Option<AuthenticatedUser> {
    let token = access_token.trim();
    if token.is_empty() {
        return None;
    }
    if let Some(secret) = state.try_assertion_secret() {
        if let Some(mcp_user) = verify_mcp_access_token(token, secret, origin) {
            return Some(mcp_user);
        }
    }
    if is_mcp_issued_jwt(token) {
        return None;
    }

    let now = Utc::now().timestamp();
    if let Some(supa_url) = state.gateway.config.supabase_url.as_deref() {
        let jwks_url = format!(
            "{}/auth/v1/.well-known/jwks.json",
            supa_url.trim_end_matches('/')
        );
        if let Ok(claims) = state
            .gateway
            .jwks_cache
            .verify_jwt::<SupabaseJwtClaims>(&jwks_url, token, now)
            .await
        {
            if !claims.sub.trim().is_empty() && audience_matches(&claims.aud, "authenticated") {
                return Some(AuthenticatedUser {
                    id: claims.sub,
                    email: claims.email,
                    workspace_id: None,
                });
            }
        }
    }

    if let Some(jwt_secret) = state.gateway.config.supabase_jwt_secret.as_deref() {
        if let Ok(claims) = verify_jwt_hs256::<SupabaseJwtClaims>(token, jwt_secret, now) {
            if !claims.sub.trim().is_empty() && audience_matches(&claims.aud, "authenticated") {
                return Some(AuthenticatedUser {
                    id: claims.sub,
                    email: claims.email,
                    workspace_id: None,
                });
            }
        }
    }

    fetch_supabase_auth_user(state, token).await
}

async fn fetch_supabase_auth_user(
    state: &GatewayAppState,
    access_token: &str,
) -> Option<AuthenticatedUser> {
    let supa_url = state.gateway.config.supabase_url.as_deref()?;
    let apikey = state.gateway.config.supabase_anon_key.as_deref().or(state
        .gateway
        .config
        .supabase_service_role_key
        .as_deref())?;

    let cache_key = sha256_hex(access_token.as_bytes());
    {
        let cache = state.gateway.supabase_user_cache.read().await;
        if let Some(entry) = cache.get(&cache_key) {
            if entry.expires_at > Instant::now() {
                return Some(AuthenticatedUser {
                    id: entry.id.clone(),
                    email: entry.email.clone(),
                    workspace_id: None,
                });
            }
        }
    }

    let url = format!("{}/auth/v1/user", supa_url.trim_end_matches('/'));
    let resp = state
        .gateway
        .http_client
        .get(&url)
        .header("apikey", apikey)
        .header(header::AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: SupabaseAuthUserResponse = resp.json().await.ok()?;
    let id = body.id.filter(|s| is_workspace_uuid(s))?;
    let email = body.email;

    {
        let mut cache = state.gateway.supabase_user_cache.write().await;
        cache.insert(
            cache_key,
            CachedSupabaseUser {
                id: id.clone(),
                email: email.clone(),
                expires_at: Instant::now() + Duration::from_secs(60),
            },
        );
    }

    Some(AuthenticatedUser {
        id,
        email,
        workspace_id: None,
    })
}

pub async fn resolve_ingestion_key_in_process(
    state: &GatewayAppState,
    raw_key: &str,
) -> Result<Option<ResolvedIngestionKey>, anyhow::Error> {
    let trimmed = raw_key.trim();
    if !is_opaque_ingestion_key(trimmed) {
        return Ok(None);
    }
    if let Some(repo) = state.repo() {
        let key_hash = sha256_hex(trimmed.as_bytes());
        if let Some(found) = repo.resolve_ingestion_key_by_hash(&key_hash).await? {
            return Ok(Some(found));
        }
    }
    if state.is_fixture_mode() || state.repo().is_none() {
        let store = state.fixtures.read().await;
        if let Some(found) = store.resolve_ingestion_key(trimmed) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// Resolve an opaque `spk_` ingestion key into `WorkspaceAuth`.
pub async fn resolve_spk_to_workspace_auth(
    state: &GatewayAppState,
    raw_key: &str,
) -> Result<Option<WorkspaceAuth>, anyhow::Error> {
    let trimmed = raw_key.trim();
    if !trimmed.starts_with("spk_") {
        return Ok(None);
    }
    let resolved = if let Some(repo) = state.repo() {
        let key_hash = sha256_hex(trimmed.as_bytes());
        repo.resolve_ingestion_key_by_hash(&key_hash).await?
    } else if state.is_fixture_mode() {
        state.fixtures.read().await.resolve_ingestion_key(trimmed)
    } else {
        None
    };
    let Some(resolved) = resolved else {
        return Ok(None);
    };
    Ok(Some(WorkspaceAuth {
        workspace_id: resolved.workspace_id.to_string(),
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: resolved.agent_id,
        agent_name: resolved.agent_name,
    }))
}

pub async fn auth_config_handler(State(state): State<GatewayAppState>) -> Response {
    let mode = match state.gateway.config.auth_mode {
        ArexAuthMode::Local => "local",
        ArexAuthMode::Supabase => "supabase",
    };
    if state.is_local_mode() {
        gateway_json(
            StatusCode::OK,
            json!({
                "authMode": mode,
                "localWorkspaceId": state.gateway.config.local_workspace_id.to_string(),
            }),
        )
    } else {
        gateway_json(StatusCode::OK, json!({ "authMode": mode }))
    }
}

pub fn strip_spoofable_headers(headers: &mut HeaderMap) {
    for &name in SPOOFABLE_HEADERS {
        if let Ok(hn) = HeaderName::from_bytes(name.as_bytes()) {
            headers.remove(&hn);
        }
    }
}

fn strip_admin_spoofable_headers(headers: &mut HeaderMap) {
    headers.remove(ASSERTION_HEADER);
    strip_spoofable_headers(headers);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectAuthPolicy {
    Telemetry,
    Arex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectAuthOutcome {
    Authenticated,
    FallbackRuntimeAuth,
}

fn softprobe_auth_url_configured() -> bool {
    std::env::var("SOFTPROBE_AUTH_URL")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
}

pub(crate) fn is_softprobe_edge_assertion_token(token: &str) -> bool {
    let Ok(claims) = decode_jwt_payload_unverified::<Value>(token) else {
        return false;
    };
    claims.get("iss").and_then(Value::as_str) == Some(DEFAULT_ISS)
        && audience_matches(&claims.get("aud").cloned(), DEFAULT_AUD)
}

fn insert_workspace_extensions(
    req: &mut axum::extract::Request,
    workspace_auth: WorkspaceAuth,
    identity: GatewayIdentity,
) {
    req.extensions_mut().insert(workspace_auth);
    req.extensions_mut().insert(identity);
}

fn apply_assertion_claims(
    claims: SoftprobeAssertionClaims,
    path: &str,
    method: &Method,
    policy: DirectAuthPolicy,
    req: &mut axum::extract::Request,
) -> Result<(), Box<Response>> {
    let has_blank_agent_id = claims
        .agent_id
        .as_deref()
        .is_some_and(|id| id.trim().is_empty());
    let has_agent_claim =
        claims.agent_id.is_some() || claims.agent_name.is_some() || claims.capabilities.is_some();
    if has_agent_claim {
        if has_blank_agent_id
            || !claims
                .capabilities
                .as_ref()
                .is_some_and(|caps| caps.iter().any(|c| c == "ingest"))
        {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "Ingestion assertion is missing required capability",
            )));
        }
        if policy == DirectAuthPolicy::Telemetry && !is_ingestion_key_ingest_request(path, method) {
            return Err(Box::new(gateway_error_with_code(
                StatusCode::FORBIDDEN,
                "Ingestion Keys are restricted to telemetry ingestion",
                "ingestion_key_scope_denied",
            )));
        }
    }

    let workspace_id = Uuid::parse_str(claims.workspace_id.trim()).map_err(|_| {
        Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Invalid workspace_id in assertion",
        ))
    })?;
    let ws_auth = WorkspaceAuth {
        workspace_id: workspace_id.to_string(),
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: claims.agent_id.clone(),
        agent_name: claims.agent_name.clone(),
    };
    let identity = GatewayIdentity {
        sub: claims.sub,
        email: claims.email,
        workspace_id: Some(workspace_id),
        agent_id: claims.agent_id,
        agent_name: claims.agent_name,
        capabilities: claims.capabilities.unwrap_or_default(),
        roles: claims.roles.unwrap_or_default(),
        workspace_pinned: false,
    };
    insert_workspace_extensions(req, ws_auth, identity);
    Ok(())
}

async fn resolve_demo_workspace_id(gateway: &GatewayAppState) -> Uuid {
    let mut demo_ws = gateway.gateway.config.demo_workspace_id.as_uuid();
    if let Some(demo_key) = gateway.gateway.config.demo_agent_ingestion_key.as_deref() {
        if let Ok(Some(resolved)) = resolve_ingestion_key_in_process(gateway, demo_key).await {
            demo_ws = resolved.workspace_id;
        }
    }
    demo_ws
}

async fn authenticate_direct_request(
    gateway: &GatewayAppState,
    auth_config: &crate::auth::ArexAuthConfig,
    req: &mut axum::extract::Request,
    policy: DirectAuthPolicy,
) -> Result<DirectAuthOutcome, Box<Response>> {
    strip_spoofable_headers(req.headers_mut());

    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let assertion_header = req
        .headers()
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let bearer = extract_bearer_token(req.headers());
    let is_demo_header = req
        .headers()
        .get(DEMO_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        == Some("1");
    let assertion_secret = gateway.try_assertion_secret();

    if let Some(raw_assertion) = assertion_header.as_deref() {
        let Some(secret) = assertion_secret else {
            return Err(Box::new(gateway_error(
                StatusCode::UNAUTHORIZED,
                "Invalid Softprobe assertion",
            )));
        };
        let claims = verify_softprobe_assertion(raw_assertion, secret, Utc::now().timestamp())
            .map_err(|_| {
                Box::new(gateway_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid Softprobe assertion",
                ))
            })?;
        apply_assertion_claims(claims, &path, &method, policy, req)?;
        return Ok(DirectAuthOutcome::Authenticated);
    }

    if let Some(raw_bearer) = bearer.as_deref() {
        if is_softprobe_edge_assertion_token(raw_bearer) {
            let Some(secret) = assertion_secret else {
                return Err(Box::new(gateway_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid Softprobe assertion",
                )));
            };
            let claims = verify_softprobe_assertion(raw_bearer, secret, Utc::now().timestamp())
                .map_err(|_| {
                    Box::new(gateway_error(
                        StatusCode::UNAUTHORIZED,
                        "Invalid Softprobe assertion",
                    ))
                })?;
            apply_assertion_claims(claims, &path, &method, policy, req)?;
            return Ok(DirectAuthOutcome::Authenticated);
        }
    }

    let bearer_str = bearer.as_deref().unwrap_or("");
    let is_fixture_bearer = gateway.is_fixture_mode() && bearer_str == FIXTURE_BEARER_TOKEN;

    if policy == DirectAuthPolicy::Telemetry
        && is_demo_header
        && (bearer_str.is_empty() || is_fixture_bearer)
    {
        if !is_allowed_demo_read_request(&path, &method) {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "Demo mode is read-only",
            )));
        }
        let demo_ws = resolve_demo_workspace_id(gateway).await;
        insert_workspace_extensions(
            req,
            WorkspaceAuth {
                workspace_id: demo_ws.to_string(),
                bucket_name: "warehouse".to_string(),
                dataset_id: "default".to_string(),
                agent_id: None,
                agent_name: None,
            },
            GatewayIdentity {
                sub: "demo-visitor".to_string(),
                email: None,
                workspace_id: Some(demo_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["member".to_string()],
                workspace_pinned: false,
            },
        );
        return Ok(DirectAuthOutcome::Authenticated);
    }

    if let Some(tok) = bearer.as_deref().filter(|t| t.starts_with("spk_")) {
        if policy == DirectAuthPolicy::Telemetry && !is_ingestion_key_ingest_request(&path, &method)
        {
            return Err(Box::new(gateway_error_with_code(
                StatusCode::FORBIDDEN,
                "Ingestion Keys are restricted to telemetry ingestion",
                "ingestion_key_scope_denied",
            )));
        }
        if gateway.repo().is_some()
            || gateway.is_fixture_mode()
            || !is_ingestion_key_resolve_configured()
        {
            if !is_opaque_ingestion_key(tok) {
                return Err(Box::new(gateway_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid or revoked Ingestion Key",
                )));
            }
            match resolve_ingestion_key_in_process(gateway, tok).await {
                Ok(Some(resolved)) => {
                    insert_workspace_extensions(
                        req,
                        WorkspaceAuth {
                            workspace_id: resolved.workspace_id.to_string(),
                            bucket_name: "warehouse".to_string(),
                            dataset_id: "default".to_string(),
                            agent_id: resolved.agent_id.clone(),
                            agent_name: resolved.agent_name.clone(),
                        },
                        GatewayIdentity {
                            sub: resolved.created_by,
                            email: None,
                            workspace_id: Some(resolved.workspace_id),
                            agent_id: resolved.agent_id,
                            agent_name: resolved.agent_name,
                            capabilities: vec!["ingest".to_string()],
                            roles: vec!["member".to_string()],
                            workspace_pinned: false,
                        },
                    );
                    return Ok(DirectAuthOutcome::Authenticated);
                }
                Ok(None) => {
                    return Err(Box::new(gateway_error(
                        StatusCode::UNAUTHORIZED,
                        "Invalid or revoked Ingestion Key",
                    )));
                }
                Err(err) => {
                    return Err(Box::new(gateway_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        err.to_string(),
                    )));
                }
            }
        } else {
            match resolve_ingestion_key(tok).await {
                Ok(claims) => {
                    apply_assertion_claims(claims, &path, &method, policy, req)?;
                    return Ok(DirectAuthOutcome::Authenticated);
                }
                Err(
                    IngestionKeyResolveError::Unauthorized | IngestionKeyResolveError::Unconfigured,
                ) => {
                    return Err(Box::new(gateway_error(
                        StatusCode::UNAUTHORIZED,
                        "Invalid or revoked Ingestion Key",
                    )));
                }
                Err(IngestionKeyResolveError::Upstream(msg)) => {
                    return Err(Box::new(gateway_error(StatusCode::BAD_GATEWAY, msg)));
                }
            }
        }
    }

    if is_fixture_bearer {
        let fix_ws = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws");
        insert_workspace_extensions(
            req,
            WorkspaceAuth {
                workspace_id: fix_ws.to_string(),
                bucket_name: "warehouse".to_string(),
                dataset_id: "default".to_string(),
                agent_id: None,
                agent_name: None,
            },
            GatewayIdentity {
                sub: FIXTURE_USER_UUID.to_string(),
                email: None,
                workspace_id: Some(fix_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["member".to_string()],
                workspace_pinned: false,
            },
        );
        return Ok(DirectAuthOutcome::Authenticated);
    }

    if auth_config.mode == ArexAuthMode::Local {
        let local_ws = auth_config.local_workspace_id.as_uuid();
        insert_workspace_extensions(
            req,
            crate::auth::local_workspace_auth(auth_config.local_workspace_id),
            GatewayIdentity {
                sub: "local-user".to_string(),
                email: None,
                workspace_id: Some(local_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["owner".to_string(), "member".to_string()],
                workspace_pinned: false,
            },
        );
        return Ok(DirectAuthOutcome::Authenticated);
    }

    let Some(raw_token) = bearer.as_deref() else {
        return Err(Box::new(gateway_error(
            StatusCode::UNAUTHORIZED,
            "Missing Authorization",
        )));
    };

    let origin = infer_request_origin(req.headers(), gateway);
    let Some(user) = authenticate_user_bearer(gateway, raw_token, origin.as_deref()).await else {
        if policy == DirectAuthPolicy::Telemetry
            && !is_mcp_issued_jwt(raw_token)
            && softprobe_auth_url_configured()
        {
            return Ok(DirectAuthOutcome::FallbackRuntimeAuth);
        }
        return Err(Box::new(gateway_error(
            StatusCode::UNAUTHORIZED,
            "Invalid session or Ingestion Key",
        )));
    };

    let (ws_id, workspace_pinned) = resolve_user_workspace_id(gateway, &user)
        .await
        .map_err(|(status, body)| Box::new((status, Json(body)).into_response()))?;

    insert_workspace_extensions(
        req,
        WorkspaceAuth {
            workspace_id: ws_id.to_string(),
            bucket_name: "warehouse".to_string(),
            dataset_id: "default".to_string(),
            agent_id: None,
            agent_name: None,
        },
        GatewayIdentity {
            sub: user.id,
            email: user.email,
            workspace_id: Some(ws_id),
            agent_id: None,
            agent_name: None,
            capabilities: Vec::new(),
            roles: vec!["member".to_string()],
            workspace_pinned,
        },
    );
    Ok(DirectAuthOutcome::Authenticated)
}

fn can_read_captures(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "member" | "viewer")
}

async fn require_capture_access(
    state: &GatewayAppState,
    subject: &str,
    ws: Uuid,
) -> Result<(), (StatusCode, Value)> {
    let Some(repo) = state.repo() else {
        return Ok(());
    };
    if state.is_local_mode() {
        return Ok(());
    }
    if let Ok(uid) = Uuid::parse_str(subject) {
        if let Ok(Some(role)) = repo.capture_role(ws, uid).await {
            if can_read_captures(&role) {
                return Ok(());
            }
        }
    }
    Err((
        StatusCode::FORBIDDEN,
        json!({"message":"Capture access required"}),
    ))
}

pub async fn resolve_user_workspace_id(
    gateway: &GatewayAppState,
    user: &AuthenticatedUser,
) -> Result<(Uuid, bool), (StatusCode, Value)> {
    let memberships = load_user_membership_ids(gateway, &user.id).await;
    if let Some(pinned_ws) = user.workspace_id {
        if !memberships.contains(&pinned_ws) {
            return Err((
                StatusCode::FORBIDDEN,
                json!({ "message": "No workspace membership for this user" }),
            ));
        }
        require_capture_access(gateway, &user.id, pinned_ws).await?;
        return Ok((pinned_ws, true));
    }
    if gateway.is_fixture_mode() && user.id == FIXTURE_USER_UUID {
        return Ok((
            Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws"),
            false,
        ));
    }
    let selected = load_selected_workspace_id(gateway, &user.id).await;
    let (picked_ws, need_picker) = pick_workspace_id(&memberships, selected);
    if let Some(ws_id) = picked_ws {
        require_capture_access(gateway, &user.id, ws_id).await?;
        Ok((ws_id, false))
    } else if need_picker {
        Err((
            StatusCode::CONFLICT,
            json!({ "message": "Select a workspace", "code": "workspace_picker_required" }),
        ))
    } else {
        Err((
            StatusCode::FORBIDDEN,
            json!({ "message": "No workspace membership for this user" }),
        ))
    }
}

pub async fn resolve_mcp_caller_workspace_auth(
    state: &GatewayAppState,
    authorization: Option<&str>,
    host: Option<&str>,
    proto: Option<&str>,
    workspace_override: Option<Uuid>,
) -> Result<WorkspaceAuth, (StatusCode, Value)> {
    let mut headers = HeaderMap::new();
    if let Some(auth) = authorization {
        if let Ok(hv) = HeaderValue::from_str(auth) {
            headers.insert(header::AUTHORIZATION, hv);
        }
    }
    if let Some(h) = host {
        if let Ok(hv) = HeaderValue::from_str(h) {
            headers.insert(header::HOST, hv);
        }
    }
    if let Some(p) = proto {
        if let Ok(hv) = HeaderValue::from_str(p) {
            headers.insert("x-forwarded-proto", hv);
        }
    }
    let bearer = extract_bearer_token(&headers);
    let bearer_str = bearer.as_deref().unwrap_or("");
    if bearer_str.starts_with("spk_") {
        return Err((
            StatusCode::FORBIDDEN,
            json!({
                "message": "Ingestion Keys are restricted to telemetry ingestion",
                "code": "ingestion_key_scope_denied"
            }),
        ));
    }
    let ws_id = if state.is_fixture_mode() && bearer_str == FIXTURE_BEARER_TOKEN {
        let fix_ws = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws");
        if let Some(override_ws) = workspace_override {
            let memberships = load_user_membership_ids(state, FIXTURE_USER_UUID).await;
            if !memberships.is_empty()
                && !mcp_workspace_override_allowed(&memberships, override_ws, None)
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    json!({ "message": "No workspace membership for this user" }),
                ));
            }
            override_ws
        } else {
            fix_ws
        }
    } else if state.is_local_mode() {
        let local_ws = state.gateway.config.local_workspace_id.as_uuid();
        if let Some(override_ws) = workspace_override {
            if !mcp_workspace_override_allowed(&[], override_ws, Some(local_ws)) {
                return Err((
                    StatusCode::FORBIDDEN,
                    json!({ "message": "No workspace membership for this user" }),
                ));
            }
            override_ws
        } else {
            local_ws
        }
    } else {
        let Some(raw_token) = bearer.as_deref() else {
            return Err((
                StatusCode::UNAUTHORIZED,
                json!({ "message": "Missing Authorization" }),
            ));
        };
        let origin = infer_request_origin(&headers, state);
        let Some(user) = authenticate_user_bearer(state, raw_token, origin.as_deref()).await else {
            return Err((
                StatusCode::UNAUTHORIZED,
                json!({ "message": "Invalid session or Ingestion Key" }),
            ));
        };
        if let Some(override_ws) = workspace_override {
            require_capture_access(state, &user.id, override_ws).await?;
            let memberships = load_user_membership_ids(state, &user.id).await;
            if let Some(pinned_ws) = user.workspace_id {
                if override_ws != pinned_ws || !memberships.contains(&pinned_ws) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        json!({ "message": "No workspace membership for this user" }),
                    ));
                }
                override_ws
            } else {
                let is_fixture_user = state.is_fixture_mode() && user.id == FIXTURE_USER_UUID;
                if memberships.is_empty() && !is_fixture_user {
                    return Err((
                        StatusCode::FORBIDDEN,
                        json!({ "message": "No workspace membership for this user" }),
                    ));
                }
                if !(is_fixture_user && memberships.is_empty())
                    && !mcp_workspace_override_allowed(&memberships, override_ws, None)
                {
                    return Err((
                        StatusCode::FORBIDDEN,
                        json!({ "message": "No workspace membership for this user" }),
                    ));
                }
                override_ws
            }
        } else {
            let (ws_id, _) = resolve_user_workspace_id(state, &user).await?;
            ws_id
        }
    };
    Ok(WorkspaceAuth {
        workspace_id: ws_id.to_string(),
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: None,
        agent_name: None,
    })
}

pub async fn authenticate_telemetry_request(
    gateway: &GatewayAppState,
    auth_config: &crate::auth::ArexAuthConfig,
    req: &mut axum::extract::Request,
) -> Result<DirectAuthOutcome, Box<Response>> {
    authenticate_direct_request(gateway, auth_config, req, DirectAuthPolicy::Telemetry).await
}

pub async fn authenticate_arex_request(
    gateway: &GatewayAppState,
    auth_config: &crate::auth::ArexAuthConfig,
    req: &mut axum::extract::Request,
) -> Result<(), Box<Response>> {
    match authenticate_direct_request(gateway, auth_config, req, DirectAuthPolicy::Arex).await {
        Ok(DirectAuthOutcome::Authenticated) => Ok(()),
        Ok(DirectAuthOutcome::FallbackRuntimeAuth) => Err(Box::new(gateway_error(
            StatusCode::UNAUTHORIZED,
            "Invalid session or Ingestion Key",
        ))),
        Err(res) => Err(res),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let bare = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    matches!(
        bare.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1" | "0.0.0.0"
    )
}

pub(crate) fn infer_request_origin(headers: &HeaderMap, state: &GatewayAppState) -> Option<String> {
    if let Some(configured) = state.gateway.config.explorer_public_url.as_deref() {
        return Some(configured.to_string());
    }
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let default_proto = if is_loopback_host(host) {
        "http"
    } else {
        "https"
    };
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| *s == "http" || *s == "https")
        .unwrap_or(default_proto);
    Some(format!("{proto}://{host}"))
}

pub async fn gateway_auth_middleware(
    State(state): State<GatewayAppState>,
    mut req: axum::extract::Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if !gateway_applies(&path) {
        return next.run(req).await;
    }
    strip_admin_spoofable_headers(req.headers_mut());

    if method == Method::OPTIONS && is_ingestion_key_ingest_request(&path, &method) {
        return next.run(req).await;
    }

    let has_body = request_has_body_framing(req.headers());
    match prepare_gateway_request(&state, &mut req, &path, &method).await {
        Ok(()) => next.run(req).await,
        Err(res) => with_connection_close_if_unread_body(has_body, *res),
    }
}

async fn prepare_gateway_request(
    state: &GatewayAppState,
    req: &mut axum::extract::Request,
    path: &str,
    method: &Method,
) -> Result<(), Box<Response>> {
    let is_demo_header = req
        .headers()
        .get(DEMO_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        == Some("1");
    let token = bearer_token(req.headers());
    let is_fixture_bearer = state.is_fixture_mode() && token == FIXTURE_BEARER_TOKEN;

    if !state.is_local_mode() && token.is_empty() && !is_demo_header {
        return Err(Box::new(gateway_error(
            StatusCode::UNAUTHORIZED,
            "Missing Authorization",
        )));
    }

    if token.starts_with("spk_") {
        if !is_ingestion_key_ingest_request(path, method) {
            return Err(Box::new(gateway_error_with_code(
                StatusCode::FORBIDDEN,
                "Ingestion Keys are restricted to telemetry ingestion",
                "ingestion_key_scope_denied",
            )));
        }
        if !is_opaque_ingestion_key(&token) {
            return Err(Box::new(gateway_error(
                StatusCode::UNAUTHORIZED,
                "Invalid or revoked Ingestion Key",
            )));
        }
    }

    let mut identity: GatewayIdentity = if is_demo_header && (token.is_empty() || is_fixture_bearer)
    {
        if !is_allowed_demo_read_request(path, method) {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "Demo mode is read-only",
            )));
        }
        let mut demo_ws = state.gateway.config.demo_workspace_id.as_uuid();
        if let Some(demo_key) = state.gateway.config.demo_agent_ingestion_key.as_deref() {
            if let Ok(Some(resolved)) = resolve_ingestion_key_in_process(state, demo_key).await {
                demo_ws = resolved.workspace_id;
            }
        }
        GatewayIdentity {
            sub: "demo-visitor".to_string(),
            email: None,
            workspace_id: Some(demo_ws),
            agent_id: None,
            agent_name: None,
            capabilities: Vec::new(),
            roles: vec!["member".to_string()],
            workspace_pinned: false,
        }
    } else if state.is_local_mode() {
        if is_opaque_ingestion_key(&token) {
            match resolve_ingestion_key_in_process(state, &token).await {
                Ok(Some(resolved)) => GatewayIdentity {
                    sub: resolved.created_by,
                    email: None,
                    workspace_id: Some(resolved.workspace_id),
                    agent_id: resolved.agent_id,
                    agent_name: resolved.agent_name,
                    capabilities: vec!["ingest".to_string()],
                    roles: vec!["member".to_string()],
                    workspace_pinned: false,
                },
                Ok(None) => {
                    return Err(Box::new(gateway_error(
                        StatusCode::UNAUTHORIZED,
                        "Invalid or revoked Ingestion Key",
                    )));
                }
                Err(err) => {
                    return Err(Box::new(gateway_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        err.to_string(),
                    )));
                }
            }
        } else {
            let local_ws = state.gateway.config.local_workspace_id.as_uuid();
            GatewayIdentity {
                sub: "local-user".to_string(),
                email: None,
                workspace_id: Some(local_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["owner".to_string(), "member".to_string()],
                workspace_pinned: false,
            }
        }
    } else if is_fixture_bearer {
        let fix_ws = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws");
        GatewayIdentity {
            sub: FIXTURE_USER_UUID.to_string(),
            email: None,
            workspace_id: Some(fix_ws),
            agent_id: None,
            agent_name: None,
            capabilities: Vec::new(),
            roles: vec!["member".to_string()],
            workspace_pinned: false,
        }
    } else if is_opaque_ingestion_key(&token) {
        match resolve_ingestion_key_in_process(state, &token).await {
            Ok(Some(resolved)) => GatewayIdentity {
                sub: resolved.created_by,
                email: None,
                workspace_id: Some(resolved.workspace_id),
                agent_id: resolved.agent_id,
                agent_name: resolved.agent_name,
                capabilities: vec!["ingest".to_string()],
                roles: vec!["member".to_string()],
                workspace_pinned: false,
            },
            Ok(None) => {
                return Err(Box::new(gateway_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid or revoked Ingestion Key",
                )));
            }
            Err(err) => {
                return Err(Box::new(gateway_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    err.to_string(),
                )));
            }
        }
    } else {
        let origin = infer_request_origin(req.headers(), state);
        let Some(user) = authenticate_user_bearer(state, &token, origin.as_deref()).await else {
            return Err(Box::new(gateway_error(
                StatusCode::UNAUTHORIZED,
                "Invalid session or Ingestion Key",
            )));
        };

        let memberships = load_user_membership_ids(state, &user.id).await;
        if let Some(pinned_ws) = user.workspace_id {
            if is_disallowed_for_workspace_pinned_token(path, method, pinned_ws) {
                return Err(Box::new(gateway_error(
                    StatusCode::FORBIDDEN,
                    "Workspace-scoped token cannot modify account or workspaces",
                )));
            }
            if !memberships.contains(&pinned_ws) {
                return Err(Box::new(gateway_error(
                    StatusCode::FORBIDDEN,
                    "No workspace membership for this user",
                )));
            }
            GatewayIdentity {
                sub: user.id,
                email: user.email,
                workspace_id: Some(pinned_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["member".to_string()],
                workspace_pinned: true,
            }
        } else if state.is_fixture_mode() && user.id == FIXTURE_USER_UUID {
            let fix_ws = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws");
            GatewayIdentity {
                sub: FIXTURE_USER_UUID.to_string(),
                email: user.email,
                workspace_id: Some(fix_ws),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["member".to_string()],
                workspace_pinned: false,
            }
        } else {
            let selected = load_selected_workspace_id(state, &user.id).await;
            let (picked_ws, need_picker) = pick_workspace_id(&memberships, selected);
            if let Some(ws_id) = picked_ws {
                GatewayIdentity {
                    sub: user.id,
                    email: user.email,
                    workspace_id: Some(ws_id),
                    agent_id: None,
                    agent_name: None,
                    capabilities: Vec::new(),
                    roles: vec!["member".to_string()],
                    workspace_pinned: false,
                }
            } else if gateway_allows_without_workspace(path, method) {
                GatewayIdentity {
                    sub: user.id,
                    email: user.email,
                    workspace_id: None,
                    agent_id: None,
                    agent_name: None,
                    capabilities: Vec::new(),
                    roles: vec!["member".to_string()],
                    workspace_pinned: false,
                }
            } else if need_picker {
                return Err(Box::new(gateway_error_with_code(
                    StatusCode::CONFLICT,
                    "Select a workspace",
                    "workspace_picker_required",
                )));
            } else {
                return Err(Box::new(gateway_error(
                    StatusCode::FORBIDDEN,
                    "No workspace membership for this user",
                )));
            }
        }
    };

    if let Some(McpWorkspaceOverride(override_ws)) =
        req.extensions().get::<McpWorkspaceOverride>().copied()
    {
        if identity.workspace_pinned && identity.workspace_id != Some(override_ws) {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "No workspace membership for this user",
            )));
        }
        let memberships = load_user_membership_ids(state, &identity.sub).await;
        let is_fixture_user = state.is_fixture_mode() && identity.sub == FIXTURE_USER_UUID;
        let local_only = if state.is_local_mode() && !state.is_fixture_mode() {
            Some(state.gateway.config.local_workspace_id.as_uuid())
        } else {
            None
        };
        let allowed = (local_only.is_none() && is_fixture_user && memberships.is_empty())
            || mcp_workspace_override_allowed(&memberships, override_ws, local_only);
        if !allowed {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "No workspace membership for this user",
            )));
        }
        identity.workspace_id = Some(override_ws);
    }

    if !gateway_allows_without_workspace(path, method)
        && identity.sub != "demo-visitor"
        && identity.agent_id.is_none()
    {
        if let Some(ws) = identity.workspace_id {
            require_capture_access(state, &identity.sub, ws)
                .await
                .map_err(|(status, body)| Box::new((status, Json(body)).into_response()))?;
        }
    }

    let Some(secret) = state.try_assertion_secret() else {
        return Err(Box::new(gateway_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Assertion secret is not configured",
        )));
    };
    let assertion = match mint_gateway_assertion(
        &identity.sub,
        identity.workspace_id,
        identity.email.as_deref(),
        identity.roles.clone(),
        if identity.capabilities.is_empty() {
            None
        } else {
            Some(identity.capabilities.clone())
        },
        identity.agent_id.as_deref(),
        identity.agent_name.as_deref(),
        identity.workspace_pinned,
        secret,
    ) {
        Ok(tok) => tok,
        Err(err) => {
            return Err(Box::new(gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                err.to_string(),
            )));
        }
    };

    if let (Ok(hn), Ok(hv)) = (
        HeaderName::from_bytes(ASSERTION_HEADER.as_bytes()),
        HeaderValue::from_str(&assertion),
    ) {
        req.headers_mut().insert(hn, hv);
    }
    if let Some(ws_id) = identity.workspace_id {
        req.extensions_mut().insert(WorkspaceAuth {
            workspace_id: ws_id.to_string(),
            bucket_name: "warehouse".to_string(),
            dataset_id: "default".to_string(),
            agent_id: identity.agent_id.clone(),
            agent_name: identity.agent_name.clone(),
        });
    }
    req.extensions_mut().insert(identity);
    Ok(())
}

pub async fn load_user_membership_ids(state: &GatewayAppState, sub: &str) -> Vec<Uuid> {
    if let Some(repo) = state.repo() {
        let Ok(uid) = Uuid::parse_str(sub.trim()) else {
            return Vec::new();
        };
        return repo
            .list_user_memberships(uid)
            .await
            .map(|rows| {
                let mut seen = HashSet::new();
                rows.into_iter()
                    .map(|(ws, _)| ws)
                    .filter(|ws| seen.insert(*ws))
                    .collect()
            })
            .unwrap_or_default();
    }
    state
        .fixtures
        .read()
        .await
        .memberships
        .get(sub)
        .cloned()
        .unwrap_or_default()
}

pub async fn load_selected_workspace_id(state: &GatewayAppState, sub: &str) -> Option<Uuid> {
    if let Some(repo) = state.repo() {
        let uid = Uuid::parse_str(sub.trim()).ok()?;
        return repo.get_selected_workspace(uid).await.ok().flatten();
    }
    state.fixtures.read().await.selections.get(sub).copied()
}

pub fn default_local_workspace_uuid() -> Uuid {
    Uuid::parse_str(DEFAULT_LOCAL_WORKSPACE_UUID).expect("default local uuid")
}

pub fn parse_rfc3339_or_now(raw: Option<&str>) -> DateTime<Utc> {
    raw.and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(Utc::now)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_workspace_follows_selection_sole_and_picker_rules() {
        let ws1 = Uuid::new_v4();
        let ws2 = Uuid::new_v4();
        assert_eq!(pick_workspace_id(&[], None), (None, false));
        assert_eq!(pick_workspace_id(&[ws1], None), (Some(ws1), false));
        assert_eq!(pick_workspace_id(&[ws1, ws2], None), (None, true));
        assert_eq!(
            pick_workspace_id(&[ws1, ws2], Some(ws2)),
            (Some(ws2), false)
        );
        assert_eq!(
            pick_workspace_id(&[ws1, ws2], Some(Uuid::new_v4())),
            (None, true)
        );
    }

    #[test]
    fn mcp_workspace_override_allowed_for_members_and_local_only() {
        let ws_a = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).unwrap();
        let ws_b = Uuid::new_v4();
        let memberships = vec![ws_a, ws_b];
        assert!(mcp_workspace_override_allowed(&memberships, ws_b, None));
        assert!(!mcp_workspace_override_allowed(
            &memberships,
            Uuid::new_v4(),
            None
        ));
        assert!(!mcp_workspace_override_allowed(&[], ws_b, None));
        assert!(mcp_workspace_override_allowed(
            &memberships,
            ws_a,
            Some(ws_a)
        ));
        assert!(!mcp_workspace_override_allowed(
            &memberships,
            ws_b,
            Some(ws_a)
        ));
    }

    #[test]
    fn pinned_token_path_restrictions_match_explorer() {
        let ws1 = Uuid::new_v4();
        let ws2 = Uuid::new_v4();
        assert!(is_disallowed_for_workspace_pinned_token(
            "/api/account",
            &Method::DELETE,
            ws1
        ));
        assert!(is_disallowed_for_workspace_pinned_token(
            "/api/invites/accept",
            &Method::POST,
            ws1
        ));
        assert!(is_disallowed_for_workspace_pinned_token(
            &format!("/api/workspaces/{ws2}/ingestion-keys"),
            &Method::GET,
            ws1
        ));
        assert!(!is_disallowed_for_workspace_pinned_token(
            &format!("/api/workspaces/{ws1}/ingestion-keys"),
            &Method::POST,
            ws1
        ));
        assert!(is_disallowed_for_workspace_pinned_token(
            "/api/lisa/instances",
            &Method::POST,
            ws1
        ));
        assert!(!is_disallowed_for_workspace_pinned_token(
            "/api/lisa/instances",
            &Method::GET,
            ws1
        ));
    }

    #[test]
    fn extract_bearer_token_is_case_insensitive_and_safe() {
        let mut h = HeaderMap::new();
        assert_eq!(extract_bearer_token(&h), None);
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer tok-1"),
        );
        assert_eq!(extract_bearer_token(&h).as_deref(), Some("tok-1"));
        assert_eq!(bearer_token(&h), "tok-1");
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("bearer tok-2"),
        );
        assert_eq!(extract_bearer_token(&h).as_deref(), Some("tok-2"));
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("BEARER   tok-3  "),
        );
        assert_eq!(extract_bearer_token(&h).as_deref(), Some("tok-3"));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
        assert_eq!(extract_bearer_token(&h), None);
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer   "));
        assert_eq!(extract_bearer_token(&h), None);
    }

    #[test]
    fn spoofable_header_stripping_keeps_assertion_on_telemetry_but_drops_on_admin() {
        let mut h = HeaderMap::new();
        h.insert(ASSERTION_HEADER, HeaderValue::from_static("a.b.c"));
        h.insert(TENANT_HINT_HEADER, HeaderValue::from_static("tenant-1"));
        h.insert("x-user-id", HeaderValue::from_static("u1"));
        h.insert("x-softprobe-user", HeaderValue::from_static("u2"));
        strip_spoofable_headers(&mut h);
        assert!(h.get(ASSERTION_HEADER).is_some());
        assert!(h.get(TENANT_HINT_HEADER).is_none());
        assert!(h.get("x-user-id").is_none());
        assert!(h.get("x-softprobe-user").is_none());

        strip_admin_spoofable_headers(&mut h);
        assert!(h.get(ASSERTION_HEADER).is_none());
    }

    #[test]
    fn demo_mode_allows_only_configured_reads_and_searches() {
        assert!(is_allowed_demo_read_request("/api/agents", &Method::GET));
        assert!(is_allowed_demo_read_request(
            "/api/ops/findings",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/api/ops/policies",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/sessions/search",
            &Method::POST
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/sessions/details",
            &Method::POST
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/traces/search",
            &Method::POST
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/traces/details",
            &Method::POST
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/spans/search",
            &Method::POST
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/sessions/ses-1",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/traces/tr-1",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request("/v1/spans/sp-1", &Method::GET));
        assert!(is_allowed_demo_read_request("/v1/fields", &Method::GET));
        assert!(is_allowed_demo_read_request(
            "/v1/fields/service.name/values",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/v1/score-configs",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request("/api/search", &Method::GET));
        assert!(is_allowed_demo_read_request(
            "/api/search/tags",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/api/search/tag/env/values",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/api/traces/tr-1",
            &Method::GET
        ));
        assert!(is_allowed_demo_read_request(
            "/api/v2/traces/tr-1",
            &Method::GET
        ));
        assert!(!is_allowed_demo_read_request("/api/agents", &Method::POST));
        assert!(!is_allowed_demo_read_request("/v1/traces", &Method::POST));
        assert!(!is_allowed_demo_read_request("/v1/metrics", &Method::POST));
        assert!(!is_allowed_demo_read_request("/v1/logs", &Method::POST));
        assert!(!is_allowed_demo_read_request(
            "/v1/arex/test-cases",
            &Method::GET
        ));
    }

    #[test]
    fn spk_ingest_paths_and_opaque_checks() {
        let spk = crate::crypto::mint_spk_ingestion_key();
        assert!(is_opaque_ingestion_key(&spk));
        assert!(!is_opaque_ingestion_key("spk_short"));
        assert!(!is_opaque_ingestion_key("spk_has.dot.inside_1234567890"));
        assert!(is_ingestion_key_ingest_request("/v1/traces", &Method::POST));
        assert!(is_ingestion_key_ingest_request(
            "/v1/traces/",
            &Method::POST
        ));
        assert!(is_ingestion_key_ingest_request("/v1/logs", &Method::POST));
        assert!(is_ingestion_key_ingest_request(
            "/v1/logs",
            &Method::OPTIONS
        ));
        assert!(is_ingestion_key_ingest_request(
            "/v1/metrics",
            &Method::POST
        ));
        assert!(is_ingestion_key_ingest_request(
            "/v1/scores",
            &Method::OPTIONS
        ));
        assert!(!is_ingestion_key_ingest_request(
            "/v1/metrics",
            &Method::GET
        ));
        assert!(!is_ingestion_key_ingest_request(
            "/v1/sessions/search",
            &Method::POST
        ));
    }

    #[test]
    fn loopback_host_helper_handles_ipv4_ipv6_and_ports() {
        assert!(is_loopback_host("127.0.0.1:3000"));
        assert!(is_loopback_host("localhost:8090"));
        assert!(is_loopback_host("[::1]:3000"));
        assert!(!is_loopback_host("blackbox.softprobe.ai"));
        assert!(!is_loopback_host("10.0.0.5:3000"));
    }

    #[test]
    fn connection_close_added_when_early_rejection_drops_body_framing() {
        let mut headers = HeaderMap::new();
        assert!(!request_has_body_framing(&headers));
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
        assert!(!request_has_body_framing(&headers));
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("12"));
        assert!(request_has_body_framing(&headers));

        let mut chunked = HeaderMap::new();
        chunked.insert(
            header::TRANSFER_ENCODING,
            HeaderValue::from_static("chunked"),
        );
        assert!(request_has_body_framing(&chunked));

        let closed = with_connection_close_if_unread_body(
            true,
            gateway_error(StatusCode::FORBIDDEN, "denied"),
        );
        assert_eq!(
            closed
                .headers()
                .get(header::CONNECTION)
                .and_then(|v| v.to_str().ok()),
            Some("close")
        );

        let keepalive = with_connection_close_if_unread_body(
            false,
            gateway_error(StatusCode::FORBIDDEN, "denied"),
        );
        assert!(keepalive.headers().get(header::CONNECTION).is_none());
    }
}

#[test]
fn report_readers_cannot_access_captures() {
    for role in ["report", "unknown", ""] {
        assert!(!can_read_captures(role));
    }
    for role in ["member", "admin", "owner", "viewer"] {
        assert!(can_read_captures(role));
    }
}
