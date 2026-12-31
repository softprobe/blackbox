//! Gateway PostgreSQL queries loaded from `src/sql/gateway/*.sql`.

pub const BOOTSTRAP_TABLES: &str = include_str!("gateway/bootstrap_tables.sql");
pub const ENABLE_REVIEW_ACCESS: &str = include_str!("gateway/enable_review_access.sql");
pub const CAPTURE_ROLE: &str = include_str!("gateway/capture_role.sql");
pub const HAS_SCHEMA: &str = include_str!("gateway/has_schema.sql");

pub const LIST_USER_MEMBERSHIPS: &str = include_str!("gateway/list_user_memberships.sql");
pub const GET_SELECTED_WORKSPACE: &str = include_str!("gateway/get_selected_workspace.sql");
pub const UPSERT_SELECTED_WORKSPACE: &str = include_str!("gateway/upsert_selected_workspace.sql");
pub const LIST_ACTIVE_WORKSPACES_BY_IDS: &str =
    include_str!("gateway/list_active_workspaces_by_ids.sql");
pub const GET_WORKSPACE_SUMMARY: &str = include_str!("gateway/get_workspace_summary.sql");
pub const CHECK_USER_CREATED_WORKSPACES: &str =
    include_str!("gateway/check_user_created_workspaces.sql");
pub const INSERT_WORKSPACE: &str = include_str!("gateway/insert_workspace.sql");
pub const ENSURE_LOCAL_WORKSPACE: &str = include_str!("gateway/ensure_local_workspace.sql");
pub const INSERT_WORKSPACE_OWNER_MEMBER: &str =
    include_str!("gateway/insert_workspace_owner_member.sql");
pub const DELETE_WORKSPACE_ALERTS: &str = include_str!("gateway/delete_workspace_alerts.sql");
pub const DELETE_WORKSPACE: &str = include_str!("gateway/delete_workspace.sql");
pub const GET_WORKSPACE_MEMBER: &str = include_str!("gateway/get_workspace_member.sql");
pub const LIST_ACTIVE_WORKSPACE_MEMBERS: &str =
    include_str!("gateway/list_active_workspace_members.sql");
pub const REMOVE_WORKSPACE_MEMBER: &str = include_str!("gateway/remove_workspace_member.sql");

pub const RESOLVE_WORKSPACE_INGESTION_KEY_BY_HASH: &str =
    include_str!("gateway/resolve_workspace_ingestion_key_by_hash.sql");
pub const RESOLVE_AGENT_INGESTION_KEY_BY_HASH: &str =
    include_str!("gateway/resolve_agent_ingestion_key_by_hash.sql");
pub const LIST_WORKSPACE_INGESTION_KEYS: &str =
    include_str!("gateway/list_workspace_ingestion_keys.sql");
pub const INSERT_WORKSPACE_INGESTION_KEY: &str =
    include_str!("gateway/insert_workspace_ingestion_key.sql");
pub const GET_WORKSPACE_INGESTION_KEY_SECRET: &str =
    include_str!("gateway/get_workspace_ingestion_key_secret.sql");
pub const PROMOTE_WORKSPACE_INGESTION_KEY_DEFAULT: &str =
    include_str!("gateway/promote_workspace_ingestion_key_default.sql");
pub const REVOKE_WORKSPACE_INGESTION_KEY: &str =
    include_str!("gateway/revoke_workspace_ingestion_key.sql");

pub const LIST_PENDING_WORKSPACE_INVITES: &str =
    include_str!("gateway/list_pending_workspace_invites.sql");
pub const GET_PENDING_WORKSPACE_INVITE: &str =
    include_str!("gateway/get_pending_workspace_invite.sql");
pub const REVOKE_WORKSPACE_INVITE: &str = include_str!("gateway/revoke_workspace_invite.sql");
pub const UPDATE_WORKSPACE_INVITE_SEND_STATUS: &str =
    include_str!("gateway/update_workspace_invite_send_status.sql");
pub const LOCK_WORKSPACE_INVITE_EMAIL: &str =
    include_str!("gateway/lock_workspace_invite_email.sql");
pub const FIND_PENDING_INVITE_BY_EMAIL_FOR_UPDATE: &str =
    include_str!("gateway/find_pending_invite_by_email_for_update.sql");
pub const INSERT_WORKSPACE_INVITE: &str = include_str!("gateway/insert_workspace_invite.sql");
pub const UPDATE_PENDING_WORKSPACE_INVITE_TOKEN: &str =
    include_str!("gateway/update_pending_workspace_invite_token.sql");
pub const FIND_INVITE_BY_TOKEN_HASH_FOR_UPDATE: &str =
    include_str!("gateway/find_invite_by_token_hash_for_update.sql");
pub const EXPIRE_WORKSPACE_INVITE: &str = include_str!("gateway/expire_workspace_invite.sql");
pub const UPSERT_ACCEPTED_WORKSPACE_MEMBER: &str =
    include_str!("gateway/upsert_accepted_workspace_member.sql");
pub const ACCEPT_WORKSPACE_INVITE_MARK_ACCEPTED: &str =
    include_str!("gateway/accept_workspace_invite_mark_accepted.sql");
pub const HAS_SUPABASE_AUTH_USERS_TABLE: &str =
    include_str!("gateway/has_supabase_auth_users_table.sql");
