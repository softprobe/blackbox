use crate::crypto::{
    decrypt_v1_aes_gcm, encrypt_v1_aes_gcm, mint_spk_ingestion_key, sha256_hex, spk_key_prefix,
    verify_jwt_hs256,
};
use crate::gateway::email::delete_supabase_admin_user;
use crate::gateway::middleware::{
    bearer_token, gateway_error, gateway_json, is_opaque_ingestion_key, load_selected_workspace_id,
    load_user_membership_ids, mint_gateway_assertion, resolve_ingestion_key_in_process,
    FixtureWorkspace, FixtureWorkspaceKey, GatewayAppState, GatewayAssertionClaims,
    GatewayIdentity, INTERNAL_EXPLORER_AUD, INTERNAL_THELAKE_ISS,
};
use crate::gateway::repo::WorkspaceIngestionKeyRow;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace::ScopeProvisioningRequest;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use std::collections::HashMap;
use url::Url;
use uuid::Uuid;

#[derive(Debug, Deserialize)]
pub struct CreateWorkspaceBody {
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateIngestionKeyBody {
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveIngestionKeyBody {
    pub ingestion_key: Option<String>,
}

#[allow(clippy::result_large_err)]
fn mint_key_material(
    state: &GatewayAppState,
) -> Result<(Uuid, String, String, String, String), Response> {
    let secret = state
        .gateway
        .config
        .ingestion_key_encryption_secret()
        .map_err(|e| gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let key_id = Uuid::new_v4();
    let plaintext = mint_spk_ingestion_key();
    let prefix = spk_key_prefix(&plaintext);
    let key_hash = sha256_hex(plaintext.as_bytes());
    let ciphertext = encrypt_v1_aes_gcm(&plaintext, secret)
        .map_err(|e| gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok((key_id, plaintext, prefix, key_hash, ciphertext))
}

fn isolated_workspace_scope_hints(
    base_schema: &str,
    base_path: &str,
    workspace_id: Uuid,
) -> (String, String) {
    let ws_hex = workspace_id.simple().to_string();
    let trimmed_schema = base_schema.trim();
    let prefix_raw = if trimmed_schema.is_empty() {
        "ducklake"
    } else {
        trimmed_schema
    };
    let mut prefix_end = prefix_raw.len().min(30);
    while prefix_end > 0 && !prefix_raw.is_char_boundary(prefix_end) {
        prefix_end -= 1;
    }
    let prefix = prefix_raw[..prefix_end].trim_end_matches('_');
    let metadata_schema = if prefix.is_empty() {
        format!("ws_{ws_hex}")
    } else {
        format!("{prefix}_{ws_hex}")
    };

    let base_dir = base_path.trim().trim_end_matches('/');
    let data_path = if base_dir.is_empty() {
        format!("/workspaces/{workspace_id}/")
    } else {
        format!("{base_dir}/workspaces/{workspace_id}/")
    };
    (metadata_schema, data_path)
}

fn resolve_thelake_scope_hints(
    storage_hints: Option<(String, String)>,
    default_schema: &str,
    default_data_path: &str,
    mode: WorkspaceScopeMode,
    workspace_id: Uuid,
) -> (String, String) {
    let (base_schema, base_path) = match storage_hints {
        Some((s, d)) => (s, d),
        None => (default_schema.to_string(), default_data_path.to_string()),
    };
    if mode == WorkspaceScopeMode::Isolated {
        isolated_workspace_scope_hints(&base_schema, &base_path, workspace_id)
    } else {
        (base_schema, base_path)
    }
}

async fn provision_thelake_scope_in_process(
    state: &GatewayAppState,
    workspace_id: Uuid,
) -> Result<(), Box<Response>> {
    let storage_hints = state
        .gateway
        .config
        .warehouse_storage_hints()
        .map_err(|err| Box::new(gateway_error(StatusCode::BAD_GATEWAY, err.to_string())))?;
    let dl = &state.thelake.workspaces.config().ducklake;
    let (metadata_schema, data_path) = resolve_thelake_scope_hints(
        storage_hints,
        dl.metadata_schema.as_str(),
        &dl.data_path,
        dl.workspace_scope_mode,
        workspace_id,
    );
    let scope_id = workspace_id.to_string();
    state
        .thelake
        .workspaces
        .provision_scope(ScopeProvisioningRequest {
            scope_id: scope_id.clone(),
            metadata_schema,
            data_path,
        })
        .await
        .map_err(|e| Box::new(gateway_error(StatusCode::BAD_GATEWAY, e.to_string())))?;
    state.thelake.workspaces.invalidate(&scope_id);
    let thelake = state.thelake.clone();
    let warm_auth = softprobe_runtime::authn::WorkspaceAuth {
        workspace_id: scope_id,
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: None,
        agent_name: None,
    };
    tokio::spawn(async move {
        if let Err(err) =
            crate::otlp_bridge::ensure_workspace_mocker_promotion(&thelake, &warm_auth).await
        {
            tracing::debug!(error = %err, "background workspace promotion warmup skipped");
        }
    });
    Ok(())
}

async fn delete_thelake_scope_in_process(
    state: &GatewayAppState,
    workspace_id: Uuid,
) -> Result<(), Box<Response>> {
    let scope_id = workspace_id.to_string();
    let mode = state
        .thelake
        .workspaces
        .config()
        .ducklake
        .workspace_scope_mode;
    if mode == WorkspaceScopeMode::Shared {
        let outcome = state
            .thelake
            .workspaces
            .request_shared_workspace_deletion(&scope_id)
            .await
            .map_err(|e| {
                Box::new(gateway_error(
                    StatusCode::BAD_GATEWAY,
                    format!("TheLake rejected workspace deletion ({e})"),
                ))
            })?;
        let status = outcome.as_str();
        if status != "deleting" && status != "deleted" {
            return Err(Box::new(gateway_error(
                StatusCode::BAD_GATEWAY,
                "TheLake returned an invalid workspace deletion status",
            )));
        }
    } else {
        state.thelake.workspaces.invalidate(&scope_id);
    }
    Ok(())
}

async fn require_workspace_access(
    state: &GatewayAppState,
    identity: &GatewayIdentity,
    workspace_id: Uuid,
    write: bool,
) -> Result<String, Box<Response>> {
    if state.is_local_mode() && !state.is_fixture_mode() {
        if workspace_id != state.gateway.config.local_workspace_id.as_uuid() {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "No workspace membership",
            )));
        }
        state.ensure_local_workspace_row(workspace_id).await?;
        return Ok("owner".to_string());
    }

    if let Some(repo) = state.repo() {
        let Some(user_id) = identity.user_uuid() else {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "No workspace membership",
            )));
        };
        let member = repo
            .get_workspace_member(workspace_id, user_id)
            .await
            .map_err(|e| {
                Box::new(gateway_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    e.to_string(),
                ))
            })?;
        let Some(m) = member.filter(|m| m.status == "active") else {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "No workspace membership",
            )));
        };
        if m.role == "viewer"
            && (write
                || repo
                    .capture_role(workspace_id, user_id)
                    .await
                    .ok()
                    .flatten()
                    .as_deref()
                    != Some("viewer"))
        {
            return Err(Box::new(gateway_error(
                StatusCode::FORBIDDEN,
                "Viewers cannot manage Workspace Ingestion Keys",
            )));
        }
        return Ok(m.role);
    }

    let store = state.fixtures.read().await;
    let memberships = store
        .memberships
        .get(&identity.sub)
        .cloned()
        .unwrap_or_default();
    if !memberships.contains(&workspace_id) {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "No workspace membership",
        )));
    }
    let role = store
        .workspaces
        .iter()
        .find(|w| w.id == workspace_id)
        .map(|w| w.role.clone())
        .unwrap_or_else(|| "owner".to_string());
    if write && role == "viewer" {
        return Err(Box::new(gateway_error(
            StatusCode::FORBIDDEN,
            "Viewers cannot manage Workspace Ingestion Keys",
        )));
    }
    Ok(role)
}

