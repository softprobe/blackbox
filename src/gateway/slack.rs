use crate::crypto::{decrypt_v1_aes_gcm, encrypt_v1_aes_gcm};
use crate::gateway::middleware::{gateway_error, gateway_json, GatewayAppState, GatewayIdentity};
use crate::gateway::repo::WorkspaceSlackInstallRow;
use axum::extract::{Query, State};
use axum::http::header::LOCATION;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Json;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use url::Url;
use uuid::Uuid;

const SLACK_BOT_SCOPES: &str = "chat:write,channels:read,groups:read,im:read,mpim:read";

#[derive(Debug, Clone)]
pub struct ResolvedSlackDestination {
    pub team_id: String,
    pub channel_id: String,
    pub channel_name: Option<String>,
    pub bot_token: String,
    pub source: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlackChannel {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct SlackPatchBody {
    pub default_channel_id: Option<String>,
    pub default_channel_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SlackOAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SlackOAuthState {
    workspace_id: String,
    sub: String,
    exp: i64,
    nonce: String,
}

fn hmac_sha256(secret: &str, msg: &[u8]) -> Result<Vec<u8>, String> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|e| format!("hmac key: {e}"))?;
    mac.update(msg);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn slack_token_prefix(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.len() <= 14 {
        trimmed.to_string()
    } else {
        format!("{}...", &trimmed[..12])
    }
}

fn state_signing_secret(state: &GatewayAppState) -> Option<&str> {
    state
        .gateway
        .config
        .slack_token_encryption_key
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| state.try_assertion_secret())
}

fn sign_oauth_state(payload: &SlackOAuthState, secret: &str) -> Result<String, String> {
    let json_bytes = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let body = URL_SAFE_NO_PAD.encode(json_bytes);
    let sig = hmac_sha256(secret, body.as_bytes())?;
    Ok(format!("{body}.{}", URL_SAFE_NO_PAD.encode(sig)))
}

fn verify_oauth_state(raw: &str, secret: &str) -> Option<SlackOAuthState> {
    let mut parts = raw.split('.');
    let body = parts.next()?;
    let sig_b64 = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(body.as_bytes());
    mac.verify_slice(&sig).ok()?;
    let payload_bytes = URL_SAFE_NO_PAD.decode(body).ok()?;
    let parsed: SlackOAuthState = serde_json::from_slice(&payload_bytes).ok()?;
    if Uuid::parse_str(parsed.workspace_id.trim()).is_err()
        || parsed.sub.trim().is_empty()
        || parsed.exp < Utc::now().timestamp()
    {
        return None;
    }
    Some(parsed)
}

fn public_install_status(install: Option<&WorkspaceSlackInstallRow>) -> Value {
    match install {
        Some(inst) if inst.status == "active" => json!({
            "status": "connected",
            "team_id": inst.team_id,
            "team_name": inst.team_name,
            "bot_token_prefix": inst.bot_token_prefix,
            "default_channel_id": inst.default_channel_id,
            "default_channel_name": inst.default_channel_name,
            "installed_at": inst.installed_at.to_rfc3339(),
        }),
        _ => json!({
            "status": "disconnected",
            "team_id": null,
            "team_name": null,
            "bot_token_prefix": null,
            "default_channel_id": null,
            "default_channel_name": null,
            "installed_at": null,
        }),
    }
}

async fn require_workspace_member(
    state: &GatewayAppState,
    identity: &GatewayIdentity,
) -> Result<(Uuid, String), Box<Response>> {
    let Some(ws_id) = identity.workspace_id else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Active workspace is required",
        )));
    };
    if state.is_fixture_mode() || state.is_local_mode() || state.repo().is_none() {
        return Ok((ws_id, identity.sub.clone()));
    }
    let Some(user_id) = identity.user_uuid() else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Not a workspace member",
        )));
    };
    let repo = state.repo().expect("checked repo is some");
    let member = repo
        .get_workspace_member(ws_id, user_id)
        .await
        .map_err(|e| {
            Box::new(gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                e.to_string(),
            ))
        })?;
    let Some(m) = member else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Not a workspace member",
        )));
    };
    if m.status != "active" {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Not a workspace member",
        )));
    }
    Ok((ws_id, identity.sub.clone()))
}

