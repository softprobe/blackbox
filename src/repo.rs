//! PostgreSQL persistence for the 5-table Arex schema (`test_case`, `replay_plan`,
//! `replay_plan_item`, `compare_result`, `replay_policy`).
//!
//! Every query binds `workspace_id` (`UUID NOT NULL`) as `$1` so two workspaces
//! never collide or read each other's rows.

use crate::domain::{
    CompareResult, DiffStatus, FieldDiff, PolicyKind, ReplayItemStatus, ReplayPlan,
    ReplayPlanConfig, ReplayPlanItem, ReplayPlanStatus, ReplayPolicy, ServiceName, TestCase,
    TestCaseFilter, TestCasePayload, TestCaseSource, WorkspaceId,
};
use crate::pg_util::{parse_pg_connect_options, validate_pg_schema_ident};
use crate::sql;
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::postgres::{PgPoolOptions, PgRow};
use sqlx::types::Json;
use sqlx::{Executor, PgPool, Row};
use std::str::FromStr;
use uuid::Uuid;

pub const DEFAULT_AREX_SCHEMA: &str = "arex";

#[derive(Clone)]
pub struct ArexRepository {
    pool: PgPool,
    schema: String,
}

impl ArexRepository {
    /// Connect to PostgreSQL, initialize `schema`, set connection `search_path`, and run SQLx migrations.
    pub async fn connect_and_migrate(
        dsn: &str,
        schema: &str,
        max_connections: u32,
    ) -> Result<Self> {
        let schema = validate_pg_schema_ident(schema)?;
        let connect_opts = parse_pg_connect_options(dsn)?;

        let bootstrap_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(connect_opts.clone())
            .await
            .context("connect PostgreSQL bootstrap pool")?;
        let create_schema_sql = sql::CREATE_SCHEMA.replace("{{schema}}", &schema);
        bootstrap_pool
            .execute(create_schema_sql.as_str())
            .await
            .context("create Arex PostgreSQL schema")?;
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
            .context("connect Arex PostgreSQL pool")?;

        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .context("run Arex SQLx migrations")?;

        Ok(Self { pool, schema })
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn schema(&self) -> &str {
        &self.schema
    }

    pub async fn upsert_test_case(&self, input: &TestCase) -> Result<TestCase> {
        let row = sqlx::query(sql::UPSERT_TEST_CASE)
            .bind(input.workspace_id.as_uuid())
            .bind(&input.id)
            .bind(input.service_name.as_str())
            .bind(&input.operation_name)
            .bind(&input.title)
            .bind(&input.description)
            .bind(Json(&input.labels))
            .bind(&input.suite_name)
            .bind(input.source.as_str())
            .bind(&input.source_trace_id)
            .bind(&input.source_session_id)
            .bind(input.environment)
            .bind(&input.version)
            .bind(Json(&input.payload))
            .fetch_one(&self.pool)
            .await
            .context("upsert test_case")?;
        map_test_case(&row)
    }

    pub async fn get_test_case(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<Option<TestCase>> {
        let row = sqlx::query(sql::GET_TEST_CASE)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .context("get test_case")?;
        row.as_ref().map(map_test_case).transpose()
    }

    pub async fn list_test_cases(
        &self,
        workspace_id: WorkspaceId,
        filter: &TestCaseFilter,
    ) -> Result<Vec<TestCase>> {
        let limit = filter.limit.clamp(1, 1000) as i64;
        let labels_json: Option<Json<&Vec<String>>> = if filter.labels.is_empty() {
            None
        } else {
            Some(Json(&filter.labels))
        };
        let query_text = filter
            .query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let rows = sqlx::query(sql::LIST_TEST_CASES)
            .bind(workspace_id.as_uuid())
            .bind(filter.service_name.as_ref().map(ServiceName::as_str))
            .bind(filter.suite_name.as_deref())
            .bind(filter.operation_name.as_deref())
            .bind(filter.source.map(|s| s.as_str()))
            .bind(filter.source_trace_id.as_deref())
            .bind(labels_json)
            .bind(query_text)
            .bind(limit)
            .fetch_all(&self.pool)
            .await
            .context("list test_cases")?;
        rows.iter().map(map_test_case).collect()
    }

    pub async fn delete_test_case(&self, workspace_id: WorkspaceId, id: &str) -> Result<bool> {
        let done = sqlx::query(sql::DELETE_TEST_CASE)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .execute(&self.pool)
            .await
            .context("delete test_case")?;
        Ok(done.rows_affected() > 0)
    }

    pub async fn upsert_replay_plan(&self, plan: &ReplayPlan) -> Result<ReplayPlan> {
        let row = sqlx::query(sql::UPSERT_REPLAY_PLAN)
            .bind(plan.workspace_id.as_uuid())
            .bind(&plan.id)
            .bind(plan.service_name.as_str())
            .bind(plan.status.as_str())
            .bind(&plan.target_endpoint)
            .bind(Json(&plan.config))
            .fetch_one(&self.pool)
            .await
            .context("upsert replay_plan")?;
        map_replay_plan(&row)
    }

    pub async fn update_replay_plan_status(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
        status: ReplayPlanStatus,
    ) -> Result<Option<ReplayPlan>> {
        let row = sqlx::query(sql::UPDATE_REPLAY_PLAN_STATUS)
            .bind(workspace_id.as_uuid())
            .bind(plan_id)
            .bind(status.as_str())
            .fetch_optional(&self.pool)
            .await
            .context("update replay_plan status")?;
        row.as_ref().map(map_replay_plan).transpose()
    }

    pub async fn get_replay_plan(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<Option<ReplayPlan>> {
        let row = sqlx::query(sql::GET_REPLAY_PLAN)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .context("get replay_plan")?;
        row.as_ref().map(map_replay_plan).transpose()
    }

    pub async fn list_replay_plans(
        &self,
        workspace_id: WorkspaceId,
        service_name: Option<&ServiceName>,
        limit: usize,
    ) -> Result<Vec<ReplayPlan>> {
        let rows = sqlx::query(sql::LIST_REPLAY_PLANS)
            .bind(workspace_id.as_uuid())
            .bind(service_name.map(ServiceName::as_str))
            .bind(limit.clamp(1, 500) as i64)
            .fetch_all(&self.pool)
            .await
            .context("list replay_plans")?;
        rows.iter().map(map_replay_plan).collect()
    }

    pub async fn upsert_replay_plan_item(&self, item: &ReplayPlanItem) -> Result<ReplayPlanItem> {
        let row = sqlx::query(sql::UPSERT_REPLAY_PLAN_ITEM)
            .bind(item.workspace_id.as_uuid())
            .bind(&item.id)
            .bind(&item.plan_id)
            .bind(&item.case_id)
            .bind(item.status.as_str())
            .bind(&item.replay_trace_id)
            .bind(&item.error_message)
            .fetch_one(&self.pool)
            .await
            .context("upsert replay_plan_item")?;
        map_replay_plan_item(&row)
    }

    pub async fn list_replay_plan_items(
        &self,
        workspace_id: WorkspaceId,
        plan_id: &str,
    ) -> Result<Vec<ReplayPlanItem>> {
        let rows = sqlx::query(sql::LIST_REPLAY_PLAN_ITEMS)
            .bind(workspace_id.as_uuid())
            .bind(plan_id)
            .fetch_all(&self.pool)
            .await
            .context("list replay_plan_items")?;
        rows.iter().map(map_replay_plan_item).collect()
    }

    pub async fn insert_compare_result(&self, result: &CompareResult) -> Result<CompareResult> {
        let row = sqlx::query(sql::INSERT_COMPARE_RESULT)
            .bind(result.workspace_id.as_uuid())
            .bind(&result.id)
            .bind(&result.plan_id)
            .bind(&result.item_id)
            .bind(&result.case_id)
            .bind(result.diff_status.as_str())
            .bind(Json(&result.diffs))
            .fetch_one(&self.pool)
            .await
            .context("insert compare_result")?;
        map_compare_result(&row)
    }

    pub async fn list_compare_results(
        &self,
        workspace_id: WorkspaceId,
        plan_id: Option<&str>,
        case_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CompareResult>> {
        let rows = sqlx::query(sql::LIST_COMPARE_RESULTS)
            .bind(workspace_id.as_uuid())
            .bind(plan_id)
            .bind(case_id)
            .bind(limit.clamp(1, 1000) as i64)
            .fetch_all(&self.pool)
            .await
            .context("list compare_results")?;
        rows.iter().map(map_compare_result).collect()
    }

    pub async fn upsert_replay_policy(&self, policy: &ReplayPolicy) -> Result<ReplayPolicy> {
        let row = sqlx::query(sql::UPSERT_REPLAY_POLICY)
            .bind(policy.workspace_id.as_uuid())
            .bind(&policy.id)
            .bind(policy.service_name.as_str())
            .bind(policy.kind.as_str())
            .bind(&policy.operation_name)
            .bind(Json(&policy.payload))
            .fetch_one(&self.pool)
            .await
            .context("upsert replay_policy")?;
        map_replay_policy(&row)
    }

    pub async fn list_replay_policies(
        &self,
        workspace_id: WorkspaceId,
        service_name: Option<&ServiceName>,
        kind: Option<PolicyKind>,
    ) -> Result<Vec<ReplayPolicy>> {
        let rows = sqlx::query(sql::LIST_REPLAY_POLICIES)
            .bind(workspace_id.as_uuid())
            .bind(service_name.map(ServiceName::as_str))
            .bind(kind.map(|k| k.as_str()))
            .fetch_all(&self.pool)
            .await
            .context("list replay_policies")?;
        rows.iter().map(map_replay_policy).collect()
    }

    pub async fn delete_replay_policy(&self, workspace_id: WorkspaceId, id: &str) -> Result<bool> {
        let done = sqlx::query(sql::DELETE_REPLAY_POLICY)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .execute(&self.pool)
            .await
            .context("delete replay_policy")?;
        Ok(done.rows_affected() > 0)
    }
}

fn map_test_case(row: &PgRow) -> Result<TestCase> {
    let workspace_uuid: Uuid = row.try_get("workspace_id")?;
    let service_raw: String = row.try_get("service_name")?;
    let source_raw: String = row.try_get("source")?;
    let labels: Json<Vec<String>> = row.try_get("labels")?;
    let payload: Json<TestCasePayload> = row.try_get("payload")?;
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at")?;

    Ok(TestCase {
        workspace_id: WorkspaceId::from_uuid(workspace_uuid),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(service_raw).map_err(|e| anyhow!(e))?,
        operation_name: row.try_get("operation_name")?,
        title: row.try_get("title")?,
        description: row.try_get("description")?,
        labels: labels.0,
        suite_name: row.try_get("suite_name")?,
        source: TestCaseSource::from_str(&source_raw).map_err(|e| anyhow!(e))?,
        source_trace_id: row.try_get("source_trace_id")?,
        source_session_id: row.try_get("source_session_id")?,
        environment: row.try_get("environment")?,
        version: row.try_get("version")?,
        payload: payload.0,
        created_at,
        updated_at,
    })
}

fn map_replay_plan(row: &PgRow) -> Result<ReplayPlan> {
    let workspace_uuid: Uuid = row.try_get("workspace_id")?;
    let service_raw: String = row.try_get("service_name")?;
    let status_raw: String = row.try_get("status")?;
    let config: Json<ReplayPlanConfig> = row.try_get("config")?;
    Ok(ReplayPlan {
        workspace_id: WorkspaceId::from_uuid(workspace_uuid),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(service_raw).map_err(|e| anyhow!(e))?,
        status: ReplayPlanStatus::from_str(&status_raw).map_err(|e| anyhow!(e))?,
        target_endpoint: row.try_get("target_endpoint")?,
        config: config.0,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_replay_plan_item(row: &PgRow) -> Result<ReplayPlanItem> {
    let workspace_uuid: Uuid = row.try_get("workspace_id")?;
    let status_raw: String = row.try_get("status")?;
    Ok(ReplayPlanItem {
        workspace_id: WorkspaceId::from_uuid(workspace_uuid),
        id: row.try_get("id")?,
        plan_id: row.try_get("plan_id")?,
        case_id: row.try_get("case_id")?,
        status: ReplayItemStatus::from_str(&status_raw).map_err(|e| anyhow!(e))?,
        replay_trace_id: row.try_get("replay_trace_id")?,
        error_message: row.try_get("error_message")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_compare_result(row: &PgRow) -> Result<CompareResult> {
    let workspace_uuid: Uuid = row.try_get("workspace_id")?;
    let status_raw: String = row.try_get("diff_status")?;
    let diffs: Json<Vec<FieldDiff>> = row.try_get("diffs")?;
    Ok(CompareResult {
        workspace_id: WorkspaceId::from_uuid(workspace_uuid),
        id: row.try_get("id")?,
        plan_id: row.try_get("plan_id")?,
        item_id: row.try_get("item_id")?,
        case_id: row.try_get("case_id")?,
        diff_status: DiffStatus::from_str(&status_raw).map_err(|e| anyhow!(e))?,
        diffs: diffs.0,
        created_at: row.try_get("created_at")?,
    })
}

fn map_replay_policy(row: &PgRow) -> Result<ReplayPolicy> {
    let workspace_uuid: Uuid = row.try_get("workspace_id")?;
    let service_raw: String = row.try_get("service_name")?;
    let kind_raw: String = row.try_get("kind")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(ReplayPolicy {
        workspace_id: WorkspaceId::from_uuid(workspace_uuid),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(service_raw).map_err(|e| anyhow!(e))?,
        kind: PolicyKind::from_str(&kind_raw).map_err(|e| anyhow!(e))?,
        operation_name: row.try_get("operation_name")?,
        payload: payload.0,
        updated_at: row.try_get("updated_at")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_thelake_kv_metadata_path_and_urls() {
        let kv = "host=127.0.0.1 port=5432 user=ducklake password='secret value' dbname=ducklake sslmode=disable";
        let opts = parse_pg_connect_options(kv).expect("kv dsn");
        assert_eq!(opts.get_host(), "127.0.0.1");
        assert_eq!(opts.get_port(), 5432);
        assert_eq!(opts.get_username(), "ducklake");
        assert_eq!(opts.get_database(), Some("ducklake"));

        let url = "postgres://ducklake:ducklake@localhost:5432/ducklake?sslmode=disable";
        let url_opts = parse_pg_connect_options(url).expect("url dsn");
        assert_eq!(url_opts.get_host(), "localhost");
        assert_eq!(url_opts.get_database(), Some("ducklake"));
    }

    #[test]
    fn rejects_unsafe_pg_schema_identifiers() {
        assert!(validate_pg_schema_ident("arex").is_ok());
        assert!(validate_pg_schema_ident("arex_test_01").is_ok());
        assert!(validate_pg_schema_ident("").is_err());
        assert!(validate_pg_schema_ident("Arex").is_err());
        assert!(validate_pg_schema_ident("arex; DROP SCHEMA public").is_err());
        assert!(validate_pg_schema_ident("1bad").is_err());
    }
}