pub async fn enable_review_access_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(workspace): Path<Uuid>,
) -> Response {
    if let (Some(repo), Some(uid)) = (state.repo(), identity.user_uuid()) {
        if !identity.workspace_pinned
            && matches!(repo.enable_review_access(workspace, uid).await, Ok(true))
        {
            return gateway_json(StatusCode::OK, json!({"workspace":workspace}));
        }
    }
    gateway_error(StatusCode::FORBIDDEN, "Workspace owner required")
}

pub async fn list_workspaces_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    if state.is_local_mode() && !state.is_fixture_mode() {
        let id = state.gateway.config.local_workspace_id.as_uuid();
        return gateway_json(
            StatusCode::OK,
            json!({
                "workspaces": [{
                    "id": id,
                    "name": "Local Workspace",
                    "status": "active",
                    "role": "owner",
                }],
                "selected_workspace_id": id,
            }),
        );
    }

    let pinned_ws = if identity.workspace_pinned {
        identity.workspace_id
    } else {
        None
    };

    if let Some(repo) = state.repo() {
        let Some(user_id) = identity.user_uuid() else {
            return gateway_json(
                StatusCode::OK,
                json!({ "workspaces": [], "selected_workspace_id": Value::Null }),
            );
        };
        let memberships = match repo.list_user_memberships(user_id).await {
            Ok(m) => m,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let mut role_map = HashMap::new();
        let mut ids = Vec::new();
        for (ws_id, role) in memberships {
            if let Some(pin) = pinned_ws {
                if ws_id != pin {
                    continue;
                }
            }
            role_map.insert(ws_id, role);
            ids.push(ws_id);
        }
        if ids.is_empty() {
            return gateway_json(
                StatusCode::OK,
                json!({ "user_id": user_id, "workspaces": [], "selected_workspace_id": Value::Null }),
            );
        }
        let rows = match repo.list_active_workspaces_by_ids(&ids).await {
            Ok(r) => r,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let workspaces: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let role = role_map.get(&r.id).cloned();
                json!({
                    "id": r.id,
                    "name": r.name,
                    "status": r.status,
                    "role": role,
                })
            })
            .collect();
        let selected = if let Some(pin) = pinned_ws {
            Some(pin)
        } else {
            load_selected_workspace_id(&state, &identity.sub).await
        };
        let selected_valid = selected.filter(|s| ids.contains(s));
        return gateway_json(
            StatusCode::OK,
            json!({
                "user_id": user_id,
                "workspaces": workspaces,
                "selected_workspace_id": selected_valid,
            }),
        );
    }

    let store = state.fixtures.read().await;
    let raw_ids = store
        .memberships
        .get(&identity.sub)
        .cloned()
        .unwrap_or_default();
    let ids: Vec<Uuid> = if let Some(pin) = pinned_ws {
        raw_ids.into_iter().filter(|id| *id == pin).collect()
    } else {
        raw_ids
    };
    let workspaces: Vec<Value> = store
        .workspaces
        .iter()
        .filter(|w| ids.contains(&w.id))
        .map(|w| {
            json!({
                "id": w.id,
                "name": w.name,
                "status": w.status,
                "role": w.role,
            })
        })
        .collect();
    let selected = pinned_ws.or_else(|| store.selections.get(&identity.sub).copied());
    let selected_valid = selected.filter(|s| ids.contains(s));
    gateway_json(
        StatusCode::OK,
        json!({
            "workspaces": workspaces,
            "selected_workspace_id": selected_valid,
        }),
    )
}

