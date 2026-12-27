//! Workspace identity extraction, guest JWT helpers, and Cloud vs Local auth enforcement.

use crate::crypto::{verify_jwt_hs256, JwtAudience, DEV_ASSERTION_SECRET};
use crate::domain::WorkspaceId;
use crate::gateway::middleware::{extract_bearer_token, GatewayIdentity};
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use base64::{
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::softprobe_assertion::{
    assertion_hmac_secret, resolve_ingestion_key, verify_softprobe_assertion,
    workspace_auth_from_assertion, IngestionKeyResolveError, SoftprobeAssertionClaims,
    ASSERTION_HEADER,
};
use std::path::PathBuf;
use std::str::FromStr;

pub const DEFAULT_LOCAL_WORKSPACE_UUID: &str = "00000000-0000-4000-8000-000000000001";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArexAuthMode {
    Supabase,
    Local,
}

#[derive(Debug, Clone)]
pub struct ArexAuthConfig {
    pub mode: ArexAuthMode,
    pub local_workspace_id: WorkspaceId,
    pub allow_private_targets: bool,
    pub local_cases_dir: Option<PathBuf>,
}

impl ArexAuthConfig {
    pub fn from_env() -> anyhow::Result<Self> {
        let mode = match std::env::var("AUTH_MODE")
            .unwrap_or_else(|_| "supabase".to_string())
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "local" => ArexAuthMode::Local,
            _ => ArexAuthMode::Supabase,
        };
        let raw_local = std::env::var("LOCAL_WORKSPACE_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_LOCAL_WORKSPACE_UUID.to_string());
        let local_workspace_id = WorkspaceId::from_str(&raw_local)?;
        let allow_private_targets = mode == ArexAuthMode::Local;
        Ok(Self {
            mode,
            local_workspace_id,
            allow_private_targets,
            local_cases_dir: None,
        })
    }

    pub fn cloud_default() -> Self {
        Self {
            mode: ArexAuthMode::Supabase,
            local_workspace_id: WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID)
                .expect("valid default local workspace UUID"),
            allow_private_targets: false,
            local_cases_dir: None,
        }
    }

    pub fn cloud_with_loopback_for_test() -> Self {
        Self {
            allow_private_targets: true,
            ..Self::cloud_default()
        }
    }

    pub fn local_with(local_workspace_id: WorkspaceId) -> Self {
        Self {
            mode: ArexAuthMode::Local,
            local_workspace_id,
            allow_private_targets: true,
            local_cases_dir: None,
        }
    }

    pub fn with_local_cases_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.local_cases_dir = Some(dir.into());
        self
    }
}

/// Verified caller identity bound to a UUID `WorkspaceId`.
#[derive(Debug, Clone)]
pub struct BoundWorkspace {
    pub workspace_id: WorkspaceId,
    pub workspace_auth: WorkspaceAuth,
    pub is_guest: bool,
    pub has_explicit_token: bool,
}

pub fn mint_local_guest_jwt(user_name: &str, workspace_id: WorkspaceId) -> String {
    let clean_user = if user_name.trim().is_empty() {
        "guest"
    } else {
        user_name.trim()
    };
    let role = if clean_user.eq_ignore_ascii_case("guest") {
        "guest"
    } else {
        "member"
    };
    let now = chrono::Utc::now().timestamp();
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let claims = json!({
        "sub": clean_user,
        "userName": clean_user,
        "role": role,
        "workspace_id": workspace_id.to_string(),
        "iat": now,
        "exp": now + 86_400 * 7,
    });
    let payload_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let mut hasher = Sha256::new();
    hasher.update(b"softprobe-local-jwt:");
    hasher.update(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(hasher.finalize());
    format!("{signing_input}.{sig_b64}")
}

pub fn inspect_caller_headers(headers: &HeaderMap) -> (bool, bool) {
    let mut has_explicit = false;
    let mut is_guest = false;
    let bearer = extract_bearer_token(headers);

    for raw in [
        headers.get("access-token").and_then(|v| v.to_str().ok()),
        headers.get(ASSERTION_HEADER).and_then(|v| v.to_str().ok()),
        bearer.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let tok = raw.trim();
        if tok.is_empty() {
            continue;
        }
        has_explicit = true;
        if token_is_guest_jwt(tok) {
            is_guest = true;
        }
    }
    (has_explicit, is_guest)
}

fn token_is_guest_jwt(token: &str) -> bool {
    if token.eq_ignore_ascii_case("guest") {
        return true;
    }
    let Some(payload_seg) = token.split('.').nth(1) else {
        return false;
    };
    let decoded = URL_SAFE_NO_PAD
        .decode(payload_seg)
        .or_else(|_| URL_SAFE.decode(payload_seg))
        .or_else(|_| STANDARD_NO_PAD.decode(payload_seg));
    let Ok(bytes) = decoded else {
        return false;
    };
    let Ok(claims) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    let role_guest = claims
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|r| r.eq_ignore_ascii_case("guest"));
    let user_guest = claims
        .get("userName")
        .or_else(|| claims.get("sub"))
        .and_then(Value::as_str)
        .is_some_and(|u| u.eq_ignore_ascii_case("guest"));
    role_guest || user_guest
}

