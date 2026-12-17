use crate::crypto::{random_urlsafe_token, sha256_hex};
use crate::gateway::email::{send_invite_email, InviteEmailInput};
use crate::gateway::http::GatewayHttp;
use crate::gateway::middleware::{gateway_error, gateway_json, GatewayAppState, GatewayIdentity};
use crate::gateway::repo::{AcceptInviteOutcome, CreateInviteOutcome, WorkspaceInviteRow};
use crate::gateway::supabase::fetch_supabase_admin_user;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use chrono::{Duration as ChronoDuration, Utc};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;
use uuid::Uuid;

static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
static INVITE_TOKEN_RE: OnceLock<Regex> = OnceLock::new();

#[derive(Debug, Deserialize)]
pub struct CreateInviteBody {
    pub email: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AcceptInviteBody {
    pub token: Option<String>,
}

struct AdminContext {
    user_id: Uuid,
    role: String,
}

fn is_valid_email(email: &str) -> bool {
    let re = EMAIL_RE
        .get_or_init(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("valid email regex"));
    email.len() <= 320 && re.is_match(email)
}

fn is_valid_invite_role(role: &str) -> bool {
    matches!(role, "admin" | "member" | "viewer")
}

fn is_valid_member_role(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "member" | "viewer")
}

fn is_valid_invite_token(token: &str) -> bool {
    let re = INVITE_TOKEN_RE
        .get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{40,64}$").expect("invite token regex"));
    re.is_match(token)
}

fn to_invite_view(row: &WorkspaceInviteRow) -> Value {
    let status = if row.status == "pending" && row.expires_at <= Utc::now() {
        "expired"
    } else {
        row.status.as_str()
    };
    json!({
        "id": row.id,
        "workspace_id": row.workspace_id,
        "email": row.email,
        "role": row.role,
        "status": status,
        "expires_at": row.expires_at.to_rfc3339(),
        "last_sent_at": row.last_sent_at.map(|d| d.to_rfc3339()),
        "last_send_status": row.last_send_status,
        "last_send_error": row.last_send_error,
        "created_at": row.created_at.to_rfc3339(),
    })
}

async fn require_workspace_admin(
    state: &GatewayAppState,
    identity: &GatewayIdentity,
    workspace_id: Uuid,
) -> Result<AdminContext, Box<Response>> {
    let Some(user_id) = identity.user_uuid() else {
        return Err(Box::new(gateway_error(
            StatusCode::UNAUTHORIZED,
            "Sign in to manage workspace invitations",
        )));
    };
    if identity.workspace_pinned && identity.workspace_id != Some(workspace_id) {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace-scoped token cannot access another workspace",
        )));
    }
    let Some(repo) = state.repo() else {
        return Err(Box::new(gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Workspace database is not configured",
        )));
    };
    let member = repo
        .get_workspace_member(workspace_id, user_id)
        .await
        .map_err(|_| {
            Box::new(gateway_error(
                StatusCode::BAD_GATEWAY,
                "Unable to verify workspace membership",
            ))
        })?;
    let Some(m) = member else {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace owner or admin access is required",
        )));
    };
    if m.status != "active" || (m.role != "owner" && m.role != "admin") {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace owner or admin access is required",
        )));
    }
    Ok(AdminContext {
        user_id,
        role: m.role,
    })
}

pub async fn list_workspace_invites_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_admin(&state, &identity, workspace_id).await {
        return *err;
    }
    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to load workspace invitations",
        );
    };
    match repo.list_pending_workspace_invites(workspace_id).await {
        Ok(rows) => {
            let invites: Vec<Value> = rows.iter().map(to_invite_view).collect();
            gateway_json(StatusCode::OK, json!({ "invites": invites }))
        }
        Err(_) => gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to load workspace invitations",
        ),
    }
}