pub async fn create_workspace_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    body: Result<Json<CreateWorkspaceBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if state.is_local_mode() && !state.is_fixture_mode() {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace creation is disabled in local mode",
        );
    }
    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let name = payload.name.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() || name.len() > 120 {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "Workspace name is required (max 120)",
        );
    }

    let ws_id = Uuid::new_v4();
    if let Some(repo) = state.repo() {
        let Some(user_id) = identity.user_uuid() else {
            return gateway_error(StatusCode::UNAUTHORIZED, "Invalid user identity");
        };
        let created = match repo.create_workspace_with_owner(ws_id, name, user_id).await {
            Ok(w) => w,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };

        if let Err(err_resp) = provision_thelake_scope_in_process(&state, created.id).await {
            let _ = repo.delete_workspace_cascade(created.id).await;
            return *err_resp;
        }

        let (key_id, _plain, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
            Ok(m) => m,
            Err(err_resp) => return err_resp,
        };
        if let Err(e) = repo
            .insert_workspace_ingestion_key(
                created.id,
                key_id,
                "Default",
                true,
                &key_hash,
                &prefix,
                Some(&ciphertext),
                Some(&identity.sub),
            )
            .await
        {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        if let Err(e) = repo
            .upsert_selected_workspace(user_id, Some(created.id))
            .await
        {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        return gateway_json(StatusCode::CREATED, json!({ "workspace": created }));
    }

    let (_, plain, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
        Ok(m) => m,
        Err(err_resp) => return err_resp,
    };
    let key_id = Uuid::new_v4();
    let row = WorkspaceIngestionKeyRow {
        key_id,
        workspace_id: ws_id,
        name: "Default".to_string(),
        is_default: true,
        prefix,
        created_at: Utc::now(),
        revoked_at: None,
    };
    let mut store = state.fixtures.write().await;
    store.workspaces.push(FixtureWorkspace {
        id: ws_id,
        name: name.to_string(),
        status: "active".to_string(),
        role: "owner".to_string(),
    });
    store
        .memberships
        .entry(identity.sub.clone())
        .or_default()
        .push(ws_id);
    store.selections.insert(identity.sub.clone(), ws_id);
    store.workspace_keys.insert(
        ws_id,
        vec![FixtureWorkspaceKey {
            row,
            key_hash,
            key_ciphertext: Some(ciphertext),
            plaintext: Some(plain),
            created_by: identity.sub.clone(),
        }],
    );
    gateway_json(
        StatusCode::CREATED,
        json!({
            "workspace": {
                "id": ws_id,
                "name": name,
                "status": "active",
                "role": "owner",
            }
        }),
    )
}

pub async fn select_workspace_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if state.is_local_mode() && !state.is_fixture_mode() {
        if workspace_id != state.gateway.config.local_workspace_id.as_uuid() {
            return gateway_error(StatusCode::FORBIDDEN, "No workspace membership");
        }
        return gateway_json(
            StatusCode::OK,
            json!({ "selected_workspace_id": workspace_id }),
        );
    }

    if let Some(repo) = state.repo() {
        let Some(user_id) = identity.user_uuid() else {
            return gateway_error(StatusCode::FORBIDDEN, "No workspace membership");
        };
        let member = match repo.get_workspace_member(workspace_id, user_id).await {
            Ok(m) => m,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        if member.as_ref().is_none_or(|m| m.status != "active") {
            return gateway_error(StatusCode::FORBIDDEN, "No workspace membership");
        }
        if let Err(e) = repo
            .upsert_selected_workspace(user_id, Some(workspace_id))
            .await
        {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        return gateway_json(
            StatusCode::OK,
            json!({ "selected_workspace_id": workspace_id }),
        );
    }

    let memberships = load_user_membership_ids(&state, &identity.sub).await;
    if !memberships.contains(&workspace_id) {
        return gateway_error(StatusCode::FORBIDDEN, "No workspace membership");
    }
    state
        .fixtures
        .write()
        .await
        .selections
        .insert(identity.sub, workspace_id);
    gateway_json(
        StatusCode::OK,
        json!({ "selected_workspace_id": workspace_id }),
    )
}

pub async fn delete_workspace_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    let Some(user_id) = identity.user_uuid() else {
        return gateway_error(StatusCode::UNAUTHORIZED, "Sign in to delete this workspace");
    };
    if identity.workspace_pinned && identity.workspace_id != Some(workspace_id) {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Workspace-scoped token cannot delete a workspace",
        );
    }

    if let Some(repo) = state.repo() {
        let member = match repo.get_workspace_member(workspace_id, user_id).await {
            Ok(m) => m,
            Err(_) => {
                return gateway_error(
                    StatusCode::BAD_GATEWAY,
                    "Unable to verify workspace ownership",
                )
            }
        };
        let is_owner = member
            .as_ref()
            .is_some_and(|m| m.status == "active" && m.role == "owner");
        if !is_owner {
            return gateway_error(
                StatusCode::FORBIDDEN,
                "Only an active workspace owner can delete this workspace",
            );
        }
        if let Err(err_resp) = delete_thelake_scope_in_process(&state, workspace_id).await {
            return *err_resp;
        }
        match repo.delete_workspace_cascade(workspace_id).await {
            Ok(true) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({
                        "deleted": true,
                        "workspace_id": workspace_id,
                        "telemetry_purge": "in_progress",
                    }),
                )
            }
            Ok(false) | Err(_) => {
                return gateway_error(
                    StatusCode::BAD_GATEWAY,
                    "TheLake purge was requested but the workspace records could not be removed",
                )
            }
        }
    }

    let mut store = state.fixtures.write().await;
    store.workspaces.retain(|w| w.id != workspace_id);
    for ids in store.memberships.values_mut() {
        ids.retain(|id| *id != workspace_id);
    }
    store.selections.retain(|_, v| *v != workspace_id);
    store.workspace_keys.remove(&workspace_id);
    store.agents.retain(|a| a.row.workspace_id != workspace_id);
    store
        .capture_settings
        .retain(|(ws, _), _| *ws != workspace_id);
    store.findings.retain(|(ws, _), _| *ws != workspace_id);
    store.policies.retain(|(ws, _), _| *ws != workspace_id);

    gateway_json(
        StatusCode::OK,
        json!({
            "deleted": true,
            "workspace_id": workspace_id,
            "telemetry_purge": "in_progress",
        }),
    )
}