pub fn local_workspace_auth(local_workspace_id: WorkspaceId) -> WorkspaceAuth {
    WorkspaceAuth {
        workspace_id: local_workspace_id.to_string(),
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: None,
        agent_name: None,
    }
}

pub fn resolve_bound_workspace_from_parts(
    parts: &Parts,
    auth_config: &ArexAuthConfig,
) -> Result<BoundWorkspace, StatusCode> {
    let (has_explicit_token, is_guest) = inspect_caller_headers(&parts.headers);

    if let Some(ext) = parts.extensions.get::<WorkspaceAuth>() {
        if ext.agent_id.is_some()
            || parts
                .extensions
                .get::<GatewayIdentity>()
                .is_some_and(GatewayIdentity::is_ingestion_key)
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let workspace_id =
            WorkspaceId::from_str(&ext.workspace_id).map_err(|_| StatusCode::FORBIDDEN)?;
        return Ok(BoundWorkspace {
            workspace_id,
            workspace_auth: ext.clone(),
            is_guest,
            has_explicit_token: has_explicit_token || auth_config.mode != ArexAuthMode::Local,
        });
    }

    if let Some(raw_assertion) = parts
        .headers
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut bw = verify_assertion_into_workspace(raw_assertion)?;
        bw.is_guest = is_guest;
        bw.has_explicit_token = true;
        return Ok(bw);
    }

    if let Some(raw_auth) = extract_bearer_token(&parts.headers) {
        if raw_auth.starts_with("spk_") {
            return Err(StatusCode::FORBIDDEN);
        }
        match verify_assertion_into_workspace(&raw_auth) {
            Ok(mut bw) => {
                bw.is_guest = is_guest;
                bw.has_explicit_token = true;
                return Ok(bw);
            }
            Err(_) if auth_config.mode == ArexAuthMode::Local => {
                return Ok(BoundWorkspace {
                    workspace_id: auth_config.local_workspace_id,
                    workspace_auth: local_workspace_auth(auth_config.local_workspace_id),
                    is_guest,
                    has_explicit_token: true,
                });
            }
            Err(status) => return Err(status),
        }
    }

    if auth_config.mode == ArexAuthMode::Local {
        return Ok(BoundWorkspace {
            workspace_id: auth_config.local_workspace_id,
            workspace_auth: local_workspace_auth(auth_config.local_workspace_id),
            is_guest,
            has_explicit_token,
        });
    }

    Err(StatusCode::UNAUTHORIZED)
}

pub fn verify_edge_assertion_with_secret(
    token: &str,
    secret: &str,
) -> Result<BoundWorkspace, StatusCode> {
    let now = chrono::Utc::now().timestamp();
    let claims =
        verify_softprobe_assertion(token, secret, now).map_err(|_| StatusCode::UNAUTHORIZED)?;

    if claims.agent_id.is_some() || claims.agent_name.is_some() || claims.capabilities.is_some() {
        return Err(StatusCode::FORBIDDEN);
    }

    let workspace_auth =
        workspace_auth_from_assertion(&claims).map_err(|_| StatusCode::FORBIDDEN)?;
    let workspace_id =
        WorkspaceId::from_str(&workspace_auth.workspace_id).map_err(|_| StatusCode::FORBIDDEN)?;
    Ok(BoundWorkspace {
        workspace_id,
        workspace_auth,
        is_guest: false,
        has_explicit_token: true,
    })
}

fn verify_assertion_into_workspace(token: &str) -> Result<BoundWorkspace, StatusCode> {
    let secret = assertion_hmac_secret().ok_or(StatusCode::UNAUTHORIZED)?;
    verify_edge_assertion_with_secret(token, &secret)
}

pub trait HasArexAuthConfig {
    fn arex_auth_config(&self) -> &ArexAuthConfig;

    fn gateway_app_state(&self) -> Option<&crate::gateway::middleware::GatewayAppState> {
        None
    }
}

impl<S> FromRequestParts<S> for BoundWorkspace
where
    S: HasArexAuthConfig + Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        resolve_bound_workspace_from_parts(parts, state.arex_auth_config())
    }
}

/// Explicit workspace context passed into async replay tasks loaded from persisted `replay_plan`.
#[derive(Debug, Clone)]
pub struct WorkspaceContext {
    pub workspace_id: WorkspaceId,
    pub workspace_auth: WorkspaceAuth,
    pub allow_private_targets: bool,
}

impl WorkspaceContext {
    pub fn from_bound(bound: &BoundWorkspace) -> Self {
        Self {
            workspace_id: bound.workspace_id,
            workspace_auth: bound.workspace_auth.clone(),
            allow_private_targets: false,
        }
    }