pub async fn list_workspace_members_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    let admin = match require_workspace_admin(&state, &identity, workspace_id).await {
        Ok(a) => a,
        Err(err) => return *err,
    };
    let Some(repo) = state.repo() else {
        return gateway_error(StatusCode::BAD_GATEWAY, "Unable to load workspace members");
    };
    let rows = match repo.list_active_workspace_members(workspace_id).await {
        Ok(r) => r,
        Err(_) => {
            return gateway_error(StatusCode::BAD_GATEWAY, "Unable to load workspace members")
        }
    };

    let http = GatewayHttp::for_workspace(&state, workspace_id, &headers);
    let mut members = Vec::with_capacity(rows.len());
    for row in rows {
        if !is_valid_member_role(&row.role) {
            continue;
        }
        let uid_str = row.user_id.to_string();
        let email = fetch_supabase_admin_user(&http, &state.gateway.config, &uid_str)
            .await
            .ok()
            .map(|u| u.email.trim().to_string())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "Email unavailable".to_string());

        members.push(json!({
            "user_id": row.user_id,
            "email": email,
            "role": row.role,
            "joined_at": row.joined_at.map(|d| d.to_rfc3339()),
            "is_current_user": row.user_id == admin.user_id,
        }));
    }
    gateway_json(StatusCode::OK, json!({ "members": members }))
}

pub async fn remove_workspace_member_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_user_id)): Path<(String, String)>,
) -> Response {
    let (Ok(workspace_id), Ok(member_user_id)) = (
        Uuid::parse_str(raw_ws_id.trim()),
        Uuid::parse_str(raw_user_id.trim()),
    ) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace member");
    };
    let admin = match require_workspace_admin(&state, &identity, workspace_id).await {
        Ok(a) => a,
        Err(err) => return *err,
    };
    if member_user_id == admin.user_id {
        return gateway_error(
            StatusCode::CONFLICT,
            "You cannot remove yourself from this workspace",
        );
    }
    let Some(repo) = state.repo() else {
        return gateway_error(StatusCode::BAD_GATEWAY, "Unable to load workspace member");
    };
    let member = match repo
        .get_workspace_member(workspace_id, member_user_id)
        .await
    {
        Ok(m) => m,
        Err(_) => return gateway_error(StatusCode::BAD_GATEWAY, "Unable to load workspace member"),
    };
    let Some(m) = member else {
        return gateway_error(StatusCode::NOT_FOUND, "Active workspace member not found");
    };
    if m.status != "active" || !is_valid_member_role(&m.role) {
        return gateway_error(StatusCode::NOT_FOUND, "Active workspace member not found");
    }
    if m.role == "owner" {
        return gateway_error(StatusCode::CONFLICT, "Workspace owners cannot be removed");
    }
    if m.role == "admin" && admin.role != "owner" {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Only a workspace owner can remove an admin",
        );
    }

    let removable: &[&str] = if admin.role == "owner" {
        &["admin", "member", "viewer"]
    } else {
        &["member", "viewer"]
    };
    match repo
        .remove_workspace_member(workspace_id, member_user_id, removable)
        .await
    {
        Ok(true) => gateway_json(StatusCode::OK, json!({ "removed": true })),
        Ok(false) => gateway_error(
            StatusCode::CONFLICT,
            "Workspace membership changed before it could be removed",
        ),
        Err(_) => gateway_error(StatusCode::BAD_GATEWAY, "Unable to remove workspace member"),
    }
}