async fn require_workspace_admin(
    state: &GatewayAppState,
    identity: &GatewayIdentity,
) -> Result<(Uuid, String), Box<Response>> {
    let Some(ws_id) = identity.workspace_id else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Active workspace is required",
        )));
    };
    if state.is_fixture_mode() || state.is_local_mode() || state.repo().is_none() {
        return Ok((ws_id, identity.sub.clone()));
    }
    let Some(user_id) = identity.user_uuid() else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Not a workspace member",
        )));
    };
    let repo = state.repo().expect("checked repo is some");
    let member = repo
        .get_workspace_member(ws_id, user_id)
        .await
        .map_err(|e| {
            Box::new(gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                e.to_string(),
            ))
        })?;
    let Some(m) = member else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Not a workspace member",
        )));
    };
    if m.status != "active" || (m.role != "owner" && m.role != "admin") {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace admin required",
        )));
    }
    Ok((ws_id, identity.sub.clone()))
}

fn slack_api_base(state: &GatewayAppState) -> &str {
    state.gateway.config.slack_api_base.trim_end_matches('/')
}

pub async fn resolve_alert_channel(
    state: &GatewayAppState,
    workspace_id: Uuid,
    agent_id: Option<&str>,
) -> Result<ResolvedSlackDestination, (StatusCode, String)> {
    let install = if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            repo.get_active_slack_install(workspace_id)
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        } else {
            None
        }
    } else {
        None
    };

    if let Some(inst) = install {
        let Some(enc_key) = state
            .gateway
            .config
            .slack_token_encryption_key
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Slack token encryption is not configured".to_string(),
            ));
        };

        let mut channel_id: Option<String> = None;
        let mut channel_name: Option<String> = inst.default_channel_name.clone();
        if let (Some(aid), Some(repo)) = (agent_id, state.repo()) {
            if let Ok(Some(ag)) = repo.get_agent(workspace_id, aid).await {
                if let Some(ch) = ag
                    .slack_channel
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    channel_id = Some(ch.to_string());
                    channel_name = None;
                }
            }
        }
        if channel_id.is_none() {
            channel_id = inst.default_channel_id.clone();
            channel_name = inst.default_channel_name.clone();
        }
        let Some(cid) = channel_id.filter(|s| !s.trim().is_empty()) else {
            return Err((
                StatusCode::BAD_REQUEST,
                "Configure a default Slack channel or agent channel".to_string(),
            ));
        };
        let bot_token = decrypt_v1_aes_gcm(&inst.bot_token_ciphertext, enc_key).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("decrypt slack token: {e}"),
            )
        })?;
        return Ok(ResolvedSlackDestination {
            team_id: inst.team_id,
            channel_id: cid,
            channel_name,
            bot_token,
            source: "install",
        });
    }

    if let (Some(bot_tok), Some(ch_id)) = (
        state
            .gateway
            .config
            .slack_bot_token
            .as_deref()
            .filter(|s| !s.is_empty()),
        state
            .gateway
            .config
            .slack_channel_id
            .as_deref()
            .filter(|s| !s.is_empty()),
    ) {
        return Ok(ResolvedSlackDestination {
            team_id: state
                .gateway
                .config
                .slack_team_id
                .clone()
                .unwrap_or_default(),
            channel_id: ch_id.to_string(),
            channel_name: None,
            bot_token: bot_tok.to_string(),
            source: "pilot_env",
        });
    }

    Err((
        StatusCode::SERVICE_UNAVAILABLE,
        "Slack is not connected for this workspace".to_string(),
    ))
}