    pub fn from_bound_with_config(bound: &BoundWorkspace, auth_config: &ArexAuthConfig) -> Self {
        Self {
            workspace_id: bound.workspace_id,
            workspace_auth: bound.workspace_auth.clone(),
            allow_private_targets: auth_config.allow_private_targets,
        }
    }

    pub fn from_workspace_id(workspace_id: WorkspaceId, auth_config: &ArexAuthConfig) -> Self {
        let workspace_auth = if workspace_id == auth_config.local_workspace_id {
            local_workspace_auth(workspace_id)
        } else {
            WorkspaceAuth {
                workspace_id: workspace_id.to_string(),
                bucket_name: "warehouse".to_string(),
                dataset_id: "default".to_string(),
                agent_id: None,
                agent_name: None,
            }
        };
        Self {
            workspace_id,
            workspace_auth,
            allow_private_targets: auth_config.allow_private_targets,
        }
    }
}

/// Caller identity resolved for OTLP ingest routes (accepts Workspace Ingestion Keys and ingest assertions).
#[derive(Debug, Clone)]
pub struct IngestWorkspace {
    pub workspace_id: WorkspaceId,
    pub workspace_auth: WorkspaceAuth,
}

fn authorize_ingest_assertion_claims(
    claims: &SoftprobeAssertionClaims,
) -> Result<IngestWorkspace, StatusCode> {
    let has_blank_agent_id = claims
        .agent_id
        .as_deref()
        .is_some_and(|agent_id| agent_id.trim().is_empty());
    let has_agent_claim =
        claims.agent_id.is_some() || claims.agent_name.is_some() || claims.capabilities.is_some();
    if has_agent_claim {
        if has_blank_agent_id {
            return Err(StatusCode::FORBIDDEN);
        }
        let has_ingest = claims
            .capabilities
            .as_ref()
            .is_some_and(|caps| caps.iter().any(|c| c == "ingest"));
        if !has_ingest {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    let workspace_auth =
        workspace_auth_from_assertion(claims).map_err(|_| StatusCode::FORBIDDEN)?;
    let workspace_id =
        WorkspaceId::from_str(&workspace_auth.workspace_id).map_err(|_| StatusCode::FORBIDDEN)?;
    Ok(IngestWorkspace {
        workspace_id,
        workspace_auth,
    })
}

pub async fn resolve_ingest_workspace_from_parts_with_gateway(
    parts: &Parts,
    auth_config: &ArexAuthConfig,
    gateway: Option<&crate::gateway::middleware::GatewayAppState>,
) -> Result<IngestWorkspace, StatusCode> {
    if let Some(ext) = parts.extensions.get::<WorkspaceAuth>() {
        let workspace_id =
            WorkspaceId::from_str(&ext.workspace_id).map_err(|_| StatusCode::FORBIDDEN)?;
        return Ok(IngestWorkspace {
            workspace_id,
            workspace_auth: ext.clone(),
        });
    }

    if let Some(raw_assertion) = parts
        .headers
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let secret = assertion_hmac_secret().ok_or(StatusCode::UNAUTHORIZED)?;
        let now = chrono::Utc::now().timestamp();
        let claims = verify_softprobe_assertion(raw_assertion, &secret, now)
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        return authorize_ingest_assertion_claims(&claims);
    }

    if let Some(raw_bearer) = extract_bearer_token(&parts.headers) {
        if raw_bearer.starts_with("spk_") {
            if let Some(gw) = gateway {
                if gw.repo().is_some() || gw.is_fixture_mode() {
                    match crate::gateway::middleware::resolve_spk_to_workspace_auth(gw, &raw_bearer)
                        .await
                    {
                        Ok(Some(ws_auth)) => {
                            let workspace_id = WorkspaceId::from_str(&ws_auth.workspace_id)
                                .map_err(|_| StatusCode::FORBIDDEN)?;
                            return Ok(IngestWorkspace {
                                workspace_id,
                                workspace_auth: ws_auth,
                            });
                        }
                        Ok(None) => return Err(StatusCode::UNAUTHORIZED),
                        Err(_) => return Err(StatusCode::BAD_GATEWAY),
                    }
                }
            }
            let claims = resolve_ingestion_key(&raw_bearer)
                .await
                .map_err(|err| match err {
                    IngestionKeyResolveError::Unauthorized
                    | IngestionKeyResolveError::Unconfigured => StatusCode::UNAUTHORIZED,
                    IngestionKeyResolveError::Upstream(_) => StatusCode::BAD_GATEWAY,
                })?;
            return authorize_ingest_assertion_claims(&claims);
        }
        if raw_bearer.chars().filter(|c| *c == '.').count() == 2 {
            if let Some(secret) = assertion_hmac_secret() {
                let now = chrono::Utc::now().timestamp();
                if let Ok(claims) = verify_softprobe_assertion(&raw_bearer, &secret, now) {
                    return authorize_ingest_assertion_claims(&claims);
                }
            }
        }
        if auth_config.mode == ArexAuthMode::Local {
            return Ok(IngestWorkspace {
                workspace_id: auth_config.local_workspace_id,
                workspace_auth: local_workspace_auth(auth_config.local_workspace_id),
            });
        }
        return Err(StatusCode::UNAUTHORIZED);
    }

    if auth_config.mode == ArexAuthMode::Local {
        return Ok(IngestWorkspace {
            workspace_id: auth_config.local_workspace_id,
            workspace_auth: local_workspace_auth(auth_config.local_workspace_id),
        });
    }

    Err(StatusCode::UNAUTHORIZED)
}

impl<S> FromRequestParts<S> for IngestWorkspace
where
    S: HasArexAuthConfig + Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        resolve_ingest_workspace_from_parts_with_gateway(
            parts,
            state.arex_auth_config(),
            state.gateway_app_state(),
        )
        .await
    }
}

