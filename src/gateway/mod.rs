pub mod agents;
pub mod config;
pub mod email;
pub mod eval;
pub mod invites;
pub mod lisa;
pub mod middleware;
pub mod ops;
pub mod repo;
pub mod slack;
pub mod workspaces;

pub use config::{
    CachedSupabaseUser, GatewayConfig, GatewayState, InviteEmailProvider, ListenerRolesConfig,
    DEFAULT_LOCAL_WORKSPACE_UUID, DEMO_DEFAULT_WORKSPACE_UUID, FIXTURE_BEARER_TOKEN,
    FIXTURE_USER_UUID, FIXTURE_WORKSPACE_UUID,
};
pub use middleware::{
    auth_config_handler, gateway_auth_middleware, resolve_spk_to_workspace_auth, GatewayAppState,
    GatewayIdentity,
};
pub use repo::GatewayRepository;

use axum::middleware::from_fn_with_state;
use axum::routing::{any, delete, get, post, put};
use axum::Router;

/// Authenticated Explorer Admin API routes (including public `GET /api/auth/config`).
pub fn admin_api_routes(state: GatewayAppState) -> Router {
    admin_api_routes_without_auth_config(state.clone()).merge(
        Router::new()
            .route("/api/auth/config", get(middleware::auth_config_handler))
            .with_state(state),
    )
}

/// Authenticated Explorer Admin API routes without `/api/auth/config` (used when merged
/// onto a role-filtered listener where `/api/auth/config` is mounted once).
pub fn admin_api_routes_without_auth_config(state: GatewayAppState) -> Router {
    Router::new()
        .route(
            "/api/internal/ingestion-key/resolve",
            post(workspaces::internal_resolve_ingestion_key_handler),
        )
        .route(
            "/api/internal/eval-findings",
            post(ops::post_internal_eval_findings_handler),
        )
        .route(
            "/api/workspaces",
            get(workspaces::list_workspaces_handler).post(workspaces::create_workspace_handler),
        )
        .route(
            "/api/workspaces/{ws_id}",
            delete(workspaces::delete_workspace_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/review-access",
            post(workspaces::enable_review_access_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/select",
            post(workspaces::select_workspace_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/members",
            get(invites::list_workspace_members_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/members/{uid}",
            delete(invites::remove_workspace_member_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/ingestion-keys",
            get(workspaces::list_workspace_ingestion_keys_handler)
                .post(workspaces::create_workspace_ingestion_key_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/ingestion-keys/{kid}",
            delete(workspaces::revoke_workspace_ingestion_key_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/ingestion-keys/{kid}/reveal",
            post(workspaces::reveal_workspace_ingestion_key_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/ingestion-keys/{kid}/rotate",
            post(workspaces::rotate_workspace_ingestion_key_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/invites",
            get(invites::list_workspace_invites_handler)
                .post(invites::create_workspace_invite_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/invites/{id}",
            delete(invites::revoke_workspace_invite_handler),
        )
        .route(
            "/api/workspaces/{ws_id}/invites/{id}/resend",
            post(invites::resend_workspace_invite_handler),
        )
        .route(
            "/api/invites/accept",
            post(invites::accept_workspace_invite_handler),
        )
        .route("/api/account", delete(workspaces::delete_account_handler))
        .route(
            "/api/agents",
            get(agents::list_agents_handler).post(agents::upsert_agent_handler),
        )
        .route(
            "/api/agents/{id}",
            get(agents::get_agent_handler)
                .put(agents::update_agent_handler)
                .patch(agents::update_agent_handler)
                .delete(agents::delete_agent_handler),
        )
        .route(
            "/api/agents/{id}/ingestion-key",
            post(agents::agent_ingestion_key_handler),
        )
        .route(
            "/api/agents/{id}/disconnect",
            post(agents::disconnect_agent_handler),
        )
        .route(
            "/api/agents/{id}/capture-settings",
            get(agents::get_capture_settings_handler)
                .put(agents::put_capture_settings_handler)
                .patch(agents::patch_capture_settings_handler)
                .delete(agents::delete_capture_settings_handler),
        )
        .route(
            "/api/integrations/slack",
            get(slack::get_slack_status_handler)
                .patch(slack::patch_slack_channel_handler)
                .delete(slack::delete_slack_handler),
        )
        .route(
            "/api/integrations/slack/channels",
            get(slack::list_slack_channels_handler),
        )
        .route(
            "/api/integrations/slack/oauth/start",
            get(slack::slack_oauth_start_handler),
        )
        .route(
            "/api/integrations/slack/oauth/callback",
            get(slack::slack_oauth_callback_handler),
        )
        .route(
            "/api/lisa/instances",
            any(lisa::handle_lisa_instances_route),
        )
        .route(
            "/api/lisa/instances/{*rest}",
            any(lisa::handle_lisa_instances_route),
        )
        .route(
            "/api/ops/findings",
            get(ops::list_findings_handler).post(ops::create_finding_handler),
        )
        .route("/api/ops/findings/{id}", get(ops::get_finding_handler))
        .route(
            "/api/ops/findings/{id}/trace",
            get(ops::finding_trace_handler),
        )
        .route(
            "/api/ops/findings/{id}/alert-preview",
            post(ops::alert_preview_handler),
        )
        .route(
            "/api/ops/findings/{id}/send-alert",
            post(ops::send_alert_handler),
        )
        .route(
            "/api/ops/findings/{id}/dismiss",
            post(ops::dismiss_finding_handler),
        )
        .route(
            "/api/ops/findings/{id}/review",
            post(ops::review_finding_handler),
        )
        .route(
            "/api/ops/policies",
            get(ops::list_policies_handler).post(ops::create_policy_handler),
        )
        .route(
            "/api/ops/policies/extract-drafts",
            post(ops::extract_drafts_handler),
        )
        .route(
            "/api/ops/policies/evaluate-session",
            post(ops::evaluate_session_handler),
        )
        .route(
            "/api/ops/policies/{id}",
            get(ops::get_policy_handler)
                .put(ops::update_policy_handler)
                .delete(ops::delete_policy_handler),
        )
        .route(
            "/api/ops/policies/{id}/sources",
            post(ops::add_policy_sources_handler),
        )
        .route(
            "/api/ops/policies/{id}/sources/{sid}/file",
            get(ops::get_policy_source_file_handler),
        )
        .route(
            "/api/ops/policies/{id}/rules",
            post(ops::create_policy_rule_handler),
        )
        .route(
            "/api/ops/policies/{id}/rules/{rid}",
            put(ops::update_policy_rule_handler).delete(ops::delete_policy_rule_handler),
        )
        .route(
            "/api/ops/policies/{id}/recommendations/{recId}/review",
            post(ops::review_recommendation_handler),
        )
        .route(
            "/api/ops/policy-source-uploads",
            post(ops::upload_policy_source_handler),
        )
        .with_state(state.clone())
        .layer(from_fn_with_state(
            state,
            middleware::gateway_auth_middleware,
        ))
}