pub async fn post_slack_message(
    state: &GatewayAppState,
    token: &str,
    channel: &str,
    text: &str,
    blocks: Value,
) -> Result<(bool, Option<String>, Option<String>, Option<String>), String> {
    let url = format!("{}/api/chat.postMessage", slack_api_base(state));
    let resp = state
        .gateway
        .http_client
        .post(&url)
        .bearer_auth(token)
        .json(&json!({
            "channel": channel,
            "text": text,
            "blocks": blocks,
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status_ok = resp.status().is_success();
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    let api_ok = body.get("ok").and_then(Value::as_bool) == Some(true);
    let err = body
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_string);
    let ch = body
        .get("channel")
        .and_then(Value::as_str)
        .map(str::to_string);
    let ts = body.get("ts").and_then(Value::as_str).map(str::to_string);
    Ok((status_ok && api_ok, err, ch, ts))
}

async fn list_slack_channels_upstream(
    state: &GatewayAppState,
    bot_token: &str,
) -> Result<Vec<SlackChannel>, (StatusCode, String)> {
    let mut channels = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..10 {
        let mut url = Url::parse(&format!(
            "{}/api/users.conversations",
            slack_api_base(state)
        ))
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("types", "public_channel,private_channel");
            pairs.append_pair("exclude_archived", "true");
            pairs.append_pair("limit", "200");
            if let Some(c) = cursor.as_deref() {
                pairs.append_pair("cursor", c);
            }
        }
        let resp = state
            .gateway
            .http_client
            .get(url.as_str())
            .bearer_auth(bot_token)
            .send()
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
        let http_ok = resp.status().is_success();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
        if !http_ok || body.get("ok").and_then(Value::as_bool) != Some(true) {
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Unable to list Slack channels");
            return Err((StatusCode::BAD_GATEWAY, msg.to_string()));
        }
        if let Some(arr) = body.get("channels").and_then(Value::as_array) {
            for ch in arr {
                if let (Some(id), Some(name)) = (
                    ch.get("id").and_then(Value::as_str),
                    ch.get("name").and_then(Value::as_str),
                ) {
                    channels.push(SlackChannel {
                        id: id.to_string(),
                        name: name.to_string(),
                    });
                }
            }
        }
        let next_cursor = body
            .get("response_metadata")
            .and_then(|m| m.get("next_cursor"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        cursor = next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    channels.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(channels)
}

pub async fn get_slack_status_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let (ws_id, _) = match require_workspace_member(&state, &identity).await {
        Ok(v) => v,
        Err(res) => return *res,
    };
    if state.is_fixture_mode() || state.repo().is_none() {
        return gateway_json(StatusCode::OK, public_install_status(None));
    }
    let repo = state.repo().expect("checked repo");
    match repo.get_slack_install_any_status(ws_id).await {
        Ok(inst) => gateway_json(StatusCode::OK, public_install_status(inst.as_ref())),
        Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn list_slack_channels_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let (ws_id, _) = match require_workspace_member(&state, &identity).await {
        Ok(v) => v,
        Err(res) => return *res,
    };
    let install = if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            match repo.get_active_slack_install(ws_id).await {
                Ok(v) => v,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        } else {
            None
        }
    } else {
        None
    };

    let bot_token = if let Some(inst) = install {
        let Some(enc_key) = state
            .gateway
            .config
            .slack_token_encryption_key
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            return gateway_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Slack token encryption is not configured",
            );
        };
        match decrypt_v1_aes_gcm(&inst.bot_token_ciphertext, enc_key) {
            Ok(tok) => tok,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    } else if let Some(bot_tok) = state
        .gateway
        .config
        .slack_bot_token
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        bot_tok.to_string()
    } else {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack is not connected for this workspace",
        );
    };

    match list_slack_channels_upstream(&state, &bot_token).await {
        Ok(channels) => gateway_json(StatusCode::OK, json!({ "channels": channels })),
        Err((status, msg)) => gateway_error(status, msg),
    }
}

pub async fn patch_slack_channel_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Json(body): Json<SlackPatchBody>,
) -> Response {
    let (ws_id, _) = match require_workspace_admin(&state, &identity).await {
        Ok(v) => v,
        Err(res) => return *res,
    };
    let channel_id = body
        .default_channel_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(channel_id) = channel_id else {
        return gateway_error(StatusCode::BAD_REQUEST, "default_channel_id is required");
    };
    let channel_name = body
        .default_channel_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack is not connected for this workspace",
        );
    };
    match repo
        .update_slack_default_channel(ws_id, channel_id, channel_name)
        .await
    {
        Ok(Some(inst)) => gateway_json(StatusCode::OK, public_install_status(Some(&inst))),
        Ok(None) => gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack is not connected for this workspace",
        ),
        Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn delete_slack_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let (ws_id, _) = match require_workspace_admin(&state, &identity).await {
        Ok(v) => v,
        Err(res) => return *res,
    };
    if let Some(repo) = state.repo() {
        if let Err(e) = repo.disconnect_slack_install(ws_id).await {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
    }
    gateway_json(StatusCode::OK, public_install_status(None))
}