/// Capability required on `X-Softprobe-Assertion` tokens authorizing `/v1/traces/recording` (§1.2, §5.3.2).
pub const RECORDING_INGEST_CAPABILITY: &str = "recording:ingest";

/// Dedicated recording identity for ingestion and the replay host protocol.
#[derive(Debug, Clone)]
pub struct RecordingIngestWorkspace {
    subject: String,
    pub workspace_id: WorkspaceId,
    pub workspace_auth: WorkspaceAuth,
}

#[derive(Debug, Deserialize)]
struct RecordingAssertionClaims {
    iss: String,
    aud: JwtAudience,
    sub: String,
    workspace_id: String,
    #[serde(default)]
    capabilities: Option<Vec<String>>,
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    agent_name: Option<String>,
}

fn verify_recording_assertion_token(
    token: &str,
    secrets: &[&str],
) -> Result<RecordingIngestWorkspace, StatusCode> {
    let now = chrono::Utc::now().timestamp();
    let mut verified_claims: Option<RecordingAssertionClaims> = None;
    for &secret in secrets {
        let s = secret.trim();
        if s.is_empty() {
            continue;
        }
        if let Ok(claims) = verify_jwt_hs256::<RecordingAssertionClaims>(token, s, now) {
            verified_claims = Some(claims);
            break;
        }
    }
    let claims = verified_claims.ok_or(StatusCode::UNAUTHORIZED)?;

    // Accept backend-minted (`iss = "sp-backend"`, `aud = "thelake"`) and edge-minted recording assertions.
    let iss_ok = matches!(claims.iss.as_str(), "sp-backend" | "softprobe-edge");
    let aud_ok = claims.aud.contains("thelake") || claims.aud.contains("sp-backend");
    if !iss_ok || !aud_ok || claims.sub.trim().is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }

    let has_recording_cap = claims
        .capabilities
        .as_ref()
        .is_some_and(|caps| caps.iter().any(|c| c == RECORDING_INGEST_CAPABILITY));
    if !has_recording_cap {
        return Err(StatusCode::FORBIDDEN);
    }

    let workspace_id =
        WorkspaceId::from_str(&claims.workspace_id).map_err(|_| StatusCode::FORBIDDEN)?;
    let workspace_auth = WorkspaceAuth {
        workspace_id: workspace_id.to_string(),
        bucket_name: std::env::var("DATALAKE_BUCKET").unwrap_or_else(|_| "warehouse".to_string()),
        dataset_id: "default".to_string(),
        agent_id: claims
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        agent_name: claims
            .agent_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    };
    Ok(RecordingIngestWorkspace {
        subject: claims.sub,
        workspace_id,
        workspace_auth,
    })
}