pub async fn delete_account_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let Some(user_id) = identity.user_uuid() else {
        return gateway_error(StatusCode::UNAUTHORIZED, "Sign in to delete your account");
    };
    let env_name = state.gateway.config.environment.as_str();
    if env_name != "staging" && env_name != "production" {
        return gateway_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Account deletion is unavailable in this environment",
        );
    }

    let is_local_supabase = state
        .gateway
        .config
        .supabase_url
        .as_deref()
        .and_then(|u| Url::parse(u).ok())
        .and_then(|u| u.host_str().map(str::to_string))
        .is_some_and(|h| {
            matches!(
                h.to_ascii_lowercase().as_str(),
                "localhost" | "127.0.0.1" | "::1"
            )
        });

    if let Some(repo) = state.repo() {
        let schemas: Vec<&str> = if is_local_supabase {
            vec![state.gateway.config.workspace_db_schema.as_str()]
        } else {
            vec!["workspace_staging", "workspace_production"]
        };
        match repo
            .check_user_created_workspaces_in_schemas(user_id, &schemas)
            .await
        {
            Ok(true) => {
                return gateway_error(
                    StatusCode::CONFLICT,
                    "Delete or transfer the workspaces created by this account before deleting it",
                );
            }
            Ok(false) => {}
            Err(_) => {
                return gateway_error(
                    StatusCode::BAD_GATEWAY,
                    "Unable to check workspace ownership in both environments",
                );
            }
        }
    }

    if let Err(msg) = delete_supabase_admin_user(
        &state.gateway.http_client,
        &state.gateway.config,
        &user_id.to_string(),
    )
    .await
    {
        return gateway_error(StatusCode::CONFLICT, msg);
    }
    gateway_json(StatusCode::OK, json!({ "deleted": true }))
}