pub async fn slack_oauth_start_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let (ws_id, sub) = match require_workspace_admin(&state, &identity).await {
        Ok(v) => v,
        Err(res) => return *res,
    };
    let (Some(client_id), Some(redirect_uri)) = (
        state
            .gateway
            .config
            .slack_client_id
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
        state
            .gateway
            .config
            .slack_oauth_redirect_url
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
    ) else {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack OAuth is not configured",
        );
    };

    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; 16];
    if rng.fill(&mut nonce_bytes).is_err() {
        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, "RNG failure");
    }
    let oauth_state = SlackOAuthState {
        workspace_id: ws_id.to_string(),
        sub,
        exp: Utc::now().timestamp() + 600,
        nonce: URL_SAFE_NO_PAD.encode(nonce_bytes),
    };
    let Some(signing_secret) = state_signing_secret(&state) else {
        return gateway_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Slack OAuth signing secret is not configured",
        );
    };
    let signed_state = match sign_oauth_state(&oauth_state, signing_secret) {
        Ok(s) => s,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    let mut auth_url = match Url::parse("https://slack.com/oauth/v2/authorize") {
        Ok(u) => u,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    auth_url
        .query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("scope", SLACK_BOT_SCOPES)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", &signed_state);

    gateway_json(StatusCode::OK, json!({ "authorizeUrl": auth_url.as_str() }))
}

fn redirect_response(location: &str) -> Response {
    let mut res = Response::new(axum::body::Body::empty());
    *res.status_mut() = StatusCode::FOUND;
    if let Ok(hv) = HeaderValue::from_str(location) {
        res.headers_mut().insert(LOCATION, hv);
    }
    res
}

fn infer_redirect_origin(headers: &HeaderMap, state: &GatewayAppState) -> String {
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

pub async fn slack_oauth_callback_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    Query(query): Query<SlackOAuthCallbackQuery>,
) -> Response {
    let origin = infer_redirect_origin(&headers, &state);
    if let Some(err_param) = query.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let mut redir = Url::parse(&format!(
            "{origin}{}/",
            super::config::explorer_path_for_origin(&origin)
        ))
        .expect("valid origin");
        redir
            .query_pairs_mut()
            .append_pair("tab", "integrations")
            .append_pair("slack", "error")
            .append_pair("reason", err_param);
        return redirect_response(redir.as_str());
    }

    let (Some(code), Some(raw_state)) = (
        query
            .code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        query
            .state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Missing code or state");
    };

    let Some(signing_secret) = state_signing_secret(&state) else {
        return gateway_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Slack OAuth signing secret is not configured",
        );
    };
    let Some(parsed_state) = verify_oauth_state(raw_state, signing_secret) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid or expired OAuth state");
    };

    let (Some(client_id), Some(client_secret), Some(redirect_uri)) = (
        state
            .gateway
            .config
            .slack_client_id
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
        state
            .gateway
            .config
            .slack_client_secret
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
        state
            .gateway
            .config
            .slack_oauth_redirect_url
            .as_deref()
            .filter(|s| !s.trim().is_empty()),
    ) else {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack OAuth is not configured",
        );
    };

    let Some(enc_key) = state
        .gateway
        .config
        .slack_token_encryption_key
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    else {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Slack token encryption is not configured",
        );
    };

    let exchange_url = format!("{}/api/oauth.v2.access", slack_api_base(&state));
    let exchange_res = match state
        .gateway
        .http_client
        .post(&exchange_url)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("code", code),
            ("redirect_uri", redirect_uri),
        ])
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
    };
    let status_ok = exchange_res.status().is_success();
    let data: Value = match exchange_res.json().await {
        Ok(v) => v,
        Err(e) => return gateway_error(StatusCode::BAD_GATEWAY, e.to_string()),
    };
    let access_token = data.get("access_token").and_then(Value::as_str);
    let team_id = data
        .get("team")
        .and_then(|t| t.get("id"))
        .and_then(Value::as_str);
    if !status_ok
        || data.get("ok").and_then(Value::as_bool) != Some(true)
        || access_token.is_none()
        || team_id.is_none()
    {
        let msg = data
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Slack OAuth exchange failed");
        return gateway_error(StatusCode::BAD_GATEWAY, msg);
    }

    let access_token = access_token.expect("checked access_token");
    let team_id = team_id.expect("checked team_id");
    let team_name = data
        .get("team")
        .and_then(|t| t.get("name"))
        .and_then(Value::as_str);
    let enterprise_id = data
        .get("enterprise")
        .and_then(|e| e.get("id"))
        .and_then(Value::as_str);
    let bot_user_id = data.get("bot_user_id").and_then(Value::as_str);
    let scopes = data.get("scope").and_then(Value::as_str);

    let ciphertext = match encrypt_v1_aes_gcm(access_token, enc_key) {
        Ok(ct) => ct,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let ws_id = Uuid::parse_str(&parsed_state.workspace_id).expect("verified workspace uuid");
    let installed_by = Uuid::parse_str(parsed_state.sub.trim()).ok();

    if let Some(repo) = state.repo() {
        if let Err(e) = repo
            .upsert_slack_install(
                ws_id,
                team_id,
                team_name,
                enterprise_id,
                bot_user_id,
                &ciphertext,
                Some(&slack_token_prefix(access_token)),
                scopes,
                None,
                None,
                installed_by,
            )
            .await
        {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
    }

    let mut redir = Url::parse(&format!(
        "{origin}{}/",
        super::config::explorer_path_for_origin(&origin)
    ))
    .expect("valid origin");
    redir
        .query_pairs_mut()
        .append_pair("tab", "integrations")
        .append_pair("slack", "connected");
    redirect_response(redir.as_str())
}