fn recording_bearer_token_matches(presented: &str, configured: &str) -> bool {
    let a = presented.trim().as_bytes();
    let b = configured.trim().as_bytes();
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn non_dev_recording_secret(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == DEV_ASSERTION_SECRET {
        None
    } else {
        Some(trimmed)
    }
}

/// Fail-closed authenticator for `POST /v1/traces/recording` (§1.2, §5.3.2).
///
/// Strictly enforces explicit recording trust configuration and rejects:
/// - implicit development secrets (`DEV_ASSERTION_SECRET`) in ALL modes (including Local & Fixture!),
/// - unconfigured defaults where no explicit recording secret or recording bearer token is set,
/// - implicit shared assertion fallback when a dedicated recording bearer token is configured,
/// - missing credentials (even in Local mode!),
/// - ordinary observation `spk_*` ingestion keys (HTTP 403),
/// - assertions lacking the explicit `"recording:ingest"` capability (HTTP 403),
/// - invalid/expired tokens or wrong recording bearer tokens (HTTP 401).
pub fn resolve_recording_ingest_workspace_from_headers(
    headers: &HeaderMap,
    auth_config: &ArexAuthConfig,
    gateway: Option<&crate::gateway::middleware::GatewayAppState>,
) -> Result<RecordingIngestWorkspace, StatusCode> {
    resolve_recording_ingest_workspace_with_config(
        headers,
        auth_config,
        gateway.map(|gw| &gw.gateway.config),
    )
}

pub fn resolve_recording_ingest_workspace_with_config(
    headers: &HeaderMap,
    auth_config: &ArexAuthConfig,
    gateway_config: Option<&crate::gateway::GatewayConfig>,
) -> Result<RecordingIngestWorkspace, StatusCode> {
    let env_rec_token = std::env::var("SOFTPROBE_RECORDING_INGEST_TOKEN")
        .or_else(|_| std::env::var("SP_THELAKE_RECORDING_BEARER_TOKEN"))
        .or_else(|_| std::env::var("RECORDING_INGEST_TOKEN"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let configured_rec_token = gateway_config
        .and_then(|cfg| cfg.recording_ingest_token.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(env_rec_token.as_deref());

    let env_rec_secret = std::env::var("SOFTPROBE_RECORDING_ASSERTION_SECRET")
        .or_else(|_| std::env::var("RECORDING_ASSERTION_SECRET"))
        .or_else(|_| std::env::var("RECORDING_ASSERTION_HMAC_SECRET"))
        .ok()
        .and_then(|s| non_dev_recording_secret(&s).map(str::to_string));
    let cfg_rec_secret = gateway_config
        .and_then(|cfg| cfg.recording_assertion_secret.as_deref())
        .and_then(non_dev_recording_secret);

    // P0-01: Recording authorization MUST NEVER implicitly trust DEV_ASSERTION_SECRET OR
    // fall back to the general observation/gateway assertion secret (`assertion_hmac_secret` /
    // `ASSERTION_HMAC_SECRET`). Only explicitly configured dedicated recording credentials
    // (`recording_assertion_secret` or `recording_ingest_token`) can authorize `/v1/traces/recording`.
    let mut assertion_secrets: Vec<&str> = Vec::new();
    if let Some(s) = cfg_rec_secret {
        assertion_secrets.push(s);
    }
    if let Some(ref s) = env_rec_secret {
        if !assertion_secrets.contains(&s.as_str()) {
            assertion_secrets.push(s.as_str());
        }
    }

    let raw_assertion = headers
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_bearer = extract_bearer_token(headers);

    if let Some(assertion) = raw_assertion {
        let verified = verify_recording_assertion_token(assertion, &assertion_secrets)?;
        // If caller ALSO presented an Authorization: Bearer header and a dedicated recording token
        // is configured, verify it matches (never accept an observation spk_ token alongside).
        if let Some(bearer) = raw_bearer.as_deref() {
            if bearer.starts_with("spk_") {
                return Err(StatusCode::FORBIDDEN);
            }
            if let Some(expected_tok) = configured_rec_token {
                if !recording_bearer_token_matches(bearer, expected_tok) {
                    return Err(StatusCode::UNAUTHORIZED);
                }
            }
        }
        return Ok(verified);
    }

    let Some(bearer) = raw_bearer.as_deref() else {
        return Err(StatusCode::UNAUTHORIZED);
    };

    if bearer.starts_with("spk_") {
        return Err(StatusCode::FORBIDDEN);
    }

    // Support recording-scoped assertion JWT passed as Authorization: Bearer <jwt>
    if bearer.chars().filter(|c| *c == '.').count() == 2 {
        match verify_recording_assertion_token(bearer, &assertion_secrets) {
            Ok(verified) => return Ok(verified),
            Err(StatusCode::FORBIDDEN) => return Err(StatusCode::FORBIDDEN),
            Err(_) => {
                // Fall through to dedicated recording bearer token check (in case opaque token has dots)
            }
        }
    }

    let Some(expected_tok) = configured_rec_token else {
        return Err(StatusCode::UNAUTHORIZED);
    };
    if !recording_bearer_token_matches(bearer, expected_tok) {
        return Err(StatusCode::UNAUTHORIZED);
    }

    let ws_id = gateway_config
        .and_then(|cfg| cfg.recording_workspace_id)
        .or_else(|| {
            std::env::var("SOFTPROBE_RECORDING_WORKSPACE_ID")
                .ok()
                .and_then(|s| WorkspaceId::from_str(&s).ok())
        })
        .or_else(|| {
            if auth_config.mode == ArexAuthMode::Local {
                Some(auth_config.local_workspace_id)
            } else {
                None
            }
        })
        .ok_or(StatusCode::FORBIDDEN)?;

    Ok(RecordingIngestWorkspace {
        subject: "dedicated-recording-token".into(),
        workspace_id: ws_id,
        workspace_auth: local_workspace_auth(ws_id),
    })
}

impl<S> FromRequestParts<S> for RecordingIngestWorkspace
where
    S: HasArexAuthConfig + Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let _ = parts.headers.get(header::AUTHORIZATION);
        resolve_recording_ingest_workspace_from_headers(
            &parts.headers,
            state.arex_auth_config(),
            state.gateway_app_state(),
        )
    }
}

/// Replay hosts can receive captured request bodies. Observation-only keys cannot.
pub(crate) struct ReplayCaller {
    pub workspace_id: WorkspaceId,
    pub principal: String,
}

impl FromRequestParts<crate::routes::ArexState> for ReplayCaller {
    type Rejection = StatusCode;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &crate::routes::ArexState,
    ) -> Result<Self, StatusCode> {
        if let Some(rec) = parts.extensions.get::<RecordingIngestWorkspace>() {
            return Ok(Self {
                workspace_id: rec.workspace_id,
                principal: format!(
                    "recording:{}",
                    json!([rec.subject, rec.workspace_auth.agent_id])
                ),
            });
        }
        let bound = BoundWorkspace::from_request_parts(parts, state).await?;
        let identity = parts
            .extensions
            .get::<GatewayIdentity>()
            .ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(Self {
            workspace_id: bound.workspace_id,
            principal: format!("user:{}", identity.sub),
        })
    }
}

/// Auth extractor for agent mock-lookup and replay-callback routes:
/// accepts either a Workspace Ingestion Key / ingest assertion (`Agent`)
/// or a full workspace `BoundWorkspace` (`Workspace`).
#[derive(Debug, Clone)]
pub enum AgentOrWorkspaceAuth {
    Agent(IngestWorkspace),
    Workspace(BoundWorkspace),
}

impl AgentOrWorkspaceAuth {
    pub fn workspace_id(&self) -> WorkspaceId {
        match self {
            Self::Agent(ingest) => ingest.workspace_id,
            Self::Workspace(bw) => bw.workspace_id,
        }
    }

    pub fn workspace_auth(&self) -> &WorkspaceAuth {
        match self {
            Self::Agent(ingest) => &ingest.workspace_auth,
            Self::Workspace(bw) => &bw.workspace_auth,
        }
    }

    pub fn workspace_context(&self) -> WorkspaceContext {
        WorkspaceContext {
            workspace_id: self.workspace_id(),
            workspace_auth: self.workspace_auth().clone(),
            allow_private_targets: false,
        }
    }

    pub fn is_agent(&self) -> bool {
        matches!(self, Self::Agent(_))
    }
}

pub async fn resolve_agent_or_workspace_auth_from_parts_with_gateway(
    parts: &Parts,
    auth_config: &ArexAuthConfig,
    gateway: Option<&crate::gateway::middleware::GatewayAppState>,
) -> Result<AgentOrWorkspaceAuth, StatusCode> {
    if let Some(rec) = parts.extensions.get::<RecordingIngestWorkspace>() {
        return Ok(AgentOrWorkspaceAuth::Agent(IngestWorkspace {
            workspace_id: rec.workspace_id,
            workspace_auth: rec.workspace_auth.clone(),
        }));
    }
    match resolve_bound_workspace_from_parts(parts, auth_config) {
        Ok(bw) => Ok(AgentOrWorkspaceAuth::Workspace(bw)),
        Err(StatusCode::FORBIDDEN) => {
            resolve_ingest_workspace_from_parts_with_gateway(parts, auth_config, gateway)
                .await
                .map(AgentOrWorkspaceAuth::Agent)
        }
        Err(status) => Err(status),
    }
}

impl<S> FromRequestParts<S> for AgentOrWorkspaceAuth
where
    S: HasArexAuthConfig + Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        resolve_agent_or_workspace_auth_from_parts_with_gateway(
            parts,
            state.arex_auth_config(),
            state.gateway_app_state(),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header, HeaderValue, Request};

    #[test]
    fn inspect_caller_headers_handles_case_insensitive_bearer() {
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("bearer guest"),
        );
        assert_eq!(inspect_caller_headers(&h), (true, true));
    }

    #[test]
    fn bound_workspace_rejects_gateway_ingestion_key_without_agent_id() {
        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
        let mut req = Request::builder()
            .uri("/v1/arex/test-cases")
            .body(())
            .unwrap();
        req.extensions_mut().insert(local_workspace_auth(ws));
        req.extensions_mut().insert(GatewayIdentity {
            sub: "key-owner".to_string(),
            email: None,
            workspace_id: Some(ws.as_uuid()),
            agent_id: None,
            agent_name: None,
            capabilities: vec!["ingest".to_string()],
            roles: vec!["member".to_string()],
            workspace_pinned: false,
        });
        let (parts, _) = req.into_parts();
        let err = resolve_bound_workspace_from_parts(&parts, &ArexAuthConfig::cloud_default())
            .expect_err("ingestion key identity must be forbidden for BoundWorkspace");
        assert_eq!(err, StatusCode::FORBIDDEN);
    }

    #[test]
    fn bound_workspace_preserves_explicit_token_flag_in_local_mode() {
        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
        let mut req = Request::builder()
            .uri("/api/userGroup/my")
            .body(())
            .unwrap();
        req.extensions_mut().insert(local_workspace_auth(ws));
        let (parts, _) = req.into_parts();
        let bw = resolve_bound_workspace_from_parts(&parts, &ArexAuthConfig::local_with(ws))
            .expect("local mode bound workspace");
        assert!(!bw.has_explicit_token);

        let mut req_with_hdr = Request::builder()
            .uri("/api/userGroup/my")
            .header(header::AUTHORIZATION, "bearer some-token")
            .body(())
            .unwrap();
        req_with_hdr
            .extensions_mut()
            .insert(local_workspace_auth(ws));
        let (parts_with_hdr, _) = req_with_hdr.into_parts();
        let bw_explicit =
            resolve_bound_workspace_from_parts(&parts_with_hdr, &ArexAuthConfig::local_with(ws))
                .expect("local mode with bearer");
        assert!(bw_explicit.has_explicit_token);
    }

    fn sign_test_recording_jwt(ws: WorkspaceId, capabilities: Vec<&str>, secret: &str) -> String {
        let now = chrono::Utc::now().timestamp();
        crate::crypto::sign_jwt_hs256(
            &serde_json::json!({
                "iss": "sp-backend",
                "aud": "thelake",
                "sub": "rec-test",
                "workspace_id": ws.to_string(),
                "capabilities": capabilities,
                "roles": ["owner"],
                "iat": now,
                "exp": now + 600,
            }),
            secret,
        )
        .expect("sign recording jwt")
    }

    #[test]
    fn recording_auth_never_trusts_dev_assertion_secret_in_any_mode() {
        use crate::crypto::DEV_ASSERTION_SECRET;
        use crate::gateway::config::GatewayConfig;

        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
        let gw_local = GatewayConfig::local_default(ws);
        assert_eq!(gw_local.assertion_hmac_secret, DEV_ASSERTION_SECRET);
        let mut gw_fixture = GatewayConfig::local_default(ws);
        gw_fixture.dev_fixtures = true;

        let dev_jwt = sign_test_recording_jwt(ws, vec!["recording:ingest"], DEV_ASSERTION_SECRET);
        let mut h_assert = HeaderMap::new();
        h_assert.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&dev_jwt).unwrap(),
        );
        let mut h_bearer = HeaderMap::new();
        h_bearer.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {dev_jwt}")).unwrap(),
        );

        for (auth_cfg, gw_cfg) in [
            (ArexAuthConfig::local_with(ws), &gw_local),
            (ArexAuthConfig::local_with(ws), &gw_fixture),
            (ArexAuthConfig::cloud_default(), &gw_local),
            (ArexAuthConfig::cloud_default(), &gw_fixture),
        ] {
            assert_eq!(
                resolve_recording_ingest_workspace_with_config(&h_assert, &auth_cfg, Some(gw_cfg))
                    .expect_err("DEV_ASSERTION_SECRET assertion must be rejected"),
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(
                resolve_recording_ingest_workspace_with_config(&h_bearer, &auth_cfg, Some(gw_cfg))
                    .expect_err("DEV_ASSERTION_SECRET bearer jwt must be rejected"),
                StatusCode::UNAUTHORIZED
            );
        }
    }

    #[test]
    fn recording_auth_token_only_mode_rejects_dev_and_shared_assertion_secrets() {
        use crate::crypto::DEV_ASSERTION_SECRET;
        use crate::gateway::config::GatewayConfig;

        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
        let mut gw_cfg = GatewayConfig::local_default(ws);
        gw_cfg.assertion_hmac_secret = "shared-observation-hmac-secret-32b".to_string();
        gw_cfg.recording_assertion_secret = None;
        gw_cfg.recording_ingest_token = Some("rec-dedicated-token-abc".to_string());
        gw_cfg.recording_workspace_id = Some(ws);
        let cfg = ArexAuthConfig::local_with(ws);

        // DEV_ASSERTION_SECRET signed JWT -> 401
        let dev_jwt = sign_test_recording_jwt(ws, vec!["recording:ingest"], DEV_ASSERTION_SECRET);
        let mut h_dev = HeaderMap::new();
        h_dev.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&dev_jwt).unwrap(),
        );
        assert_eq!(
            resolve_recording_ingest_workspace_with_config(&h_dev, &cfg, Some(&gw_cfg))
                .unwrap_err(),
            StatusCode::UNAUTHORIZED
        );

        // Shared non-recording assertion_hmac_secret JWT must NOT authorize recording when only recording_ingest_token is set -> 401
        let shared_jwt = sign_test_recording_jwt(
            ws,
            vec!["recording:ingest"],
            "shared-observation-hmac-secret-32b",
        );
        let mut h_shared = HeaderMap::new();
        h_shared.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&shared_jwt).unwrap(),
        );
        assert_eq!(
            resolve_recording_ingest_workspace_with_config(&h_shared, &cfg, Some(&gw_cfg))
                .unwrap_err(),
            StatusCode::UNAUTHORIZED
        );

        // Ordinary spk_* observation key -> 403
        let mut h_spk = HeaderMap::new();
        h_spk.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer spk_obs_key"),
        );
        assert_eq!(
            resolve_recording_ingest_workspace_with_config(&h_spk, &cfg, Some(&gw_cfg))
                .unwrap_err(),
            StatusCode::FORBIDDEN
        );

        // Dedicated recording bearer token -> Ok
        let mut h_ok = HeaderMap::new();
        h_ok.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer rec-dedicated-token-abc"),
        );
        let resolved =
            resolve_recording_ingest_workspace_with_config(&h_ok, &cfg, Some(&gw_cfg)).unwrap();
        assert_eq!(resolved.workspace_id, ws);
    }

    #[test]
    fn recording_auth_explicit_non_dev_secret_accepts_recording_and_rejects_dev_override() {
        use crate::crypto::DEV_ASSERTION_SECRET;
        use crate::gateway::config::GatewayConfig;

        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();

        // Even if someone explicitly passes DEV_ASSERTION_SECRET as recording_assertion_secret, reject it!
        let mut bad_cfg = GatewayConfig::local_default(ws);
        bad_cfg.recording_assertion_secret = Some(DEV_ASSERTION_SECRET.to_string());
        let dev_jwt = sign_test_recording_jwt(ws, vec!["recording:ingest"], DEV_ASSERTION_SECRET);
        let mut h_dev = HeaderMap::new();
        h_dev.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&dev_jwt).unwrap(),
        );
        assert_eq!(
            resolve_recording_ingest_workspace_with_config(
                &h_dev,
                &ArexAuthConfig::cloud_default(),
                Some(&bad_cfg)
            )
            .unwrap_err(),
            StatusCode::UNAUTHORIZED
        );

        // Explicit non-dev recording_assertion_secret accepts recording:ingest and forbids obs-only ingest.
        let rec_secret = "explicit-recording-assertion-secret-32b";
        let mut ok_cfg = GatewayConfig::local_default(ws);
        ok_cfg.recording_assertion_secret = Some(rec_secret.to_string());

        let rec_jwt = sign_test_recording_jwt(ws, vec!["recording:ingest"], rec_secret);
        let mut h_rec = HeaderMap::new();
        h_rec.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&rec_jwt).unwrap(),
        );
        let verified = resolve_recording_ingest_workspace_with_config(
            &h_rec,
            &ArexAuthConfig::cloud_default(),
            Some(&ok_cfg),
        )
        .expect("explicit non-dev recording assertion must succeed");
        assert_eq!(verified.workspace_id, ws);

        let obs_jwt = sign_test_recording_jwt(ws, vec!["ingest"], rec_secret);
        let mut h_obs = HeaderMap::new();
        h_obs.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&obs_jwt).unwrap(),
        );
        assert_eq!(
            resolve_recording_ingest_workspace_with_config(
                &h_obs,
                &ArexAuthConfig::cloud_default(),
                Some(&ok_cfg)
            )
            .unwrap_err(),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn recording_auth_never_falls_back_to_non_dev_general_assertion_secret_when_dedicated_settings_absent(
    ) {
        use crate::gateway::config::GatewayConfig;

        let ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
        let general_non_dev_secret = "operator-general-non-dev-hmac-secret-32b";
        let mut gw_cfg = GatewayConfig::local_default(ws);
        gw_cfg.assertion_hmac_secret = general_non_dev_secret.to_string();
        gw_cfg.recording_assertion_secret = None;
        gw_cfg.recording_ingest_token = None;

        let general_rec_jwt =
            sign_test_recording_jwt(ws, vec!["recording:ingest"], general_non_dev_secret);
        let mut h_assert = HeaderMap::new();
        h_assert.insert(
            softprobe_runtime::softprobe_assertion::ASSERTION_HEADER,
            HeaderValue::from_str(&general_rec_jwt).unwrap(),
        );
        let mut h_bearer = HeaderMap::new();
        h_bearer.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {general_rec_jwt}")).unwrap(),
        );

        for auth_cfg in [
            ArexAuthConfig::local_with(ws),
            ArexAuthConfig::cloud_default(),
        ] {
            assert_eq!(
                resolve_recording_ingest_workspace_with_config(&h_assert, &auth_cfg, Some(&gw_cfg))
                    .expect_err("general assertion secret must NOT authorize recording"),
                StatusCode::UNAUTHORIZED
            );
            assert_eq!(
                resolve_recording_ingest_workspace_with_config(&h_bearer, &auth_cfg, Some(&gw_cfg))
                    .expect_err("general assertion bearer JWT must NOT authorize recording"),
                StatusCode::UNAUTHORIZED
            );
        }
    }
}