pub async fn list_workspace_ingestion_keys_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_access(&state, &identity, workspace_id, false).await {
        return *err;
    }

    if let Some(repo) = state.repo() {
        let mut keys = match repo.list_workspace_ingestion_keys(workspace_id).await {
            Ok(k) => k,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        if keys.is_empty() {
            let (key_id, _plain, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
                Ok(m) => m,
                Err(err_resp) => return err_resp,
            };
            let inserted = match repo
                .insert_workspace_ingestion_key(
                    workspace_id,
                    key_id,
                    "Default",
                    true,
                    &key_hash,
                    &prefix,
                    Some(&ciphertext),
                    Some(&identity.sub),
                )
                .await
            {
                Ok(r) => r,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            keys.push(inserted);
        } else if !keys.iter().any(|k| k.is_default) {
            let first_id = keys[0].key_id;
            if let Err(e) = repo
                .promote_workspace_ingestion_key_default(workspace_id, first_id)
                .await
            {
                return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            keys[0].is_default = true;
        }
        let default_key_id = keys
            .iter()
            .find(|k| k.is_default)
            .or_else(|| keys.first())
            .map(|k| k.key_id);
        return gateway_json(
            StatusCode::OK,
            json!({ "keys": keys, "defaultKeyId": default_key_id }),
        );
    }

    let mut store = state.fixtures.write().await;
    let empty_or_missing = store
        .workspace_keys
        .get(&workspace_id)
        .is_none_or(|v| v.iter().all(|k| k.row.revoked_at.is_some()));
    if empty_or_missing {
        drop(store);
        let (key_id, plain, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
            Ok(m) => m,
            Err(err_resp) => return err_resp,
        };
        let row = WorkspaceIngestionKeyRow {
            key_id,
            workspace_id,
            name: "Default".to_string(),
            is_default: true,
            prefix,
            created_at: Utc::now(),
            revoked_at: None,
        };
        store = state.fixtures.write().await;
        store
            .workspace_keys
            .entry(workspace_id)
            .or_default()
            .push(FixtureWorkspaceKey {
                row,
                key_hash,
                key_ciphertext: Some(ciphertext),
                plaintext: Some(plain),
                created_by: identity.sub.clone(),
            });
    }
    let active: Vec<WorkspaceIngestionKeyRow> = store
        .workspace_keys
        .get(&workspace_id)
        .into_iter()
        .flatten()
        .filter(|k| k.row.revoked_at.is_none())
        .map(|k| k.row.clone())
        .collect();
    let default_key_id = active
        .iter()
        .find(|k| k.is_default)
        .or_else(|| active.first())
        .map(|k| k.key_id);
    gateway_json(
        StatusCode::OK,
        json!({ "keys": active, "defaultKeyId": default_key_id }),
    )
}

pub async fn create_workspace_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(raw_ws_id): Path<String>,
    body: Result<Json<CreateIngestionKeyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_access(&state, &identity, workspace_id, true).await {
        return *err;
    }
    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let name = payload.name.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() || name.len() > 120 {
        return gateway_error(StatusCode::BAD_REQUEST, "Key name is required (max 120)");
    }

    let (key_id, plaintext, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
        Ok(m) => m,
        Err(err_resp) => return err_resp,
    };

    if let Some(repo) = state.repo() {
        let existing = match repo.list_workspace_ingestion_keys(workspace_id).await {
            Ok(k) => k,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let is_default = !existing.iter().any(|k| k.is_default);
        let created = match repo
            .insert_workspace_ingestion_key(
                workspace_id,
                key_id,
                name,
                is_default,
                &key_hash,
                &prefix,
                Some(&ciphertext),
                Some(&identity.sub),
            )
            .await
        {
            Ok(r) => r,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        return gateway_json(
            StatusCode::CREATED,
            json!({ "key": created, "ingestionKey": plaintext }),
        );
    }

    let mut store = state.fixtures.write().await;
    let entry = store.workspace_keys.entry(workspace_id).or_default();
    let is_default = !entry
        .iter()
        .any(|k| k.row.revoked_at.is_none() && k.row.is_default);
    let row = WorkspaceIngestionKeyRow {
        key_id,
        workspace_id,
        name: name.to_string(),
        is_default,
        prefix,
        created_at: Utc::now(),
        revoked_at: None,
    };
    entry.push(FixtureWorkspaceKey {
        row: row.clone(),
        key_hash,
        key_ciphertext: Some(ciphertext),
        plaintext: Some(plaintext.clone()),
        created_by: identity.sub,
    });
    gateway_json(
        StatusCode::CREATED,
        json!({ "key": row, "ingestionKey": plaintext }),
    )
}

pub async fn reveal_workspace_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_key_id)): Path<(String, String)>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_access(&state, &identity, workspace_id, false).await {
        return *err;
    }
    let Ok(key_id) = Uuid::parse_str(raw_key_id.trim()) else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };
    let secret = match state.gateway.config.ingestion_key_encryption_secret() {
        Ok(s) => s,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    if let Some(repo) = state.repo() {
        let row = match repo
            .get_workspace_ingestion_key_secret(workspace_id, key_id)
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let Some(ct) = row.key_ciphertext.as_deref() else {
            return gateway_error(
                StatusCode::CONFLICT,
                "Ingestion Key secret unavailable; rotate the key to mint a new one.",
            );
        };
        let plaintext = match decrypt_v1_aes_gcm(ct, secret) {
            Ok(p) => p,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        return gateway_json(
            StatusCode::OK,
            json!({
                "keyId": row.key.key_id,
                "workspaceId": workspace_id,
                "name": row.key.name,
                "isDefault": row.key.is_default,
                "ingestionKey": plaintext,
                "ingestionKeyPrefix": row.key.prefix,
            }),
        );
    }

    let store = state.fixtures.read().await;
    let found = store.workspace_keys.get(&workspace_id).and_then(|v| {
        v.iter()
            .find(|k| k.row.key_id == key_id && k.row.revoked_at.is_none())
    });
    let Some(entry) = found else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };
    let plaintext = if let Some(p) = entry.plaintext.as_ref() {
        p.clone()
    } else if let Some(ct) = entry.key_ciphertext.as_deref() {
        match decrypt_v1_aes_gcm(ct, secret) {
            Ok(p) => p,
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    } else {
        return gateway_error(
            StatusCode::CONFLICT,
            "Ingestion Key secret unavailable; rotate the key to mint a new one.",
        );
    };
    gateway_json(
        StatusCode::OK,
        json!({
            "keyId": entry.row.key_id,
            "workspaceId": workspace_id,
            "name": entry.row.name,
            "isDefault": entry.row.is_default,
            "ingestionKey": plaintext,
            "ingestionKeyPrefix": entry.row.prefix,
        }),
    )
}

pub async fn rotate_workspace_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_key_id)): Path<(String, String)>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_access(&state, &identity, workspace_id, true).await {
        return *err;
    }
    let Ok(old_key_id) = Uuid::parse_str(raw_key_id.trim()) else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };
    let (new_key_id, plaintext, prefix, key_hash, ciphertext) = match mint_key_material(&state) {
        Ok(m) => m,
        Err(err_resp) => return err_resp,
    };

    if let Some(repo) = state.repo() {
        match repo
            .rotate_workspace_ingestion_key(
                workspace_id,
                old_key_id,
                new_key_id,
                &key_hash,
                &prefix,
                Some(&ciphertext),
                Some(&identity.sub),
            )
            .await
        {
            Ok(Some(row)) => {
                return gateway_json(
                    StatusCode::OK,
                    json!({ "key": row, "ingestionKey": plaintext }),
                )
            }
            Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found"),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    let keys = store.workspace_keys.entry(workspace_id).or_default();
    let Some(idx) = keys
        .iter()
        .position(|k| k.row.key_id == old_key_id && k.row.revoked_at.is_none())
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };
    let was_default = keys[idx].row.is_default;
    let key_name = keys[idx].row.name.clone();
    keys[idx].row.is_default = false;
    keys[idx].row.revoked_at = Some(Utc::now());
    let new_row = WorkspaceIngestionKeyRow {
        key_id: new_key_id,
        workspace_id,
        name: key_name,
        is_default: was_default,
        prefix,
        created_at: Utc::now(),
        revoked_at: None,
    };
    keys.push(FixtureWorkspaceKey {
        row: new_row.clone(),
        key_hash,
        key_ciphertext: Some(ciphertext),
        plaintext: Some(plaintext.clone()),
        created_by: identity.sub,
    });
    gateway_json(
        StatusCode::OK,
        json!({ "key": new_row, "ingestionKey": plaintext }),
    )
}

