//! PostgreSQL gateway persistence for Explorer workspaces, members, invites,
//! ingestion keys, agents, capture settings, Slack installs, findings, and policies.

use crate::pg_util::{parse_pg_connect_options, validate_pg_schema_ident};
use crate::sql;
use crate::sql::gateway as gsql;
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow};
use sqlx::types::Json;
use sqlx::{Executor, PgPool, Row};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSummaryRow {
    pub id: Uuid,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceMemberRow {
    pub user_id: Uuid,
    pub role: String,
    pub status: String,
    pub joined_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIngestionKeyRow {
    pub key_id: Uuid,
    pub workspace_id: Uuid,
    pub name: String,
    pub is_default: bool,
    pub prefix: String,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct WorkspaceIngestionKeySecretRow {
    pub key: WorkspaceIngestionKeyRow,
    pub key_ciphertext: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedIngestionKey {
    pub workspace_id: Uuid,
    pub created_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceInviteRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub email: String,
    pub role: String,
    pub status: String,
    pub expires_at: DateTime<Utc>,
    pub last_sent_at: Option<DateTime<Utc>>,
    pub last_send_status: String,
    pub last_send_error: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub enum CreateInviteOutcome {
    Created {
        workspace_name: String,
        invite: WorkspaceInviteRow,
    },
    Resent {
        workspace_name: String,
        invite: WorkspaceInviteRow,
    },
    AlreadyMember,
    WorkspaceUnavailable,
}

#[derive(Debug, Clone)]
pub enum AcceptInviteOutcome {
    Accepted {
        workspace_id: Uuid,
        workspace_name: String,
        role: String,
        already_member: bool,
    },
    EmailMismatch,
    Expired,
    Revoked,
    Invalid,
    WorkspaceUnavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    #[serde(skip_serializing)]
    pub workspace_id: Uuid,
    pub name: String,
    pub framework: String,
    pub environment: String,
    pub capture: String,
    pub last_capture: Option<String>,
    #[serde(rename = "slack")]
    pub slack_channel: Option<String>,
    pub ingestion_key_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct AgentSecretRow {
    pub agent_id: String,
    pub name: String,
    pub ingestion_key_hash: Option<String>,
    pub ingestion_key_prefix: Option<String>,
    pub ingestion_key_ciphertext: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSettingsRow {
    #[serde(skip_serializing)]
    pub workspace_id: Uuid,
    pub agent_id: String,
    pub name: String,
    pub environment: String,
    pub status: String,
    pub settings: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSlackInstallRow {
    pub workspace_id: Uuid,
    pub team_id: String,
    pub team_name: Option<String>,
    pub enterprise_id: Option<String>,
    pub bot_user_id: Option<String>,
    pub bot_token_ciphertext: String,
    pub bot_token_prefix: Option<String>,
    pub scopes: Option<String>,
    pub default_channel_id: Option<String>,
    pub default_channel_name: Option<String>,
    pub installed_by: Option<Uuid>,
    pub status: String,
    pub installed_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlackAlertRow {
    pub alert_id: Uuid,
    pub finding_id: String,
    pub workspace_id: Uuid,
    pub team_id: String,
    pub channel_id: String,
    pub message_ts: Option<String>,
    pub thread_url: Option<String>,
    pub summary: String,
    pub actor_type: String,
    pub actor_id: Option<String>,
    pub status: String,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
    pub sent_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalFindingRow {
    pub finding_id: String,
    pub workspace_id: Uuid,
    pub eval_run_id: String,
    pub eval_name: String,
    pub result: String,
    pub reason: String,
    pub session_id: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub status: String,
    pub review_summary: Option<String>,
    pub reviewed_by: Option<String>,
    pub reviewed_at: Option<DateTime<Utc>>,
    pub alerted_at: Option<DateTime<Utc>>,
    pub occurred_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub sop_id: Option<String>,
    pub sop_version: Option<String>,
    pub sop_rule_id: Option<String>,
    pub violation: Option<String>,
    pub issue: Option<String>,
    pub policy_id: Option<String>,
    pub rule_id: Option<String>,
    pub citation: Option<Value>,
    pub implicated_steps: Option<Value>,
    pub what_happened: Option<String>,
    pub why_wrong: Option<String>,
    pub expected_behavior: Option<String>,
    pub root_cause_hypothesis: Option<String>,
    pub confidence: Option<f64>,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EvalFindingUpsert {
    pub workspace_id: Uuid,
    pub finding_id: String,
    pub eval_run_id: String,
    pub eval_name: String,
    pub result: String,
    pub reason: String,
    pub session_id: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub occurred_at: Option<DateTime<Utc>>,
    pub sop_id: Option<String>,
    pub sop_version: Option<String>,
    pub sop_rule_id: Option<String>,
    pub violation: Option<String>,
    pub issue: Option<String>,
    pub policy_id: Option<String>,
    pub rule_id: Option<String>,
    pub citation: Option<Value>,
    pub implicated_steps: Option<Value>,
    pub what_happened: Option<String>,
    pub why_wrong: Option<String>,
    pub expected_behavior: Option<String>,
    pub root_cause_hypothesis: Option<String>,
    pub confidence: Option<f64>,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyRow {
    pub policy_id: String,
    pub workspace_id: Uuid,
    pub name: String,
    pub description: String,
    pub version: String,
    pub status: String,
    pub snapshot_hash: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicySourceRow {
    pub source_id: String,
    pub policy_id: String,
    pub workspace_id: Uuid,
    pub name: String,
    #[serde(rename = "type")]
    pub source_type: String,
    pub uploaded_by: Option<String>,
    pub uploaded_at: DateTime<Utc>,
    pub size: Option<i32>,
    pub status: String,
    pub excerpt: Option<String>,
    pub raw_text: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyRuleRow {
    pub rule_id: String,
    pub policy_id: String,
    pub workspace_id: Uuid,
    pub version: String,
    pub title: String,
    pub description: String,
    pub tier: String,
    pub applicability: Value,
    pub preconditions: Option<Value>,
    pub negative_constraints: Option<Value>,
    pub exceptions: Option<Value>,
    pub citation: Value,
    pub origin: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyRecommendationRow {
    pub recommendation_id: String,
    pub policy_id: String,
    pub workspace_id: Uuid,
    pub text: String,
    pub citation: String,
    pub origin: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub rule_draft: Option<Value>,
    pub approved_rule_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewRecommendationOutcome {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
}

#[derive(Debug)]
pub enum ReviewRecommendationError {
    PolicyNotFound,
    RecommendationNotFound,
    AlreadyReviewed,
    InvalidRulePayload(String),
    Database(anyhow::Error),
}

#[derive(Clone)]
pub struct GatewayRepository {
    pool: PgPool,
    schema: String,
}

impl GatewayRepository {
    pub async fn connect_and_migrate(
        dsn: &str,
        schema: &str,
        max_connections: u32,
    ) -> Result<Self> {
        Self::connect_and_migrate_with_options(
            parse_pg_connect_options(dsn)?,
            schema,
            max_connections,
        )
        .await
    }

    async fn connect_and_migrate_with_options(
        connect_opts: PgConnectOptions,
        schema: &str,
        max_connections: u32,
    ) -> Result<Self> {
        let schema = validate_pg_schema_ident(schema)?;

        let bootstrap_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(connect_opts.clone())
            .await
            .context("connect gateway PostgreSQL bootstrap pool")?;
        let existing_schema: Option<i32> = sqlx::query_scalar(gsql::HAS_SCHEMA)
            .bind(&schema)
            .fetch_optional(&bootstrap_pool)
            .await
            .context("find gateway PostgreSQL schema")?;
        if existing_schema.is_none() {
            let create_schema_sql = sql::CREATE_SCHEMA.replace("{{schema}}", &schema);
            bootstrap_pool
                .execute(create_schema_sql.as_str())
                .await
                .context("create gateway PostgreSQL schema")?;
        }
        bootstrap_pool.close().await;

        let search_path_sql = sql::SET_SEARCH_PATH.replace("{{schema}}", &schema);
        let pool = PgPoolOptions::new()
            .max_connections(max_connections.max(1))
            .after_connect(move |conn, _meta| {
                let stmt = search_path_sql.clone();
                Box::pin(async move {
                    conn.execute(stmt.as_str()).await?;
                    Ok(())
                })
            })
            .connect_with(connect_opts)
            .await
            .context("connect gateway PostgreSQL pool")?;

        pool.execute(gsql::BOOTSTRAP_TABLES)
            .await
            .context("bootstrap gateway PostgreSQL tables")?;

        Ok(Self { pool, schema })
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn schema(&self) -> &str {
        &self.schema
    }

    pub async fn enable_review_access(&self, ws: Uuid, user: Uuid) -> Result<bool> {
        let row = sqlx::query(gsql::ENABLE_REVIEW_ACCESS)
            .bind(ws)
            .bind(user)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn capture_role(&self, ws: Uuid, user: Uuid) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(gsql::CAPTURE_ROLE)
            .bind(ws)
            .bind(user)
            .fetch_optional(&self.pool)
            .await?)
    }

    pub async fn list_user_memberships(&self, user_id: Uuid) -> Result<Vec<(Uuid, String)>> {
        let rows = sqlx::query(gsql::LIST_USER_MEMBERSHIPS)
            .bind(user_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| (r.get("workspace_id"), r.get("role")))
            .collect())
    }

    pub async fn get_selected_workspace(&self, user_id: Uuid) -> Result<Option<Uuid>> {
        let row = sqlx::query(gsql::GET_SELECTED_WORKSPACE)
            .bind(user_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.and_then(|r| {
            r.try_get::<Option<Uuid>, _>("selected_workspace_id")
                .ok()
                .flatten()
        }))
    }

    pub async fn upsert_selected_workspace(
        &self,
        user_id: Uuid,
        workspace_id: Option<Uuid>,
    ) -> Result<()> {
        sqlx::query(gsql::UPSERT_SELECTED_WORKSPACE)
            .bind(user_id)
            .bind(workspace_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn list_active_workspaces_by_ids(
        &self,
        workspace_ids: &[Uuid],
    ) -> Result<Vec<WorkspaceSummaryRow>> {
        if workspace_ids.is_empty() {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(gsql::LIST_ACTIVE_WORKSPACES_BY_IDS)
            .bind(workspace_ids)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| WorkspaceSummaryRow {
                id: r.get("id"),
                name: r.get("name"),
                status: r.get("status"),
                role: None,
            })
            .collect())
    }

    pub async fn get_workspace_summary(
        &self,
        workspace_id: Uuid,
    ) -> Result<Option<WorkspaceSummaryRow>> {
        let row = sqlx::query(gsql::GET_WORKSPACE_SUMMARY)
            .bind(workspace_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| WorkspaceSummaryRow {
            id: r.get("id"),
            name: r.get("name"),
            status: r.get("status"),
            role: None,
        }))
    }

    pub async fn check_user_created_workspaces_in_schemas(
        &self,
        user_id: Uuid,
        schemas: &[&str],
    ) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        for raw_schema in schemas {
            let schema = validate_pg_schema_ident(raw_schema)?;
            let exists: Option<i32> = sqlx::query_scalar(gsql::HAS_SCHEMA)
                .bind(&schema)
                .fetch_optional(&mut *tx)
                .await?;
            if exists.is_none() {
                continue;
            }
            let set_path = sql::SET_SEARCH_PATH.replace("{{schema}}", &schema);
            tx.execute(set_path.as_str()).await?;
            let found = sqlx::query(gsql::CHECK_USER_CREATED_WORKSPACES)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await?;
            if found.is_some() {
                tx.rollback().await?;
                return Ok(true);
            }
        }
        tx.rollback().await?;
        Ok(false)
    }

    pub async fn create_workspace_with_owner(
        &self,
        workspace_id: Uuid,
        name: &str,
        created_by: Uuid,
    ) -> Result<WorkspaceSummaryRow> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query(gsql::INSERT_WORKSPACE)
            .bind(workspace_id)
            .bind(name)
            .bind(created_by)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query(gsql::INSERT_WORKSPACE_OWNER_MEMBER)
            .bind(workspace_id)
            .bind(created_by)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(WorkspaceSummaryRow {
            id: row.get("id"),
            name: row.get("name"),
            status: row.get("status"),
            role: Some("owner".to_string()),
        })
    }

    pub async fn ensure_local_workspace(&self, workspace_id: Uuid, name: &str) -> Result<()> {
        sqlx::query(gsql::ENSURE_LOCAL_WORKSPACE)
            .bind(workspace_id)
            .bind(name)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn delete_workspace_cascade(&self, workspace_id: Uuid) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(gsql::DELETE_WORKSPACE_ALERTS)
            .bind(workspace_id)
            .execute(&mut *tx)
            .await?;
        let deleted = sqlx::query(gsql::DELETE_WORKSPACE)
            .bind(workspace_id)
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(deleted.is_some())
    }

    pub async fn get_workspace_member(
        &self,
        workspace_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<WorkspaceMemberRow>> {
        let row = sqlx::query(gsql::GET_WORKSPACE_MEMBER)
            .bind(workspace_id)
            .bind(user_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| WorkspaceMemberRow {
            user_id: r.get("user_id"),
            role: r.get("role"),
            status: r.get("status"),
            joined_at: r.get("joined_at"),
        }))
    }

    pub async fn list_active_workspace_members(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceMemberRow>> {
        let rows = sqlx::query(gsql::LIST_ACTIVE_WORKSPACE_MEMBERS)
            .bind(workspace_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| WorkspaceMemberRow {
                user_id: r.get("user_id"),
                role: r.get("role"),
                status: "active".to_string(),
                joined_at: r.get("joined_at"),
            })
            .collect())
    }

    pub async fn remove_workspace_member(
        &self,
        workspace_id: Uuid,
        user_id: Uuid,
        removable_roles: &[&str],
    ) -> Result<bool> {
        let roles: Vec<String> = removable_roles.iter().map(|r| (*r).to_string()).collect();
        let row = sqlx::query(gsql::REMOVE_WORKSPACE_MEMBER)
            .bind(workspace_id)
            .bind(user_id)
            .bind(&roles)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn resolve_ingestion_key_by_hash(
        &self,
        key_hash: &str,
    ) -> Result<Option<ResolvedIngestionKey>> {
        if let Some(row) = sqlx::query(gsql::RESOLVE_WORKSPACE_INGESTION_KEY_BY_HASH)
            .bind(key_hash)
            .fetch_optional(&self.pool)
            .await?
        {
            let workspace_id: Uuid = row.get("workspace_id");
            let created_by = row
                .try_get::<Option<String>, _>("created_by")
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| workspace_id.to_string());
            let key_id: Uuid = row.get("key_id");
            let key_name: String = row.get("name");
            return Ok(Some(ResolvedIngestionKey {
                workspace_id,
                created_by,
                key_id: Some(key_id),
                key_name: Some(key_name),
                agent_id: None,
                agent_name: None,
            }));
        }

        if let Some(row) = sqlx::query(gsql::RESOLVE_AGENT_INGESTION_KEY_BY_HASH)
            .bind(key_hash)
            .fetch_optional(&self.pool)
            .await?
        {
            let workspace_id: Uuid = row.get("workspace_id");
            let agent_id: String = row.get("agent_id");
            let raw_name: String = row.get("name");
            let agent_name = if raw_name.trim().is_empty() {
                agent_id.clone()
            } else {
                raw_name.trim().to_string()
            };
            return Ok(Some(ResolvedIngestionKey {
                workspace_id,
                created_by: workspace_id.to_string(),
                key_id: None,
                key_name: None,
                agent_id: Some(agent_id),
                agent_name: Some(agent_name),
            }));
        }

        Ok(None)
    }

    pub async fn list_workspace_ingestion_keys(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceIngestionKeyRow>> {
        let rows = sqlx::query(gsql::LIST_WORKSPACE_INGESTION_KEYS)
            .bind(workspace_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_workspace_ingestion_key_row).collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn insert_workspace_ingestion_key(
        &self,
        workspace_id: Uuid,
        key_id: Uuid,
        name: &str,
        is_default: bool,
        key_hash: &str,
        key_prefix: &str,
        key_ciphertext: Option<&str>,
        created_by: Option<&str>,
    ) -> Result<WorkspaceIngestionKeyRow> {
        let row = sqlx::query(gsql::INSERT_WORKSPACE_INGESTION_KEY)
            .bind(workspace_id)
            .bind(key_id)
            .bind(name)
            .bind(is_default)
            .bind(key_hash)
            .bind(key_prefix)
            .bind(key_ciphertext)
            .bind(created_by)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_workspace_ingestion_key_row(&row))
    }

    pub async fn get_workspace_ingestion_key_secret(
        &self,
        workspace_id: Uuid,
        key_id: Uuid,
    ) -> Result<Option<WorkspaceIngestionKeySecretRow>> {
        let row = sqlx::query(gsql::GET_WORKSPACE_INGESTION_KEY_SECRET)
            .bind(workspace_id)
            .bind(key_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| WorkspaceIngestionKeySecretRow {
            key: WorkspaceIngestionKeyRow {
                key_id: r.get("key_id"),
                workspace_id: r.get("workspace_id"),
                name: r.get("name"),
                is_default: r.get("is_default"),
                prefix: r.get("key_prefix"),
                created_at: Utc::now(),
                revoked_at: None,
            },
            key_ciphertext: r.get("key_ciphertext"),
        }))
    }

    pub async fn promote_workspace_ingestion_key_default(
        &self,
        workspace_id: Uuid,
        key_id: Uuid,
    ) -> Result<()> {
        sqlx::query(gsql::PROMOTE_WORKSPACE_INGESTION_KEY_DEFAULT)
            .bind(workspace_id)
            .bind(key_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn rotate_workspace_ingestion_key(
        &self,
        workspace_id: Uuid,
        old_key_id: Uuid,
        new_key_id: Uuid,
        new_key_hash: &str,
        new_key_prefix: &str,
        new_key_ciphertext: Option<&str>,
        created_by: Option<&str>,
    ) -> Result<Option<WorkspaceIngestionKeyRow>> {
        let mut tx = self.pool.begin().await?;
        let revoked = sqlx::query(gsql::REVOKE_WORKSPACE_INGESTION_KEY)
            .bind(workspace_id)
            .bind(old_key_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(revoked_row) = revoked else {
            tx.rollback().await?;
            return Ok(None);
        };
        let key_name: String = revoked_row.get("name");
        let was_default: bool = revoked_row.get("is_default");
        let inserted = sqlx::query(gsql::INSERT_WORKSPACE_INGESTION_KEY)
            .bind(workspace_id)
            .bind(new_key_id)
            .bind(&key_name)
            .bind(was_default)
            .bind(new_key_hash)
            .bind(new_key_prefix)
            .bind(new_key_ciphertext)
            .bind(created_by)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Some(map_workspace_ingestion_key_row(&inserted)))
    }

    pub async fn revoke_workspace_ingestion_key_with_promotion(
        &self,
        workspace_id: Uuid,
        key_id: Uuid,
    ) -> Result<Result<bool, &'static str>> {
        let mut tx = self.pool.begin().await?;
        let active_rows = sqlx::query(gsql::LIST_WORKSPACE_INGESTION_KEYS)
            .bind(workspace_id)
            .fetch_all(&mut *tx)
            .await?;
        let active: Vec<WorkspaceIngestionKeyRow> = active_rows
            .iter()
            .map(map_workspace_ingestion_key_row)
            .collect();
        let Some(target) = active.iter().find(|k| k.key_id == key_id) else {
            tx.rollback().await?;
            return Ok(Ok(false));
        };
        if active.len() <= 1 {
            tx.rollback().await?;
            return Ok(Err(
                "Cannot revoke the only active Ingestion Key; rotate it instead.",
            ));
        }
        sqlx::query(gsql::REVOKE_WORKSPACE_INGESTION_KEY)
            .bind(workspace_id)
            .bind(key_id)
            .fetch_optional(&mut *tx)
            .await?;
        if target.is_default {
            if let Some(replacement) = active.iter().find(|k| k.key_id != key_id) {
                sqlx::query(gsql::PROMOTE_WORKSPACE_INGESTION_KEY_DEFAULT)
                    .bind(workspace_id)
                    .bind(replacement.key_id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        tx.commit().await?;
        Ok(Ok(true))
    }

    pub async fn list_pending_workspace_invites(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceInviteRow>> {
        let rows = sqlx::query(gsql::LIST_PENDING_WORKSPACE_INVITES)
            .bind(workspace_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_workspace_invite_row).collect())
    }

    pub async fn get_pending_workspace_invite(
        &self,
        workspace_id: Uuid,
        invite_id: Uuid,
    ) -> Result<Option<WorkspaceInviteRow>> {
        let row = sqlx::query(gsql::GET_PENDING_WORKSPACE_INVITE)
            .bind(workspace_id)
            .bind(invite_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_workspace_invite_row))
    }

    pub async fn revoke_workspace_invite(
        &self,
        workspace_id: Uuid,
        invite_id: Uuid,
    ) -> Result<bool> {
        let row = sqlx::query(gsql::REVOKE_WORKSPACE_INVITE)
            .bind(workspace_id)
            .bind(invite_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn update_workspace_invite_send_status(
        &self,
        workspace_id: Uuid,
        invite_id: Uuid,
        send_status: &str,
        send_error: Option<&str>,
    ) -> Result<()> {
        sqlx::query(gsql::UPDATE_WORKSPACE_INVITE_SEND_STATUS)
            .bind(workspace_id)
            .bind(invite_id)
            .bind(send_status)
            .bind(send_error)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_or_resend_workspace_invite(
        &self,
        workspace_id: Uuid,
        email: &str,
        role: &str,
        invited_by: Uuid,
        token_hash: &str,
        expires_at: DateTime<Utc>,
        external_already_member: bool,
    ) -> Result<CreateInviteOutcome> {
        let email_trimmed = email.trim();
        let email_normalized = email_trimmed.to_ascii_lowercase();
        let mut tx = self.pool.begin().await?;

        sqlx::query(gsql::LOCK_WORKSPACE_INVITE_EMAIL)
            .bind(workspace_id)
            .bind(&email_normalized)
            .execute(&mut *tx)
            .await?;

        let ws = sqlx::query(gsql::GET_WORKSPACE_SUMMARY)
            .bind(workspace_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(ws_row) = ws else {
            tx.rollback().await?;
            return Ok(CreateInviteOutcome::WorkspaceUnavailable);
        };
        let workspace_name: String = ws_row.get("name");

        if external_already_member {
            tx.rollback().await?;
            return Ok(CreateInviteOutcome::AlreadyMember);
        }

        let has_auth_users = sqlx::query(gsql::HAS_SUPABASE_AUTH_USERS_TABLE)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if has_auth_users {
            let existing_member = sqlx::query(gsql::CHECK_INVITE_EMAIL_IS_ACTIVE_MEMBER)
                .bind(workspace_id)
                .bind(&email_normalized)
                .fetch_optional(&mut *tx)
                .await?;
            if existing_member.is_some() {
                tx.rollback().await?;
                return Ok(CreateInviteOutcome::AlreadyMember);
            }
        }

        let pending = sqlx::query(gsql::FIND_PENDING_INVITE_BY_EMAIL_FOR_UPDATE)
            .bind(workspace_id)
            .bind(&email_normalized)
            .fetch_optional(&mut *tx)
            .await?;

        if let Some(pending_row) = pending {
            let invite_id: Uuid = pending_row.get("id");
            let updated = sqlx::query(gsql::UPDATE_PENDING_WORKSPACE_INVITE_TOKEN)
                .bind(workspace_id)
                .bind(invite_id)
                .bind(email_trimmed)
                .bind(role)
                .bind(invited_by)
                .bind(token_hash)
                .bind(expires_at)
                .fetch_one(&mut *tx)
                .await?;
            let invite = map_workspace_invite_row(&updated);
            tx.commit().await?;
            return Ok(CreateInviteOutcome::Resent {
                workspace_name,
                invite,
            });
        }

        let inserted = sqlx::query(gsql::INSERT_WORKSPACE_INVITE)
            .bind(workspace_id)
            .bind(email_trimmed)
            .bind(&email_normalized)
            .bind(role)
            .bind(invited_by)
            .bind(token_hash)
            .bind(expires_at)
            .fetch_one(&mut *tx)
            .await?;
        let invite = map_workspace_invite_row(&inserted);
        tx.commit().await?;
        Ok(CreateInviteOutcome::Created {
            workspace_name,
            invite,
        })
    }

    pub async fn accept_workspace_invite(
        &self,
        token_hash: &str,
        user_id: Uuid,
        email: &str,
    ) -> Result<AcceptInviteOutcome> {
        let email_normalized = email.trim().to_ascii_lowercase();
        let mut tx = self.pool.begin().await?;

        let Some(invite_row) = sqlx::query(gsql::FIND_INVITE_BY_TOKEN_HASH_FOR_UPDATE)
            .bind(token_hash)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.rollback().await?;
            return Ok(AcceptInviteOutcome::Invalid);
        };

        let invite_id: Uuid = invite_row.get("id");
        let workspace_id: Uuid = invite_row.get("workspace_id");
        let invite_email_normalized: String = invite_row.get("email_normalized");
        let invite_role: String = invite_row.get("role");
        let invited_by: Uuid = invite_row.get("invited_by");
        let status: String = invite_row.get("status");
        let expires_at: DateTime<Utc> = invite_row.get("expires_at");
        let accepted_by: Option<Uuid> = invite_row.get("accepted_by");

        if status == "accepted" {
            if accepted_by != Some(user_id) {
                tx.rollback().await?;
                return Ok(AcceptInviteOutcome::Invalid);
            }
            let Some(ws_row) = sqlx::query(gsql::GET_WORKSPACE_SUMMARY)
                .bind(workspace_id)
                .fetch_optional(&mut *tx)
                .await?
            else {
                tx.rollback().await?;
                return Ok(AcceptInviteOutcome::WorkspaceUnavailable);
            };
            let member = sqlx::query(gsql::GET_WORKSPACE_MEMBER)
                .bind(workspace_id)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await?;
            let role = member
                .map(|r| r.get::<String, _>("role"))
                .unwrap_or(invite_role);
            let workspace_name: String = ws_row.get("name");
            tx.commit().await?;
            return Ok(AcceptInviteOutcome::Accepted {
                workspace_id,
                workspace_name,
                role,
                already_member: false,
            });
        }

        if status == "revoked" {
            tx.rollback().await?;
            return Ok(AcceptInviteOutcome::Revoked);
        }

        if status == "expired" || expires_at <= Utc::now() {
            sqlx::query(gsql::EXPIRE_WORKSPACE_INVITE)
                .bind(workspace_id)
                .bind(invite_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Ok(AcceptInviteOutcome::Expired);
        }

        if invite_email_normalized != email_normalized {
            tx.rollback().await?;
            return Ok(AcceptInviteOutcome::EmailMismatch);
        }

        let Some(ws_row) = sqlx::query(gsql::GET_WORKSPACE_SUMMARY)
            .bind(workspace_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            tx.rollback().await?;
            return Ok(AcceptInviteOutcome::WorkspaceUnavailable);
        };
        let workspace_name: String = ws_row.get("name");

        let existing_member = sqlx::query(gsql::GET_WORKSPACE_MEMBER)
            .bind(workspace_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;

        let (already_member, final_role) = if let Some(m) = existing_member {
            let m_status: String = m.get("status");
            let m_role: String = m.get("role");
            if m_status == "active" {
                (true, m_role)
            } else {
                let row = sqlx::query(gsql::UPSERT_ACCEPTED_WORKSPACE_MEMBER)
                    .bind(workspace_id)
                    .bind(user_id)
                    .bind(&invite_role)
                    .bind(invited_by)
                    .fetch_one(&mut *tx)
                    .await?;
                (false, row.get("role"))
            }
        } else {
            let row = sqlx::query(gsql::UPSERT_ACCEPTED_WORKSPACE_MEMBER)
                .bind(workspace_id)
                .bind(user_id)
                .bind(&invite_role)
                .bind(invited_by)
                .fetch_one(&mut *tx)
                .await?;
            (false, row.get("role"))
        };

        sqlx::query(gsql::ACCEPT_WORKSPACE_INVITE_MARK_ACCEPTED)
            .bind(workspace_id)
            .bind(invite_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok(AcceptInviteOutcome::Accepted {
            workspace_id,
            workspace_name,
            role: final_role,
            already_member,
        })
    }

    pub async fn list_agents(&self, workspace_id: Uuid) -> Result<Vec<AgentRow>> {
        let rows = sqlx::query(gsql::LIST_AGENTS)
            .bind(workspace_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_agent_row).collect())
    }

    pub async fn get_agent(&self, workspace_id: Uuid, agent_id: &str) -> Result<Option<AgentRow>> {
        let row = sqlx::query(gsql::GET_AGENT)
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_agent_row))
    }

    pub async fn get_agent_secret(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
    ) -> Result<Option<AgentSecretRow>> {
        let row = sqlx::query(gsql::GET_AGENT_SECRET)
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| AgentSecretRow {
            agent_id: r.get("agent_id"),
            name: r.get("name"),
            ingestion_key_hash: r.get("ingestion_key_hash"),
            ingestion_key_prefix: r.get("ingestion_key_prefix"),
            ingestion_key_ciphertext: r.get("ingestion_key_ciphertext"),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_agent(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
        name: &str,
        framework: &str,
        environment: &str,
        capture: &str,
        last_capture: Option<&str>,
        slack_channel: Option<&str>,
        key_hash: Option<&str>,
        key_prefix: Option<&str>,
        key_ciphertext: Option<&str>,
    ) -> Result<AgentRow> {
        let row = sqlx::query(gsql::UPSERT_AGENT)
            .bind(workspace_id)
            .bind(agent_id)
            .bind(name)
            .bind(framework)
            .bind(environment)
            .bind(capture)
            .bind(last_capture)
            .bind(slack_channel)
            .bind(key_hash)
            .bind(key_prefix)
            .bind(key_ciphertext)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_agent_row(&row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_agent(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
        name: Option<&str>,
        framework: Option<&str>,
        environment: Option<&str>,
        capture: Option<&str>,
        last_capture: Option<&str>,
        update_slack_channel: bool,
        slack_channel: Option<&str>,
    ) -> Result<Option<AgentRow>> {
        let row = sqlx::query(gsql::UPDATE_AGENT)
            .bind(workspace_id)
            .bind(agent_id)
            .bind(name)
            .bind(framework)
            .bind(environment)
            .bind(capture)
            .bind(last_capture)
            .bind(update_slack_channel)
            .bind(slack_channel)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_agent_row))
    }

    pub async fn update_agent_ingestion_key(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
        key_hash: &str,
        key_prefix: &str,
        key_ciphertext: &str,
        reset_capture_status: bool,
    ) -> Result<Option<AgentRow>> {
        let row = sqlx::query(gsql::UPDATE_AGENT_INGESTION_KEY)
            .bind(workspace_id)
            .bind(agent_id)
            .bind(key_hash)
            .bind(key_prefix)
            .bind(key_ciphertext)
            .bind(reset_capture_status)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_agent_row))
    }

    pub async fn delete_agent(&self, workspace_id: Uuid, agent_id: &str) -> Result<bool> {
        let row = sqlx::query(gsql::DELETE_AGENT)
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn get_agent_capture_settings(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
    ) -> Result<Option<CaptureSettingsRow>> {
        let row = sqlx::query(gsql::GET_AGENT_CAPTURE_SETTINGS)
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_capture_settings_row))
    }

    pub async fn upsert_agent_capture_settings(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
        name: &str,
        environment: &str,
        settings: &Value,
        created_by: Uuid,
    ) -> Result<CaptureSettingsRow> {
        let row = sqlx::query(gsql::UPSERT_AGENT_CAPTURE_SETTINGS)
            .bind(workspace_id)
            .bind(agent_id)
            .bind(name)
            .bind(environment)
            .bind(Json(settings))
            .bind(created_by)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_capture_settings_row(&row))
    }

    pub async fn update_agent_capture_settings_status(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
        status: &str,
    ) -> Result<Option<CaptureSettingsRow>> {
        let row = sqlx::query(gsql::UPDATE_AGENT_CAPTURE_SETTINGS_STATUS)
            .bind(workspace_id)
            .bind(agent_id)
            .bind(status)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_capture_settings_row))
    }

    pub async fn delete_agent_capture_settings(
        &self,
        workspace_id: Uuid,
        agent_id: &str,
    ) -> Result<Option<CaptureSettingsRow>> {
        let row = sqlx::query(gsql::DELETE_AGENT_CAPTURE_SETTINGS)
            .bind(workspace_id)
            .bind(agent_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_capture_settings_row))
    }

    pub async fn get_active_slack_install(
        &self,
        workspace_id: Uuid,
    ) -> Result<Option<WorkspaceSlackInstallRow>> {
        let row = sqlx::query(gsql::GET_ACTIVE_SLACK_INSTALL)
            .bind(workspace_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_slack_install_row))
    }

    pub async fn get_slack_install_any_status(
        &self,
        workspace_id: Uuid,
    ) -> Result<Option<WorkspaceSlackInstallRow>> {
        let row = sqlx::query(gsql::GET_SLACK_INSTALL_ANY_STATUS)
            .bind(workspace_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_slack_install_row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_slack_install(
        &self,
        workspace_id: Uuid,
        team_id: &str,
        team_name: Option<&str>,
        enterprise_id: Option<&str>,
        bot_user_id: Option<&str>,
        bot_token_ciphertext: &str,
        bot_token_prefix: Option<&str>,
        scopes: Option<&str>,
        default_channel_id: Option<&str>,
        default_channel_name: Option<&str>,
        installed_by: Option<Uuid>,
    ) -> Result<WorkspaceSlackInstallRow> {
        let row = sqlx::query(gsql::UPSERT_SLACK_INSTALL)
            .bind(workspace_id)
            .bind(team_id)
            .bind(team_name)
            .bind(enterprise_id)
            .bind(bot_user_id)
            .bind(bot_token_ciphertext)
            .bind(bot_token_prefix)
            .bind(scopes)
            .bind(default_channel_id)
            .bind(default_channel_name)
            .bind(installed_by)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_slack_install_row(&row))
    }

    pub async fn update_slack_default_channel(
        &self,
        workspace_id: Uuid,
        channel_id: &str,
        channel_name: Option<&str>,
    ) -> Result<Option<WorkspaceSlackInstallRow>> {
        let row = sqlx::query(gsql::UPDATE_SLACK_DEFAULT_CHANNEL)
            .bind(workspace_id)
            .bind(channel_id)
            .bind(channel_name)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_slack_install_row))
    }

    pub async fn disconnect_slack_install(&self, workspace_id: Uuid) -> Result<()> {
        sqlx::query(gsql::DISCONNECT_SLACK_INSTALL)
            .bind(workspace_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn insert_slack_alert(
        &self,
        workspace_id: Uuid,
        finding_id: &str,
        team_id: &str,
        channel_id: &str,
        summary: &str,
        actor_type: &str,
        actor_id: Option<&str>,
    ) -> Result<SlackAlertRow> {
        let row = sqlx::query(gsql::INSERT_SLACK_ALERT)
            .bind(workspace_id)
            .bind(finding_id)
            .bind(team_id)
            .bind(channel_id)
            .bind(summary)
            .bind(actor_type)
            .bind(actor_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_slack_alert_row(&row))
    }

    pub async fn update_slack_alert_result(
        &self,
        workspace_id: Uuid,
        alert_id: Uuid,
        status: &str,
        message_ts: Option<&str>,
        thread_url: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<Option<SlackAlertRow>> {
        let row = sqlx::query(gsql::UPDATE_SLACK_ALERT_RESULT)
            .bind(workspace_id)
            .bind(alert_id)
            .bind(status)
            .bind(message_ts)
            .bind(thread_url)
            .bind(error_message)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_slack_alert_row))
    }

    pub async fn list_eval_findings(
        &self,
        workspace_id: Uuid,
        status: Option<&str>,
        eval_name: Option<&str>,
        limit: i64,
    ) -> Result<Vec<EvalFindingRow>> {
        let rows = sqlx::query(gsql::LIST_EVAL_FINDINGS)
            .bind(workspace_id)
            .bind(status)
            .bind(eval_name)
            .bind(limit.clamp(1, 500))
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_eval_finding_row).collect())
    }

    pub async fn get_eval_finding(
        &self,
        workspace_id: Uuid,
        finding_id: &str,
    ) -> Result<Option<EvalFindingRow>> {
        let row = sqlx::query(gsql::GET_EVAL_FINDING)
            .bind(workspace_id)
            .bind(finding_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_eval_finding_row))
    }

    pub async fn upsert_eval_finding(&self, input: &EvalFindingUpsert) -> Result<EvalFindingRow> {
        let row = sqlx::query(gsql::UPSERT_EVAL_FINDING)
            .bind(input.workspace_id)
            .bind(&input.finding_id)
            .bind(&input.eval_run_id)
            .bind(&input.eval_name)
            .bind(&input.result)
            .bind(&input.reason)
            .bind(&input.session_id)
            .bind(&input.trace_id)
            .bind(&input.span_id)
            .bind(input.occurred_at)
            .bind(&input.sop_id)
            .bind(&input.sop_version)
            .bind(&input.sop_rule_id)
            .bind(&input.violation)
            .bind(&input.issue)
            .bind(&input.policy_id)
            .bind(&input.rule_id)
            .bind(input.citation.as_ref().map(Json))
            .bind(input.implicated_steps.as_ref().map(Json))
            .bind(&input.what_happened)
            .bind(&input.why_wrong)
            .bind(&input.expected_behavior)
            .bind(&input.root_cause_hypothesis)
            .bind(input.confidence)
            .bind(&input.agent_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_eval_finding_row(&row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_eval_finding_status(
        &self,
        workspace_id: Uuid,
        finding_id: &str,
        status: &str,
        review_summary: Option<&str>,
        reviewed_by: Option<&str>,
        reviewed_at: Option<DateTime<Utc>>,
        alerted_at: Option<DateTime<Utc>>,
    ) -> Result<Option<EvalFindingRow>> {
        let row = sqlx::query(gsql::UPDATE_EVAL_FINDING_STATUS)
            .bind(workspace_id)
            .bind(finding_id)
            .bind(status)
            .bind(review_summary)
            .bind(reviewed_by)
            .bind(reviewed_at)
            .bind(alerted_at)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_eval_finding_row))
    }

    pub async fn list_policies(&self, workspace_id: Uuid) -> Result<Vec<PolicyRow>> {
        let rows = sqlx::query(gsql::LIST_POLICIES)
            .bind(workspace_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_policy_row).collect())
    }

    pub async fn get_policy(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
    ) -> Result<Option<PolicyRow>> {
        let row = sqlx::query(gsql::GET_POLICY)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_policy_row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_policy(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        name: &str,
        description: &str,
        version: &str,
        status: &str,
        snapshot_hash: Option<&str>,
    ) -> Result<PolicyRow> {
        let row = sqlx::query(gsql::UPSERT_POLICY)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(name)
            .bind(description)
            .bind(version)
            .bind(status)
            .bind(snapshot_hash)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_policy_row(&row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_policy(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        name: Option<&str>,
        description: Option<&str>,
        version: Option<&str>,
        status: Option<&str>,
        snapshot_hash: Option<&str>,
    ) -> Result<Option<PolicyRow>> {
        let row = sqlx::query(gsql::UPDATE_POLICY)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(name)
            .bind(description)
            .bind(version)
            .bind(status)
            .bind(snapshot_hash)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_policy_row))
    }

    pub async fn delete_policy(&self, workspace_id: Uuid, policy_id: &str) -> Result<bool> {
        let row = sqlx::query(gsql::DELETE_POLICY)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn list_policy_sources(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
    ) -> Result<Vec<PolicySourceRow>> {
        let rows = sqlx::query(gsql::LIST_POLICY_SOURCES)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_policy_source_row).collect())
    }

    pub async fn get_policy_source(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        source_id: &str,
    ) -> Result<Option<PolicySourceRow>> {
        let row = sqlx::query(gsql::GET_POLICY_SOURCE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(source_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_policy_source_row))
    }

    pub async fn count_policy_sources(&self, workspace_id: Uuid, policy_id: &str) -> Result<i64> {
        let count: i64 = sqlx::query_scalar(gsql::COUNT_POLICY_SOURCES)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(count)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn insert_policy_source(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        source_id: &str,
        name: &str,
        source_type: &str,
        uploaded_by: Option<&str>,
        size: Option<i32>,
        status: &str,
        excerpt: Option<&str>,
        raw_text: Option<&str>,
    ) -> Result<PolicySourceRow> {
        let row = sqlx::query(gsql::INSERT_POLICY_SOURCE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(source_id)
            .bind(name)
            .bind(source_type)
            .bind(uploaded_by)
            .bind(size)
            .bind(status)
            .bind(excerpt)
            .bind(raw_text)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_policy_source_row(&row))
    }

    pub async fn list_policy_rules(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
    ) -> Result<Vec<PolicyRuleRow>> {
        let rows = sqlx::query(gsql::LIST_POLICY_RULES)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_policy_rule_row).collect())
    }

    pub async fn next_policy_rule_id(&self, workspace_id: Uuid, policy_id: &str) -> Result<String> {
        let next_num: i64 = sqlx::query_scalar(gsql::NEXT_POLICY_RULE_NUMBER)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(format_rule_id(next_num))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_policy_rule(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        rule_id: &str,
        version: &str,
        title: &str,
        description: &str,
        tier: &str,
        applicability: &Value,
        preconditions: Option<&Value>,
        negative_constraints: Option<&Value>,
        exceptions: Option<&Value>,
        citation: &Value,
        origin: &str,
        status: &str,
    ) -> Result<PolicyRuleRow> {
        let row = sqlx::query(gsql::UPSERT_POLICY_RULE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(rule_id)
            .bind(version)
            .bind(title)
            .bind(description)
            .bind(tier)
            .bind(Json(applicability))
            .bind(preconditions.map(Json))
            .bind(negative_constraints.map(Json))
            .bind(exceptions.map(Json))
            .bind(Json(citation))
            .bind(origin)
            .bind(status)
            .fetch_one(&self.pool)
            .await?;
        Ok(map_policy_rule_row(&row))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_policy_rule(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        rule_id: &str,
        version: Option<&str>,
        title: Option<&str>,
        description: Option<&str>,
        tier: Option<&str>,
        applicability: Option<&Value>,
        preconditions: Option<&Value>,
        negative_constraints: Option<&Value>,
        exceptions: Option<&Value>,
        citation: Option<&Value>,
        origin: Option<&str>,
        status: Option<&str>,
    ) -> Result<Option<PolicyRuleRow>> {
        let row = sqlx::query(gsql::UPDATE_POLICY_RULE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(rule_id)
            .bind(version)
            .bind(title)
            .bind(description)
            .bind(tier)
            .bind(applicability.map(Json))
            .bind(preconditions.map(Json))
            .bind(negative_constraints.map(Json))
            .bind(exceptions.map(Json))
            .bind(citation.map(Json))
            .bind(origin)
            .bind(status)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(map_policy_rule_row))
    }

    pub async fn delete_policy_rule(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        rule_id: &str,
    ) -> Result<bool> {
        let row = sqlx::query(gsql::DELETE_POLICY_RULE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(rule_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    pub async fn list_policy_agent_assignments(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
    ) -> Result<Vec<String>> {
        let rows: Vec<String> = sqlx::query_scalar(gsql::LIST_POLICY_AGENT_ASSIGNMENTS)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows)
    }

    pub async fn replace_policy_agent_assignments(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        agent_ids: &[String],
    ) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(gsql::DELETE_POLICY_AGENT_ASSIGNMENTS)
            .bind(workspace_id)
            .bind(policy_id)
            .execute(&mut *tx)
            .await?;
        for agent_id in agent_ids {
            sqlx::query(gsql::INSERT_POLICY_AGENT_ASSIGNMENT)
                .bind(workspace_id)
                .bind(policy_id)
                .bind(agent_id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn list_policy_recommendations(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
    ) -> Result<Vec<PolicyRecommendationRow>> {
        let rows = sqlx::query(gsql::LIST_POLICY_RECOMMENDATIONS)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.iter().map(map_policy_recommendation_row).collect())
    }

    pub async fn review_policy_recommendation(
        &self,
        workspace_id: Uuid,
        policy_id: &str,
        recommendation_id: &str,
        action: &str,
        rule_payload: Option<&Value>,
    ) -> std::result::Result<ReviewRecommendationOutcome, ReviewRecommendationError> {
        if action != "approve" && action != "dismiss" {
            return Err(ReviewRecommendationError::InvalidRulePayload(
                "Invalid review action".to_string(),
            ));
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;

        let policy_exists = sqlx::query(gsql::GET_POLICY_FOR_UPDATE)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
        if policy_exists.is_none() {
            let _ = tx.rollback().await;
            return Err(ReviewRecommendationError::PolicyNotFound);
        }

        let Some(rec_row) = sqlx::query(gsql::GET_POLICY_RECOMMENDATION_FOR_UPDATE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(recommendation_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?
        else {
            let _ = tx.rollback().await;
            return Err(ReviewRecommendationError::RecommendationNotFound);
        };

        let status: String = rec_row.get("status");
        let approved_rule_id: Option<String> = rec_row.get("approved_rule_id");

        if status == "approved" && action == "approve" {
            tx.commit()
                .await
                .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
            return Ok(ReviewRecommendationOutcome {
                status,
                rule_id: approved_rule_id,
            });
        }
        if status == "dismissed" && action == "dismiss" {
            tx.commit()
                .await
                .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
            return Ok(ReviewRecommendationOutcome {
                status,
                rule_id: None,
            });
        }
        if status != "pending" {
            let _ = tx.rollback().await;
            return Err(ReviewRecommendationError::AlreadyReviewed);
        }

        if action == "dismiss" {
            sqlx::query(gsql::DISMISS_POLICY_RECOMMENDATION)
                .bind(workspace_id)
                .bind(policy_id)
                .bind(recommendation_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
            tx.commit()
                .await
                .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
            return Ok(ReviewRecommendationOutcome {
                status: "dismissed".to_string(),
                rule_id: None,
            });
        }

        let Some(rule_obj) = rule_payload.and_then(Value::as_object) else {
            let _ = tx.rollback().await;
            return Err(ReviewRecommendationError::InvalidRulePayload(
                "Expected behavior and citation are required".to_string(),
            ));
        };
        let title = rule_obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let citation = rule_obj
            .get("citation")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let citation_section = citation
            .get("section")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() || citation_section.is_empty() {
            let _ = tx.rollback().await;
            return Err(ReviewRecommendationError::InvalidRulePayload(
                "Expected behavior and citation are required".to_string(),
            ));
        }

        let next_number: i64 = sqlx::query_scalar(gsql::NEXT_POLICY_RULE_NUMBER)
            .bind(workspace_id)
            .bind(policy_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;
        let new_rule_id = format_rule_id(next_number);
        let version = rule_obj
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("v1.0");
        let description = rule_obj
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(title);
        let tier = rule_obj
            .get("tier")
            .and_then(Value::as_str)
            .filter(|s| {
                matches!(
                    *s,
                    "universal_invariant" | "effect_anchor" | "semantic_promise"
                )
            })
            .unwrap_or("effect_anchor");
        let applicability = rule_obj
            .get("applicability")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let preconditions = rule_obj.get("preconditions");
        let negative_constraints = rule_obj
            .get("negativeConstraints")
            .or_else(|| rule_obj.get("negative_constraints"));
        let exceptions = rule_obj.get("exceptions");

        sqlx::query(gsql::UPSERT_POLICY_RULE)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(&new_rule_id)
            .bind(version)
            .bind(title)
            .bind(description)
            .bind(tier)
            .bind(Json(&applicability))
            .bind(preconditions.map(Json))
            .bind(negative_constraints.map(Json))
            .bind(exceptions.map(Json))
            .bind(Json(&citation))
            .bind("Accepted recommendation")
            .bind("active")
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;

        sqlx::query(gsql::APPROVE_POLICY_RECOMMENDATION)
            .bind(workspace_id)
            .bind(policy_id)
            .bind(recommendation_id)
            .bind(&new_rule_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;

        sqlx::query(gsql::TOUCH_POLICY_UPDATED_AT)
            .bind(workspace_id)
            .bind(policy_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;

        tx.commit()
            .await
            .map_err(|e| ReviewRecommendationError::Database(e.into()))?;

        Ok(ReviewRecommendationOutcome {
            status: "approved".to_string(),
            rule_id: Some(new_rule_id),
        })
    }
}

fn format_rule_id(num: i64) -> String {
    if num < 10 {
        format!("R-0{num}")
    } else {
        format!("R-{num}")
    }
}

fn map_workspace_ingestion_key_row(row: &PgRow) -> WorkspaceIngestionKeyRow {
    WorkspaceIngestionKeyRow {
        key_id: row.get("key_id"),
        workspace_id: row.get("workspace_id"),
        name: row.get("name"),
        is_default: row.get("is_default"),
        prefix: row.get("key_prefix"),
        created_at: row.get("created_at"),
        revoked_at: row.get("revoked_at"),
    }
}

fn map_workspace_invite_row(row: &PgRow) -> WorkspaceInviteRow {
    WorkspaceInviteRow {
        id: row.get("id"),
        workspace_id: row.get("workspace_id"),
        email: row.get("email"),
        role: row.get("role"),
        status: row.get("status"),
        expires_at: row.get("expires_at"),
        last_sent_at: row.get("last_sent_at"),
        last_send_status: row.get("last_send_status"),
        last_send_error: row.get("last_send_error"),
        created_at: row.get("created_at"),
    }
}

fn map_agent_row(row: &PgRow) -> AgentRow {
    AgentRow {
        id: row.get("agent_id"),
        workspace_id: row.get("workspace_id"),
        name: row.get("name"),
        framework: row.get("framework"),
        environment: row.get("environment"),
        capture: row.get("capture"),
        last_capture: row.get("last_capture"),
        slack_channel: row.get("slack_channel"),
        ingestion_key_prefix: row.get("ingestion_key_prefix"),
        created_at: row.try_get("created_at").ok(),
        updated_at: row.try_get("updated_at").ok(),
    }
}

fn map_capture_settings_row(row: &PgRow) -> CaptureSettingsRow {
    let settings: Json<Value> = row.get("settings");
    CaptureSettingsRow {
        workspace_id: row.get("workspace_id"),
        agent_id: row.get("agent_id"),
        name: row.get("name"),
        environment: row.get("environment"),
        status: row.get("status"),
        settings: settings.0,
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn map_slack_install_row(row: &PgRow) -> WorkspaceSlackInstallRow {
    WorkspaceSlackInstallRow {
        workspace_id: row.get("workspace_id"),
        team_id: row.get("team_id"),
        team_name: row.get("team_name"),
        enterprise_id: row.get("enterprise_id"),
        bot_user_id: row.get("bot_user_id"),
        bot_token_ciphertext: row.get("bot_token_ciphertext"),
        bot_token_prefix: row.get("bot_token_prefix"),
        scopes: row.get("scopes"),
        default_channel_id: row.get("default_channel_id"),
        default_channel_name: row.get("default_channel_name"),
        installed_by: row.get("installed_by"),
        status: row.get("status"),
        installed_at: row.get("installed_at"),
        updated_at: row.get("updated_at"),
    }
}

fn map_slack_alert_row(row: &PgRow) -> SlackAlertRow {
    SlackAlertRow {
        alert_id: row.get("alert_id"),
        finding_id: row.get("finding_id"),
        workspace_id: row.get("workspace_id"),
        team_id: row.get("team_id"),
        channel_id: row.get("channel_id"),
        message_ts: row.get("message_ts"),
        thread_url: row.get("thread_url"),
        summary: row.get("summary"),
        actor_type: row.get("actor_type"),
        actor_id: row.get("actor_id"),
        status: row.get("status"),
        error_message: row.get("error_message"),
        created_at: row.get("created_at"),
        sent_at: row.get("sent_at"),
    }
}

fn map_eval_finding_row(row: &PgRow) -> EvalFindingRow {
    let citation: Option<Json<Value>> = row.get("citation");
    let implicated_steps: Option<Json<Value>> = row.get("implicated_steps");
    EvalFindingRow {
        finding_id: row.get("finding_id"),
        workspace_id: row.get("workspace_id"),
        eval_run_id: row.get("eval_run_id"),
        eval_name: row.get("eval_name"),
        result: row.get("result"),
        reason: row.get("reason"),
        session_id: row.get("session_id"),
        trace_id: row.get("trace_id"),
        span_id: row.get("span_id"),
        status: row.get("status"),
        review_summary: row.get("review_summary"),
        reviewed_by: row.get("reviewed_by"),
        reviewed_at: row.get("reviewed_at"),
        alerted_at: row.get("alerted_at"),
        occurred_at: row.get("occurred_at"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        sop_id: row.get("sop_id"),
        sop_version: row.get("sop_version"),
        sop_rule_id: row.get("sop_rule_id"),
        violation: row.get("violation"),
        issue: row.get("issue"),
        policy_id: row.get("policy_id"),
        rule_id: row.get("rule_id"),
        citation: citation.map(|j| j.0),
        implicated_steps: implicated_steps.map(|j| j.0),
        what_happened: row.get("what_happened"),
        why_wrong: row.get("why_wrong"),
        expected_behavior: row.get("expected_behavior"),
        root_cause_hypothesis: row.get("root_cause_hypothesis"),
        confidence: row.get("confidence"),
        agent_id: row.get("agent_id"),
    }
}

fn map_policy_row(row: &PgRow) -> PolicyRow {
    PolicyRow {
        policy_id: row.get("policy_id"),
        workspace_id: row.get("workspace_id"),
        name: row.get("name"),
        description: row.get("description"),
        version: row.get("version"),
        status: row.get("status"),
        snapshot_hash: row.get("snapshot_hash"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn map_policy_source_row(row: &PgRow) -> PolicySourceRow {
    PolicySourceRow {
        source_id: row.get("source_id"),
        policy_id: row.get("policy_id"),
        workspace_id: row.get("workspace_id"),
        name: row.get("name"),
        source_type: row.get("type"),
        uploaded_by: row.get("uploaded_by"),
        uploaded_at: row.get("uploaded_at"),
        size: row.get("size"),
        status: row.get("status"),
        excerpt: row.get("excerpt"),
        raw_text: row.get("raw_text"),
        created_at: row.get("created_at"),
    }
}

fn map_policy_rule_row(row: &PgRow) -> PolicyRuleRow {
    let applicability: Json<Value> = row.get("applicability");
    let preconditions: Option<Json<Value>> = row.get("preconditions");
    let negative_constraints: Option<Json<Value>> = row.get("negative_constraints");
    let exceptions: Option<Json<Value>> = row.get("exceptions");
    let citation: Json<Value> = row.get("citation");
    PolicyRuleRow {
        rule_id: row.get("rule_id"),
        policy_id: row.get("policy_id"),
        workspace_id: row.get("workspace_id"),
        version: row.get("version"),
        title: row.get("title"),
        description: row.get("description"),
        tier: row.get("tier"),
        applicability: applicability.0,
        preconditions: preconditions.map(|j| j.0),
        negative_constraints: negative_constraints.map(|j| j.0),
        exceptions: exceptions.map(|j| j.0),
        citation: citation.0,
        origin: row.get("origin"),
        status: row.get("status"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn map_policy_recommendation_row(row: &PgRow) -> PolicyRecommendationRow {
    let rule_draft: Option<Json<Value>> = row.get("rule_draft");
    PolicyRecommendationRow {
        recommendation_id: row.get("recommendation_id"),
        policy_id: row.get("policy_id"),
        workspace_id: row.get("workspace_id"),
        text: row.get("text"),
        citation: row.get("citation"),
        origin: row.get("origin"),
        status: row.get("status"),
        created_at: row.get("created_at"),
        rule_draft: rule_draft.map(|j| j.0),
        approved_rule_id: row.get("approved_rule_id"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{mint_spk_ingestion_key, sha256_hex};
    use chrono::Duration;

    fn test_pg_dsn() -> String {
        for var in [
            "GATEWAY_TEST_DATABASE_URL",
            "AREX_TEST_DATABASE_URL",
            "AREX_DATABASE_URL",
            "DATABASE_URL",
        ] {
            if let Ok(val) = std::env::var(var) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    }

    #[tokio::test]
    async fn gateway_repo_migrates_existing_schema_without_database_create_privilege() {
        let dsn = test_pg_dsn();
        let options = parse_pg_connect_options(&dsn).unwrap();
        let admin = PgPoolOptions::new()
            .connect_with(options.clone())
            .await
            .unwrap();
        let role = format!("gateway_{}", Uuid::new_v4().simple());
        let schema = format!("{role}_schema");
        let password = Uuid::new_v4().simple().to_string();
        admin
            .execute(format!("CREATE ROLE {role} LOGIN PASSWORD '{password}'").as_str())
            .await
            .unwrap();
        admin
            .execute(format!("CREATE SCHEMA {schema} AUTHORIZATION {role}").as_str())
            .await
            .unwrap();
        let result = GatewayRepository::connect_and_migrate_with_options(
            options.username(&role).password(&password),
            &schema,
            1,
        )
        .await;
        let verification = match result {
            Ok(repo) => {
                let privileges = sqlx::query_as::<_, (bool, bool)>(
                    "SELECT has_database_privilege(current_database(), 'CREATE'), to_regclass('workspaces') IS NOT NULL",
                )
                .fetch_one(repo.pool())
                .await;
                repo.pool().close().await;
                privileges.map_err(anyhow::Error::from)
            }
            Err(error) => Err(error),
        };
        admin
            .execute(format!("DROP SCHEMA {schema} CASCADE").as_str())
            .await
            .unwrap();
        admin
            .execute(format!("DROP ROLE {role}").as_str())
            .await
            .unwrap();
        assert_eq!(
            verification.expect("connect to the existing schema"),
            (false, true)
        );
    }

    #[tokio::test]
    async fn gateway_repo_workspaces_keys_invites_and_tenant_isolation() {
        let dsn = test_pg_dsn();
        let suffix = Uuid::new_v4().simple().to_string();
        let schema = format!("gw_test_{}", &suffix[..12]);
        let repo = GatewayRepository::connect_and_migrate(&dsn, &schema, 4)
            .await
            .expect("connect gateway repo");

        let owner_id = Uuid::new_v4();
        let invitee_id = Uuid::new_v4();
        let ws_a = Uuid::new_v4();
        let ws_b = Uuid::new_v4();

        repo.create_workspace_with_owner(ws_a, "Alpha WS", owner_id)
            .await
            .expect("create ws_a");
        repo.create_workspace_with_owner(ws_b, "Beta WS", owner_id)
            .await
            .expect("create ws_b");

        let reader = Uuid::new_v4();
        for workspace in [ws_a, ws_b] {
            sqlx::query(
                "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES ($1,$2,'viewer')",
            )
            .bind(workspace)
            .bind(reader)
            .execute(repo.pool())
            .await
            .unwrap();
        }
        assert!(!repo.enable_review_access(ws_a, reader).await.unwrap());
        assert_eq!(
            repo.capture_role(ws_a, reader).await.unwrap().as_deref(),
            Some("viewer")
        );
        for _ in 0..2 {
            assert!(repo.enable_review_access(ws_a, owner_id).await.unwrap());
        }
        assert_eq!(
            repo.capture_role(ws_a, reader).await.unwrap().as_deref(),
            Some("report")
        );
        assert_eq!(
            repo.capture_role(ws_a, owner_id).await.unwrap().as_deref(),
            Some("owner")
        );
        assert_eq!(
            repo.capture_role(ws_b, reader).await.unwrap().as_deref(),
            Some("viewer")
        );
        sqlx::query("DELETE FROM workspace_members WHERE user_id = $1")
            .bind(reader)
            .execute(repo.pool())
            .await
            .unwrap();
        assert!(repo.capture_role(ws_a, reader).await.unwrap().is_none());

        let key_a = mint_spk_ingestion_key();
        let key_a_id = Uuid::new_v4();
        repo.insert_workspace_ingestion_key(
            ws_a,
            key_a_id,
            "Default",
            true,
            &sha256_hex(key_a.as_bytes()),
            &key_a[..16],
            Some("v1:enc"),
            Some(&owner_id.to_string()),
        )
        .await
        .expect("insert key_a");

        let resolved = repo
            .resolve_ingestion_key_by_hash(&sha256_hex(key_a.as_bytes()))
            .await
            .expect("resolve")
            .expect("present");
        assert_eq!(resolved.workspace_id, ws_a);
        assert_eq!(resolved.key_id, Some(key_a_id));

        // Cannot revoke sole key
        let solo_revoke = repo
            .revoke_workspace_ingestion_key_with_promotion(ws_a, key_a_id)
            .await
            .expect("sql ok");
        assert!(solo_revoke.is_err());

        // Add second key, rotate default, revoke second
        let key_a2 = mint_spk_ingestion_key();
        let key_a2_id = Uuid::new_v4();
        repo.insert_workspace_ingestion_key(
            ws_a,
            key_a2_id,
            "CI",
            false,
            &sha256_hex(key_a2.as_bytes()),
            &key_a2[..16],
            Some("v1:enc2"),
            Some(&owner_id.to_string()),
        )
        .await
        .expect("insert key_a2");

        let rotated = repo
            .rotate_workspace_ingestion_key(
                ws_a,
                key_a_id,
                Uuid::new_v4(),
                &sha256_hex(b"spk_rotated_placeholder_123456"),
                "spk_rotated_plac",
                Some("v1:rot"),
                Some(&owner_id.to_string()),
            )
            .await
            .expect("rotate ok")
            .expect("found");
        assert!(rotated.is_default);
        assert!(repo
            .resolve_ingestion_key_by_hash(&sha256_hex(key_a.as_bytes()))
            .await
            .expect("lookup old")
            .is_none());

        // Invites create -> resend -> accept -> idempotent re-accept
        let tok1 = sha256_hex(b"invite-token-1");
        let created = repo
            .create_or_resend_workspace_invite(
                ws_a,
                "Invitee@Example.com",
                "member",
                owner_id,
                &tok1,
                Utc::now() + Duration::days(7),
                false,
            )
            .await
            .expect("create invite");
        assert!(matches!(created, CreateInviteOutcome::Created { .. }));

        let tok2 = sha256_hex(b"invite-token-2");
        let resent = repo
            .create_or_resend_workspace_invite(
                ws_a,
                "invitee@example.com",
                "admin",
                owner_id,
                &tok2,
                Utc::now() + Duration::days(7),
                false,
            )
            .await
            .expect("resend invite");
        assert!(matches!(resent, CreateInviteOutcome::Resent { .. }));

        let mismatch = repo
            .accept_workspace_invite(&tok2, invitee_id, "wrong@example.com")
            .await
            .expect("mismatch call");
        assert!(matches!(mismatch, AcceptInviteOutcome::EmailMismatch));

        let accepted = repo
            .accept_workspace_invite(&tok2, invitee_id, "invitee@example.com")
            .await
            .expect("accept call");
        assert!(matches!(
            accepted,
            AcceptInviteOutcome::Accepted { ref role, workspace_id, .. }
            if workspace_id == ws_a && role == "admin"
        ));

        // Isolation: ws_b cannot see ws_a keys or invites
        assert!(repo
            .list_workspace_ingestion_keys(ws_b)
            .await
            .expect("ws_b keys")
            .is_empty());
        assert!(repo
            .list_pending_workspace_invites(ws_b)
            .await
            .expect("ws_b invites")
            .is_empty());

        let _ = repo.delete_workspace_cascade(ws_a).await;
        let _ = repo.delete_workspace_cascade(ws_b).await;
    }
}