pub const CHECK_INVITE_EMAIL_IS_ACTIVE_MEMBER: &str =
    include_str!("gateway/check_invite_email_is_active_member.sql");

pub const LIST_AGENTS: &str = include_str!("gateway/list_agents.sql");
pub const GET_AGENT: &str = include_str!("gateway/get_agent.sql");
pub const GET_AGENT_SECRET: &str = include_str!("gateway/get_agent_secret.sql");
pub const UPSERT_AGENT: &str = include_str!("gateway/upsert_agent.sql");
pub const UPDATE_AGENT: &str = include_str!("gateway/update_agent.sql");
pub const UPDATE_AGENT_INGESTION_KEY: &str = include_str!("gateway/update_agent_ingestion_key.sql");
pub const DELETE_AGENT: &str = include_str!("gateway/delete_agent.sql");

pub const GET_AGENT_CAPTURE_SETTINGS: &str = include_str!("gateway/get_agent_capture_settings.sql");
pub const UPSERT_AGENT_CAPTURE_SETTINGS: &str =
    include_str!("gateway/upsert_agent_capture_settings.sql");
pub const UPDATE_AGENT_CAPTURE_SETTINGS_STATUS: &str =
    include_str!("gateway/update_agent_capture_settings_status.sql");
pub const DELETE_AGENT_CAPTURE_SETTINGS: &str =
    include_str!("gateway/delete_agent_capture_settings.sql");

pub const GET_ACTIVE_SLACK_INSTALL: &str = include_str!("gateway/get_active_slack_install.sql");
pub const GET_SLACK_INSTALL_ANY_STATUS: &str =
    include_str!("gateway/get_slack_install_any_status.sql");
pub const UPSERT_SLACK_INSTALL: &str = include_str!("gateway/upsert_slack_install.sql");
pub const UPDATE_SLACK_DEFAULT_CHANNEL: &str =
    include_str!("gateway/update_slack_default_channel.sql");
pub const DISCONNECT_SLACK_INSTALL: &str = include_str!("gateway/disconnect_slack_install.sql");
pub const INSERT_SLACK_ALERT: &str = include_str!("gateway/insert_slack_alert.sql");
pub const UPDATE_SLACK_ALERT_RESULT: &str = include_str!("gateway/update_slack_alert_result.sql");

pub const LIST_EVAL_FINDINGS: &str = include_str!("gateway/list_eval_findings.sql");
pub const GET_EVAL_FINDING: &str = include_str!("gateway/get_eval_finding.sql");
pub const UPSERT_EVAL_FINDING: &str = include_str!("gateway/upsert_eval_finding.sql");
pub const UPDATE_EVAL_FINDING_STATUS: &str = include_str!("gateway/update_eval_finding_status.sql");

pub const LIST_POLICIES: &str = include_str!("gateway/list_policies.sql");
pub const GET_POLICY: &str = include_str!("gateway/get_policy.sql");
pub const GET_POLICY_FOR_UPDATE: &str = include_str!("gateway/get_policy_for_update.sql");
pub const UPSERT_POLICY: &str = include_str!("gateway/upsert_policy.sql");
pub const UPDATE_POLICY: &str = include_str!("gateway/update_policy.sql");
pub const TOUCH_POLICY_UPDATED_AT: &str = include_str!("gateway/touch_policy_updated_at.sql");
pub const DELETE_POLICY: &str = include_str!("gateway/delete_policy.sql");

pub const LIST_POLICY_SOURCES: &str = include_str!("gateway/list_policy_sources.sql");
pub const GET_POLICY_SOURCE: &str = include_str!("gateway/get_policy_source.sql");
pub const COUNT_POLICY_SOURCES: &str = include_str!("gateway/count_policy_sources.sql");
pub const INSERT_POLICY_SOURCE: &str = include_str!("gateway/insert_policy_source.sql");

pub const LIST_POLICY_RULES: &str = include_str!("gateway/list_policy_rules.sql");
pub const NEXT_POLICY_RULE_NUMBER: &str = include_str!("gateway/next_policy_rule_number.sql");
pub const UPSERT_POLICY_RULE: &str = include_str!("gateway/upsert_policy_rule.sql");
pub const UPDATE_POLICY_RULE: &str = include_str!("gateway/update_policy_rule.sql");
pub const DELETE_POLICY_RULE: &str = include_str!("gateway/delete_policy_rule.sql");

pub const LIST_POLICY_AGENT_ASSIGNMENTS: &str =
    include_str!("gateway/list_policy_agent_assignments.sql");
pub const DELETE_POLICY_AGENT_ASSIGNMENTS: &str =
    include_str!("gateway/delete_policy_agent_assignments.sql");
pub const INSERT_POLICY_AGENT_ASSIGNMENT: &str =
    include_str!("gateway/insert_policy_agent_assignment.sql");

pub const LIST_POLICY_RECOMMENDATIONS: &str =
    include_str!("gateway/list_policy_recommendations.sql");
pub const GET_POLICY_RECOMMENDATION_FOR_UPDATE: &str =
    include_str!("gateway/get_policy_recommendation_for_update.sql");
pub const DISMISS_POLICY_RECOMMENDATION: &str =
    include_str!("gateway/dismiss_policy_recommendation.sql");
pub const APPROVE_POLICY_RECOMMENDATION: &str =
    include_str!("gateway/approve_policy_recommendation.sql");