pub async fn revoke_workspace_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((raw_ws_id, raw_key_id)): Path<(String, String)>,
) -> Response {
    let Ok(workspace_id) = Uuid::parse_str(raw_ws_id.trim()) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid workspace id");
    };
    if let Err(err) = require_workspace_access(&state, &identity, workspace_id, true).await {
        return *err;
    }
    let Ok(key_id) = Uuid::parse_str(raw_key_id.trim()) else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };

    if let Some(repo) = state.repo() {
        match repo
            .revoke_workspace_ingestion_key_with_promotion(workspace_id, key_id)
            .await
        {
            Ok(Ok(true)) => {
                return gateway_json(StatusCode::OK, json!({ "revoked": true, "keyId": key_id }))
            }
            Ok(Ok(false)) => {
                return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found")
            }
            Ok(Err(msg)) => return gateway_error(StatusCode::CONFLICT, msg),
            Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }

    let mut store = state.fixtures.write().await;
    let keys = store.workspace_keys.entry(workspace_id).or_default();
    let active_count = keys.iter().filter(|k| k.row.revoked_at.is_none()).count();
    let Some(idx) = keys
        .iter()
        .position(|k| k.row.key_id == key_id && k.row.revoked_at.is_none())
    else {
        return gateway_error(StatusCode::NOT_FOUND, "Ingestion Key not found");
    };
    if active_count <= 1 {
        return gateway_error(
            StatusCode::CONFLICT,
            "Cannot revoke the only active Ingestion Key; rotate it instead.",
        );
    }
    let was_default = keys[idx].row.is_default;
    keys[idx].row.revoked_at = Some(Utc::now());
    keys[idx].row.is_default = false;
    if was_default {
        if let Some(next_default) = keys.iter_mut().find(|k| k.row.revoked_at.is_none()) {
            next_default.row.is_default = true;
        }
    }
    gateway_json(StatusCode::OK, json!({ "revoked": true, "keyId": key_id }))
}