async fn dispatch_invitation(
    state: &GatewayAppState,
    workspace_id: Uuid,
    email: &str,
    role: &str,
    actor: &AdminContext,
    success_status: StatusCode,
    headers: &HeaderMap,
) -> Response {
    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to create workspace invitation",
        );
    };
    let token = random_urlsafe_token(32);
    let token_hash = sha256_hex(token.as_bytes());
    let expires_at = Utc::now() + ChronoDuration::days(7);
    let http = GatewayHttp::for_workspace(state, workspace_id, headers);

    // Pre-check whether any active member in PG owns this email via Supabase Admin API when auth.users is absent.
    let mut external_already_member = false;
    if let Ok(members) = repo.list_active_workspace_members(workspace_id).await {
        let target_norm = email.trim().to_ascii_lowercase();
        for m in members {
            if let Ok(u) =
                fetch_supabase_admin_user(&http, &state.gateway.config, &m.user_id.to_string())
                    .await
            {
                if u.email.trim().eq_ignore_ascii_case(&target_norm) {
                    external_already_member = true;
                    break;
                }
            }
        }
    }

    let outcome = match repo
        .create_or_resend_workspace_invite(
            workspace_id,
            email,
            role,
            actor.user_id,
            &token_hash,
            expires_at,
            external_already_member,
        )
        .await
    {
        Ok(o) => o,
        Err(_) => {
            return gateway_error(
                StatusCode::BAD_GATEWAY,
                "Unable to create workspace invitation",
            )
        }
    };

    let (workspace_name, mut invite) = match outcome {
        CreateInviteOutcome::AlreadyMember => {
            return gateway_error(
                StatusCode::CONFLICT,
                "This person is already an active workspace member",
            )
        }
        CreateInviteOutcome::WorkspaceUnavailable => {
            return gateway_error(StatusCode::NOT_FOUND, "Workspace not found or inactive")
        }
        CreateInviteOutcome::Created {
            workspace_name,
            invite,
        }
        | CreateInviteOutcome::Resent {
            workspace_name,
            invite,
        } => (workspace_name, invite),
    };

    match send_invite_email(
        &http,
        &state.gateway.config,
        &InviteEmailInput {
            email: email.to_string(),
            workspace_name,
            role: role.to_string(),
            token,
        },
    )
    .await
    {
        Ok(()) => {
            let _ = repo
                .update_workspace_invite_send_status(workspace_id, invite.id, "sent", None)
                .await;
            invite.last_send_status = "sent".to_string();
            invite.last_sent_at = Some(Utc::now());
            invite.last_send_error = None;
            gateway_json(success_status, json!({ "invite": to_invite_view(&invite) }))
        }
        Err(failure) => {
            tracing::error!(error = %failure, "workspace invite email delivery failed");
            let err_msg = "Email delivery failed. Retry the invitation.";
            let _ = repo
                .update_workspace_invite_send_status(
                    workspace_id,
                    invite.id,
                    "failed",
                    Some(err_msg),
                )
                .await;
            invite.last_send_status = "failed".to_string();
            invite.last_send_error = Some(err_msg.to_string());
            gateway_json(
                StatusCode::BAD_GATEWAY,
                json!({
                    "message": "Invitation saved, but email could not be sent. Retry from Members.",
                    "invite": to_invite_view(&invite),
                }),
            )
        }
    }
}

pub async fn create_workspace_invite_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
    headers: HeaderMap,
    body: Result<Json<CreateInviteBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    let admin = match require_workspace_admin(&state, &identity, workspace_id).await {
        Ok(a) => a,
        Err(err) => return *err,
    };
    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let email = payload.email.as_deref().map(str::trim).unwrap_or("");
    let role = payload.role.as_deref().unwrap_or("member");
    if !is_valid_email(email) {
        return gateway_error(StatusCode::BAD_REQUEST, "Enter a valid email address");
    }
    if !is_valid_invite_role(role) {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "Role must be admin, member, or viewer",
        );
    }
    if role == "admin" && admin.role != "owner" {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Only workspace owners can invite admins",
        );
    }
    dispatch_invitation(
        &state,
        workspace_id,
        email,
        role,
        &admin,
        StatusCode::CREATED,
        &headers,
    )
    .await
}

pub async fn resend_workspace_invite_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_invite_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let (Ok(workspace_id), Ok(invite_id)) = (
        Uuid::parse_str(raw_ws_id.trim()),
        Uuid::parse_str(raw_invite_id.trim()),
    ) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid invitation id");
    };
    let admin = match require_workspace_admin(&state, &identity, workspace_id).await {
        Ok(a) => a,
        Err(err) => return *err,
    };
    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to resend workspace invitation",
        );
    };
    let invite = match repo
        .get_pending_workspace_invite(workspace_id, invite_id)
        .await
    {
        Ok(Some(i)) => i,
        Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Pending invitation not found"),
        Err(_) => {
            return gateway_error(
                StatusCode::BAD_GATEWAY,
                "Unable to resend workspace invitation",
            )
        }
    };
    if invite.role == "admin" && admin.role != "owner" {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Only workspace owners can resend admin invitations",
        );
    }
    dispatch_invitation(
        &state,
        workspace_id,
        &invite.email,
        &invite.role,
        &admin,
        StatusCode::OK,
        &headers,
    )
    .await
}

pub async fn revoke_workspace_invite_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_invite_id)): Path<(String, String)>,
) -> Response {
    let (Ok(workspace_id), Ok(invite_id)) = (
        Uuid::parse_str(raw_ws_id.trim()),
        Uuid::parse_str(raw_invite_id.trim()),
    ) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid invitation id");
    };
    if let Err(err) = require_workspace_admin(&state, &identity, workspace_id).await {
        return *err;
    }
    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to revoke workspace invitation",
        );
    };
    match repo.revoke_workspace_invite(workspace_id, invite_id).await {
        Ok(true) => gateway_json(StatusCode::OK, json!({ "revoked": true })),
        Ok(false) => gateway_error(StatusCode::NOT_FOUND, "Pending invitation not found"),
        Err(_) => gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to revoke workspace invitation",
        ),
    }
}

pub async fn accept_workspace_invite_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    body: Result<Json<AcceptInviteBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Some(user_id) = identity.user_uuid() else {
        return gateway_error(
            StatusCode::UNAUTHORIZED,
            "Sign in before accepting a workspace invitation",
        );
    };
    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let token = payload.token.as_deref().map(str::trim).unwrap_or("");
    if !is_valid_invite_token(token) {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid invitation link");
    }

    let auth_user = match fetch_supabase_admin_user(
        &GatewayHttp::new(&state.gateway.http_client),
        &state.gateway.config,
        &user_id.to_string(),
    )
    .await
    {
        Ok(u) => u,
        Err(_) => {
            return gateway_error(
                StatusCode::BAD_GATEWAY,
                "Unable to verify the signed-in account",
            )
        }
    };
    if !auth_user.verified || !is_valid_email(&auth_user.email) {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Verify your email before accepting this invitation",
        );
    }

    let Some(repo) = state.repo() else {
        return gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unable to accept workspace invitation",
        );
    };
    let token_hash = sha256_hex(token.as_bytes());
    let outcome = match repo
        .accept_workspace_invite(&token_hash, user_id, &auth_user.email)
        .await
    {
        Ok(o) => o,
        Err(_) => {
            return gateway_error(
                StatusCode::BAD_GATEWAY,
                "Unable to accept workspace invitation",
            )
        }
    };

    match outcome {
        AcceptInviteOutcome::EmailMismatch => gateway_error(
            StatusCode::FORBIDDEN,
            "This invitation was sent to a different email address. Sign in with the invited account.",
        ),
        AcceptInviteOutcome::Expired => gateway_error(
            StatusCode::GONE,
            "This invitation has expired. Ask an admin to resend it.",
        ),
        AcceptInviteOutcome::Revoked | AcceptInviteOutcome::Invalid => {
            gateway_error(StatusCode::NOT_FOUND, "This invitation link is no longer valid")
        }
        AcceptInviteOutcome::WorkspaceUnavailable => {
            gateway_error(StatusCode::GONE, "This workspace is no longer available")
        }
        AcceptInviteOutcome::Accepted {
            workspace_id,
            workspace_name,
            role,
            already_member,
        } => {
            if repo
                .upsert_selected_workspace(user_id, Some(workspace_id))
                .await
                .is_err()
            {
                return gateway_error(
                    StatusCode::BAD_GATEWAY,
                    "Invitation accepted. Reopen the link to finish workspace selection.",
                );
            }
            gateway_json(
                StatusCode::OK,
                json!({
                    "workspace": {
                        "id": workspace_id,
                        "name": workspace_name,
                        "status": "active",
                        "role": role,
                    },
                    "already_member": already_member,
                }),
            )
        }
    }
}