pub async fn internal_resolve_ingestion_key_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    body: Result<Json<ResolveIngestionKeyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Some(secret) = state.try_assertion_secret() else {
        return gateway_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Assertion secret is not configured",
        );
    };
    let token = headers
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| bearer_token(&headers));
    if token.is_empty() {
        return gateway_error(StatusCode::UNAUTHORIZED, "Missing service assertion");
    }

    let now = Utc::now().timestamp();
    let Ok(claims) = verify_jwt_hs256::<GatewayAssertionClaims>(&token, secret, now) else {
        return gateway_error(StatusCode::UNAUTHORIZED, "Invalid service assertion");
    };
    if claims.iss != INTERNAL_THELAKE_ISS || !claims.aud.contains(INTERNAL_EXPLORER_AUD) {
        return gateway_error(StatusCode::UNAUTHORIZED, "Invalid service assertion");
    }
    let has_cap = claims
        .capabilities
        .as_ref()
        .is_some_and(|c| c.iter().any(|x| x == "resolve_ingestion_key"));
    if !has_cap {
        return gateway_error(
            StatusCode::FORBIDDEN,
            "Missing resolve_ingestion_key capability",
        );
    }

    let Ok(Json(payload)) = body else {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body");
    };
    let ingestion_key = payload
        .ingestion_key
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    if !is_opaque_ingestion_key(ingestion_key) {
        return gateway_error(StatusCode::UNAUTHORIZED, "Invalid Ingestion Key");
    }

    let resolved = match resolve_ingestion_key_in_process(&state, ingestion_key).await {
        Ok(Some(r)) => r,
        Ok(None) => return gateway_error(StatusCode::UNAUTHORIZED, "Invalid Ingestion Key"),
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    let assertion = match mint_gateway_assertion(
        &resolved.created_by,
        Some(resolved.workspace_id),
        None,
        vec!["member".to_string()],
        Some(vec!["ingest".to_string()]),
        resolved.agent_id.as_deref(),
        resolved.agent_name.as_deref(),
        false,
        secret,
    ) {
        Ok(a) => a,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    let mut out = serde_json::Map::new();
    out.insert("assertion".to_string(), json!(assertion));
    out.insert("workspace_id".to_string(), json!(resolved.workspace_id));
    if let Some(id) = resolved.agent_id {
        out.insert("agent_id".to_string(), json!(id));
    }
    if let Some(name) = resolved.agent_name {
        out.insert("agent_name".to_string(), json!(name));
    }
    if let Some(key_id) = resolved.key_id {
        out.insert("key_id".to_string(), json!(key_id));
    }
    if let Some(key_name) = resolved.key_name {
        out.insert("key_name".to_string(), json!(key_name));
    }
    gateway_json(StatusCode::OK, Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_thelake_scope_hints_isolates_per_workspace_in_isolated_mode() {
        let ws_a = Uuid::parse_str("11111111-1111-4111-8111-111111111111").expect("uuid a");
        let ws_b = Uuid::parse_str("22222222-2222-4222-8222-222222222222").expect("uuid b");

        let (schema_a, path_a) = resolve_thelake_scope_hints(
            None,
            "ducklake_softprobe_local",
            "/work/ducklake-data/",
            WorkspaceScopeMode::Isolated,
            ws_a,
        );
        let (schema_b, path_b) = resolve_thelake_scope_hints(
            None,
            "ducklake_softprobe_local",
            "/work/ducklake-data/",
            WorkspaceScopeMode::Isolated,
            ws_b,
        );

        assert_ne!(schema_a, schema_b);
        assert_ne!(path_a, path_b);
        assert!(schema_a.len() <= 63);
        assert!(schema_b.len() <= 63);
        assert_eq!(
            schema_a,
            "ducklake_softprobe_local_11111111111141118111111111111111"
        );
        assert_eq!(
            path_a,
            "/work/ducklake-data/workspaces/11111111-1111-4111-8111-111111111111/"
        );

        let long_base = "very_long_metadata_schema_prefix_exceeding_postgres_limit";
        let (long_schema, gcs_path) = resolve_thelake_scope_hints(
            Some((long_base.to_string(), "gs://bucket/prefix/".to_string())),
            "ignored",
            "ignored",
            WorkspaceScopeMode::Isolated,
            ws_a,
        );
        assert!(long_schema.len() <= 63);
        assert!(long_schema.ends_with("11111111111141118111111111111111"));
        assert_eq!(
            gcs_path,
            "gs://bucket/prefix/workspaces/11111111-1111-4111-8111-111111111111/"
        );
    }

    #[test]
    fn resolve_thelake_scope_hints_shares_scope_in_shared_mode() {
        let ws_a = Uuid::parse_str("11111111-1111-4111-8111-111111111111").expect("uuid a");
        let ws_b = Uuid::parse_str("22222222-2222-4222-8222-222222222222").expect("uuid b");

        let scope_a = resolve_thelake_scope_hints(
            None,
            "ducklake_softprobe_local",
            "/work/ducklake-data/",
            WorkspaceScopeMode::Shared,
            ws_a,
        );
        let scope_b = resolve_thelake_scope_hints(
            None,
            "ducklake_softprobe_local",
            "/work/ducklake-data/",
            WorkspaceScopeMode::Shared,
            ws_b,
        );
        assert_eq!(scope_a, scope_b);
        assert_eq!(
            scope_a,
            (
                "ducklake_softprobe_local".to_string(),
                "/work/ducklake-data/".to_string()
            )
        );
    }
}
