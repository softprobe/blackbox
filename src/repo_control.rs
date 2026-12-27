//! PostgreSQL repository methods for control-plane registry, agent instances,
//! versioned config items, pinned mockers, replay audit events, and unified v1 test cases.

pub(crate) mod recording;

use crate::domain::{ServiceName, WorkspaceId};
use crate::repo::ArexRepository;
use crate::sql;
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::types::Json;
use sqlx::Row;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRegistryRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub display_name: String,
    pub status: i32,
    pub metadata: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstanceRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub host: String,
    pub agent_version: Option<String>,
    pub agent_status: String,
    pub health_state: i32,
    pub tags: Value,
    pub extend_field: Value,
    pub filter_stats: Value,
    pub mq_drivers: Value,
    #[serde(skip)]
    pub(crate) replay_principal: Option<String>,
    pub last_heartbeat: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlConfigRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub kind: String,
    pub service_name: Option<String>,
    pub item_key: Option<String>,
    pub version: i64,
    pub payload: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedMockerRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub provider: String,
    pub service_name: ServiceName,
    pub category: String,
    pub trace_id: String,
    pub operation_name: String,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub creation_time: i64,
    pub tags: Value,
    pub payload: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct PinnedMockerQuery {
    pub provider: Option<String>,
    pub service_name: Option<String>,
    pub category: Option<String>,
    pub trace_id: Option<String>,
    pub operation_name: Option<String>,
    pub begin_time: Option<i64>,
    pub end_time: Option<i64>,
    pub limit: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollingCaseIndexRecord {
    pub workspace_id: WorkspaceId,
    pub record_id: String,
    pub service_name: ServiceName,
    pub trace_id: String,
    pub span_id: Option<String>,
    pub session_id: Option<String>,
    pub category: String,
    pub operation_name: String,
    pub record_environment: i32,
    pub record_version: Option<String>,
    pub creation_time: i64,
    pub end_time: i64,
    pub expiration_time: Option<i64>,
    pub tags: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct RollingCaseQuery {
    pub service_name: Option<String>,
    pub category: Option<String>,
    pub trace_id: Option<String>,
    pub case_ids: Option<Vec<String>>,
    pub operation_name: Option<String>,
    pub begin_time: Option<i64>,
    pub end_time: Option<i64>,
    pub tags: Option<Value>,
    pub now_ms: i64,
    pub limit: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayAuditEventRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub kind: String,
    pub service_name: Option<String>,
    pub replay_id: Option<String>,
    pub trace_id: Option<String>,
    pub payload: Value,
    pub recorded_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseDocumentRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub suite_path: Option<String>,
    pub kind: String,
    pub origin: Option<String>,
    pub parent_case_id: Option<String>,
    pub status: String,
    pub priority: Option<String>,
    pub title: String,
    pub description_md: String,
    pub tags: Vec<String>,
    pub payload: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseLinkRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub case_id: String,
    pub relation: String,
    pub provider: String,
    pub external_id: String,
    pub url: Option<String>,
    pub title: Option<String>,
    pub status: Option<String>,
    pub created_from_run_id: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRunResultRecord {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub run_id: String,
    pub service_name: ServiceName,
    pub case_id: String,
    pub replay_id: Option<String>,
    pub kind: String,
    pub status: String,
    pub passed: bool,
    pub failure_category: String,
    pub git_sha: Option<String>,
    pub duration_ms: i64,
    pub payload: Value,
    pub executed_at: DateTime<Utc>,
}

impl ArexRepository {
    pub async fn ping_database(&self, workspace_id: WorkspaceId) -> Result<bool> {
        let row = sqlx::query(sql::PING_DATABASE)
            .bind(workspace_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .context("ping arex PostgreSQL pool")?;
        Ok(row.is_some())
    }

    pub async fn upsert_service_registry(
        &self,
        workspace_id: WorkspaceId,
        service_name: &ServiceName,
        display_name: &str,
        status: i32,
        metadata: &Value,
    ) -> Result<ServiceRegistryRecord> {
        let row = sqlx::query(sql::UPSERT_SERVICE_REGISTRY)
            .bind(workspace_id.as_uuid())
            .bind(service_name.as_str())
            .bind(service_name.as_str())
            .bind(display_name)
            .bind(status)
            .bind(Json(metadata))
            .fetch_one(self.pool())
            .await
            .context("upsert service_registry")?;
        map_service_registry(&row)
    }

    pub async fn get_service_registry(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<Option<ServiceRegistryRecord>> {
        let row = sqlx::query(sql::GET_SERVICE_REGISTRY)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .fetch_optional(self.pool())
            .await
            .context("get service_registry")?;
        row.as_ref().map(map_service_registry).transpose()
    }

    pub async fn list_service_registry(
        &self,
        workspace_id: WorkspaceId,
    ) -> Result<Vec<ServiceRegistryRecord>> {
        let rows = sqlx::query(sql::LIST_SERVICE_REGISTRY)
            .bind(workspace_id.as_uuid())
            .fetch_all(self.pool())
            .await
            .context("list service_registry")?;
        rows.iter().map(map_service_registry).collect()
    }

    pub async fn delete_service_registry(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<bool> {
        let done = sqlx::query(sql::DELETE_SERVICE_REGISTRY)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .execute(self.pool())
            .await
            .context("delete service_registry")?;
        Ok(done.rows_affected() > 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_agent_instance(
        &self,
        workspace_id: WorkspaceId,
        service_name: &ServiceName,
        host: &str,
        agent_version: Option<&str>,
        agent_status: &str,
        health_state: i32,
        tags: &Value,
        extend_field: &Value,
        filter_stats: &Value,
        mq_drivers: &Value,
        replay_principal: &str,
    ) -> Result<AgentInstanceRecord> {
        let id = format!("{}@{}", service_name.as_str(), host.trim());
        let row = sqlx::query(sql::UPSERT_AGENT_INSTANCE)
            .bind(workspace_id.as_uuid())
            .bind(&id)
            .bind(service_name.as_str())
            .bind(host.trim())
            .bind(agent_version)
            .bind(agent_status)
            .bind(health_state)
            .bind(Json(tags))
            .bind(Json(extend_field))
            .bind(Json(filter_stats))
            .bind(Json(mq_drivers))
            .bind(replay_principal)
            .fetch_one(self.pool())
            .await
            .context("upsert agent_instance")?;
        map_agent_instance(&row)
    }

    pub async fn list_agent_instances(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
    ) -> Result<Vec<AgentInstanceRecord>> {
        let rows = sqlx::query(sql::LIST_AGENT_INSTANCES)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .fetch_all(self.pool())
            .await
            .context("list agent_instances")?;
        rows.iter().map(map_agent_instance).collect()
    }

    pub async fn delete_agent_instances(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        host: Option<&str>,
    ) -> Result<u64> {
        let done = sqlx::query(sql::DELETE_AGENT_INSTANCES)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(host)
            .execute(self.pool())
            .await
            .context("delete agent_instances")?;
        Ok(done.rows_affected())
    }

    pub async fn upsert_control_config(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
        kind: &str,
        service_name: Option<&str>,
        item_key: Option<&str>,
        payload: &Value,
    ) -> Result<ControlConfigRecord> {
        let row = sqlx::query(sql::UPSERT_CONTROL_CONFIG)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .bind(kind)
            .bind(service_name)
            .bind(item_key)
            .bind(Json(payload))
            .fetch_one(self.pool())
            .await
            .context("upsert control_config")?;
        map_control_config(&row)
    }

    pub async fn get_control_config(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<Option<ControlConfigRecord>> {
        let row = sqlx::query(sql::GET_CONTROL_CONFIG)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .fetch_optional(self.pool())
            .await
            .context("get control_config")?;
        row.as_ref().map(map_control_config).transpose()
    }

    pub async fn list_control_configs(
        &self,
        workspace_id: WorkspaceId,
        kind: &str,
        service_name: Option<&str>,
    ) -> Result<Vec<ControlConfigRecord>> {
        let rows = sqlx::query(sql::LIST_CONTROL_CONFIGS)
            .bind(workspace_id.as_uuid())
            .bind(kind)
            .bind(service_name)
            .fetch_all(self.pool())
            .await
            .context("list control_configs")?;
        rows.iter().map(map_control_config).collect()
    }

    pub async fn delete_control_configs(
        &self,
        workspace_id: WorkspaceId,
        id: Option<&str>,
        service_name: Option<&str>,
    ) -> Result<u64> {
        let done = sqlx::query(sql::DELETE_CONTROL_CONFIGS)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .bind(service_name)
            .execute(self.pool())
            .await
            .context("delete control_configs")?;
        Ok(done.rows_affected())
    }

    pub async fn upsert_pinned_mocker(
        &self,
        input: &PinnedMockerRecord,
    ) -> Result<PinnedMockerRecord> {
        let service = input.service_name.as_str();
        let mut tx = self
            .lock_recording(input.workspace_id, service, &input.trace_id)
            .await?;
        let segment = input.payload["segmentId"]
            .as_str()
            .or(input.span_id.as_deref())
            .unwrap_or("");
        if recording::is_invalid(
            &mut tx,
            input.workspace_id,
            service,
            &input.trace_id,
            segment,
        )
        .await?
        {
            anyhow::bail!("recording invalidated");
        }
        let saved = Self::put_pin(&mut tx, input).await?;
        tx.commit().await?;
        Ok(saved)
    }

    async fn put_pin(
        conn: &mut sqlx::PgConnection,
        input: &PinnedMockerRecord,
    ) -> Result<PinnedMockerRecord> {
        let row = sqlx::query(sql::UPSERT_PINNED_MOCKER)
            .bind(input.workspace_id.as_uuid())
            .bind(&input.id)
            .bind(&input.provider)
            .bind(input.service_name.as_str())
            .bind(&input.category)
            .bind(&input.trace_id)
            .bind(&input.operation_name)
            .bind(&input.span_id)
            .bind(&input.parent_span_id)
            .bind(input.creation_time)
            .bind(Json(&input.tags))
            .bind(Json(&input.payload))
            .fetch_one(conn)
            .await
            .context("upsert pinned_mocker")?;
        map_pinned_mocker(&row)
    }

    pub async fn list_pinned_mockers(
        &self,
        workspace_id: WorkspaceId,
        query: &PinnedMockerQuery,
    ) -> Result<Vec<PinnedMockerRecord>> {
        let limit = query.limit.clamp(1, 5000) as i64;
        let rows = sqlx::query(sql::LIST_PINNED_MOCKERS)
            .bind(workspace_id.as_uuid())
            .bind(query.provider.as_deref())
            .bind(query.service_name.as_deref())
            .bind(query.category.as_deref())
            .bind(query.trace_id.as_deref())
            .bind(query.operation_name.as_deref())
            .bind(query.begin_time)
            .bind(query.end_time)
            .bind(limit)
            .fetch_all(self.pool())
            .await
            .context("list pinned_mockers")?;
        rows.iter().map(map_pinned_mocker).collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_pinned_mocker_tags(
        &self,
        workspace_id: WorkspaceId,
        provider: &str,
        category: &str,
        trace_id: &str,
        tags: &Value,
        span_id: Option<&str>,
        service_name: Option<&str>,
    ) -> Result<u64> {
        let done = sqlx::query(sql::UPDATE_PINNED_MOCKER_TAGS)
            .bind(workspace_id.as_uuid())
            .bind(provider)
            .bind(category)
            .bind(trace_id)
            .bind(Json(tags))
            .bind(span_id)
            .bind(service_name)
            .execute(self.pool())
            .await
            .context("update pinned_mocker tags")?;
        Ok(done.rows_affected())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn delete_pinned_mockers(
        &self,
        workspace_id: WorkspaceId,
        provider: Option<&str>,
        service_name: Option<&str>,
        category: Option<&str>,
        trace_id: Option<&str>,
        id: Option<&str>,
        operation_name: Option<&str>,
    ) -> Result<u64> {
        let done = sqlx::query(sql::DELETE_PINNED_MOCKERS)
            .bind(workspace_id.as_uuid())
            .bind(provider)
            .bind(service_name)
            .bind(category)
            .bind(trace_id)
            .bind(id)
            .bind(operation_name)
            .execute(self.pool())
            .await
            .context("delete pinned_mockers")?;
        Ok(done.rows_affected())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn insert_replay_audit_event(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
        kind: &str,
        service_name: Option<&str>,
        replay_id: Option<&str>,
        trace_id: Option<&str>,
        payload: &Value,
    ) -> Result<ReplayAuditEventRecord> {
        let row = sqlx::query(sql::INSERT_REPLAY_AUDIT_EVENT)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .bind(kind)
            .bind(service_name)
            .bind(replay_id)
            .bind(trace_id)
            .bind(Json(payload))
            .fetch_one(self.pool())
            .await
            .context("insert replay_audit_event")?;
        map_replay_audit_event(&row)
    }

    pub async fn list_replay_audit_events(
        &self,
        workspace_id: WorkspaceId,
        kind: &str,
        replay_id: Option<&str>,
        service_name: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ReplayAuditEventRecord>> {
        let rows = sqlx::query(sql::LIST_REPLAY_AUDIT_EVENTS)
            .bind(workspace_id.as_uuid())
            .bind(kind)
            .bind(replay_id)
            .bind(service_name)
            .bind(limit.clamp(1, 5000) as i64)
            .fetch_all(self.pool())
            .await
            .context("list replay_audit_events")?;
        rows.iter().map(map_replay_audit_event).collect()
    }

    pub async fn upsert_test_case_document(
        &self,
        doc: &TestCaseDocumentRecord,
    ) -> Result<TestCaseDocumentRecord> {
        let row = sqlx::query(sql::UPSERT_TEST_CASE_DOCUMENT)
            .bind(doc.workspace_id.as_uuid())
            .bind(&doc.id)
            .bind(doc.service_name.as_str())
            .bind(&doc.suite_path)
            .bind(&doc.kind)
            .bind(&doc.origin)
            .bind(&doc.parent_case_id)
            .bind(&doc.status)
            .bind(&doc.priority)
            .bind(&doc.title)
            .bind(&doc.description_md)
            .bind(Json(&doc.tags))
            .bind(Json(&doc.payload))
            .fetch_one(self.pool())
            .await
            .context("upsert test_case_document")?;
        map_test_case_document(&row)
    }

    pub async fn get_test_case_document(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
        service_name: Option<&str>,
    ) -> Result<Option<TestCaseDocumentRecord>> {
        let row = sqlx::query(sql::GET_TEST_CASE_DOCUMENT)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .bind(service_name)
            .fetch_optional(self.pool())
            .await
            .context("get test_case_document")?;
        row.as_ref().map(map_test_case_document).transpose()
    }

    pub async fn list_test_case_documents(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        suite_path: Option<&str>,
        kind: Option<&str>,
        status: Option<&str>,
        tags: &[String],
    ) -> Result<Vec<TestCaseDocumentRecord>> {
        let tags_json = if tags.is_empty() {
            None
        } else {
            Some(Json(tags))
        };
        let rows = sqlx::query(sql::LIST_TEST_CASE_DOCUMENTS)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(suite_path)
            .bind(kind)
            .bind(status)
            .bind(tags_json)
            .fetch_all(self.pool())
            .await
            .context("list test_case_documents")?;
        rows.iter().map(map_test_case_document).collect()
    }

    pub async fn delete_test_case_document(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        id: &str,
    ) -> Result<bool> {
        let done = sqlx::query(sql::DELETE_TEST_CASE_DOCUMENT)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(id)
            .execute(self.pool())
            .await
            .context("delete test_case_document")?;
        Ok(done.rows_affected() > 0)
    }

    pub async fn replace_test_case_links(
        &self,
        workspace_id: WorkspaceId,
        service_name: &ServiceName,
        case_id: &str,
        relation_filter: Option<&str>,
        links: &[TestCaseLinkRecord],
    ) -> Result<()> {
        sqlx::query(sql::DELETE_TEST_CASE_LINKS_FOR_CASE)
            .bind(workspace_id.as_uuid())
            .bind(service_name.as_str())
            .bind(case_id)
            .bind(relation_filter)
            .execute(self.pool())
            .await
            .context("delete test_case_links for case")?;

        for link in links {
            sqlx::query(sql::UPSERT_TEST_CASE_LINK)
                .bind(workspace_id.as_uuid())
                .bind(&link.id)
                .bind(service_name.as_str())
                .bind(&link.case_id)
                .bind(&link.relation)
                .bind(&link.provider)
                .bind(&link.external_id)
                .bind(&link.url)
                .bind(&link.title)
                .bind(&link.status)
                .bind(&link.created_from_run_id)
                .execute(self.pool())
                .await
                .context("upsert test_case_link")?;
        }
        Ok(())
    }

    pub async fn upsert_test_case_link(
        &self,
        link: &TestCaseLinkRecord,
    ) -> Result<TestCaseLinkRecord> {
        let row = sqlx::query(sql::UPSERT_TEST_CASE_LINK)
            .bind(link.workspace_id.as_uuid())
            .bind(&link.id)
            .bind(link.service_name.as_str())
            .bind(&link.case_id)
            .bind(&link.relation)
            .bind(&link.provider)
            .bind(&link.external_id)
            .bind(&link.url)
            .bind(&link.title)
            .bind(&link.status)
            .bind(&link.created_from_run_id)
            .fetch_one(self.pool())
            .await
            .context("upsert test_case_link")?;
        map_test_case_link(&row)
    }

    pub async fn list_test_case_links(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        relation: Option<&str>,
        provider: Option<&str>,
    ) -> Result<Vec<TestCaseLinkRecord>> {
        let rows = sqlx::query(sql::LIST_TEST_CASE_LINKS)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(relation)
            .bind(provider)
            .fetch_all(self.pool())
            .await
            .context("list test_case_links")?;
        rows.iter().map(map_test_case_link).collect()
    }

    pub async fn insert_test_run_result(
        &self,
        rec: &TestRunResultRecord,
    ) -> Result<TestRunResultRecord> {
        let row = sqlx::query(sql::INSERT_TEST_RUN_RESULT)
            .bind(rec.workspace_id.as_uuid())
            .bind(&rec.id)
            .bind(&rec.run_id)
            .bind(rec.service_name.as_str())
            .bind(&rec.case_id)
            .bind(&rec.replay_id)
            .bind(&rec.kind)
            .bind(&rec.status)
            .bind(rec.passed)
            .bind(&rec.failure_category)
            .bind(&rec.git_sha)
            .bind(rec.duration_ms)
            .bind(Json(&rec.payload))
            .fetch_one(self.pool())
            .await
            .context("insert test_run_result")?;
        map_test_run_result(&row)
    }

    pub async fn get_test_run_result(
        &self,
        workspace_id: WorkspaceId,
        id: &str,
    ) -> Result<Option<TestRunResultRecord>> {
        let row = sqlx::query(sql::GET_TEST_RUN_RESULT)
            .bind(workspace_id.as_uuid())
            .bind(id)
            .fetch_optional(self.pool())
            .await
            .context("get test_run_result")?;
        row.as_ref().map(map_test_run_result).transpose()
    }

    pub async fn list_test_run_results_by_run(
        &self,
        workspace_id: WorkspaceId,
        run_id: &str,
    ) -> Result<Vec<TestRunResultRecord>> {
        let rows = sqlx::query(sql::LIST_TEST_RUN_RESULTS_BY_RUN)
            .bind(workspace_id.as_uuid())
            .bind(run_id)
            .fetch_all(self.pool())
            .await
            .context("list test_run_results by run")?;
        rows.iter().map(map_test_run_result).collect()
    }

    pub async fn list_latest_test_run_results_by_service(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
    ) -> Result<Vec<TestRunResultRecord>> {
        let rows = sqlx::query(sql::LIST_LATEST_TEST_RUN_RESULTS_BY_SERVICE)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .fetch_all(self.pool())
            .await
            .context("list latest test_run_results by service")?;
        rows.iter().map(map_test_run_result).collect()
    }
}

fn map_service_registry(row: &PgRow) -> Result<ServiceRegistryRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let meta: Json<Value> = row.try_get("metadata")?;
    Ok(ServiceRegistryRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        display_name: row.try_get("display_name")?,
        status: row.try_get("status")?,
        metadata: meta.0,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_agent_instance(row: &PgRow) -> Result<AgentInstanceRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let tags: Json<Value> = row.try_get("tags")?;
    let ext: Json<Value> = row.try_get("extend_field")?;
    let fs: Json<Value> = row.try_get("filter_stats")?;
    let mq: Json<Value> = row.try_get("mq_drivers")?;
    Ok(AgentInstanceRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        host: row.try_get("host")?,
        agent_version: row.try_get("agent_version")?,
        agent_status: row.try_get("agent_status")?,
        health_state: row.try_get("health_state")?,
        tags: tags.0,
        extend_field: ext.0,
        filter_stats: fs.0,
        mq_drivers: mq.0,
        replay_principal: row.try_get("replay_principal")?,
        last_heartbeat: row.try_get("last_heartbeat")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_control_config(row: &PgRow) -> Result<ControlConfigRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(ControlConfigRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        kind: row.try_get("kind")?,
        service_name: row.try_get("service_name")?,
        item_key: row.try_get("item_key")?,
        version: row.try_get("version")?,
        payload: payload.0,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_pinned_mocker(row: &PgRow) -> Result<PinnedMockerRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let tags: Json<Value> = row.try_get("tags")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(PinnedMockerRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        provider: row.try_get("provider")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        category: row.try_get("category")?,
        trace_id: row.try_get("trace_id")?,
        operation_name: row.try_get("operation_name")?,
        span_id: row.try_get("span_id")?,
        parent_span_id: row.try_get("parent_span_id")?,
        creation_time: row.try_get("creation_time")?,
        tags: tags.0,
        payload: payload.0,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_replay_audit_event(row: &PgRow) -> Result<ReplayAuditEventRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(ReplayAuditEventRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        kind: row.try_get("kind")?,
        service_name: row.try_get("service_name")?,
        replay_id: row.try_get("replay_id")?,
        trace_id: row.try_get("trace_id")?,
        payload: payload.0,
        recorded_at: row.try_get("recorded_at")?,
    })
}

fn map_test_case_document(row: &PgRow) -> Result<TestCaseDocumentRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let tags: Json<Vec<String>> = row.try_get("tags")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(TestCaseDocumentRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        suite_path: row.try_get("suite_path")?,
        kind: row.try_get("kind")?,
        origin: row.try_get("origin")?,
        parent_case_id: row.try_get("parent_case_id")?,
        status: row.try_get("status")?,
        priority: row.try_get("priority")?,
        title: row.try_get("title")?,
        description_md: row.try_get("description_md")?,
        tags: tags.0,
        payload: payload.0,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_test_case_link(row: &PgRow) -> Result<TestCaseLinkRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    Ok(TestCaseLinkRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        case_id: row.try_get("case_id")?,
        relation: row.try_get("relation")?,
        provider: row.try_get("provider")?,
        external_id: row.try_get("external_id")?,
        url: row.try_get("url")?,
        title: row.try_get("title")?,
        status: row.try_get("status")?,
        created_from_run_id: row.try_get("created_from_run_id")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn map_test_run_result(row: &PgRow) -> Result<TestRunResultRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let payload: Json<Value> = row.try_get("payload")?;
    Ok(TestRunResultRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        id: row.try_get("id")?,
        run_id: row.try_get("run_id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        case_id: row.try_get("case_id")?,
        replay_id: row.try_get("replay_id")?,
        kind: row.try_get("kind")?,
        status: row.try_get("status")?,
        passed: row.try_get("passed")?,
        failure_category: row.try_get("failure_category")?,
        git_sha: row.try_get("git_sha")?,
        duration_ms: row.try_get("duration_ms")?,
        payload: payload.0,
        executed_at: row.try_get("executed_at")?,
    })
}

fn map_rolling_case_index(row: &PgRow) -> Result<RollingCaseIndexRecord> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let svc: String = row.try_get("service_name")?;
    let tags: Json<Value> = row.try_get("tags")?;
    Ok(RollingCaseIndexRecord {
        workspace_id: WorkspaceId::from_uuid(ws),
        record_id: row.try_get("record_id")?,
        service_name: ServiceName::parse(svc).map_err(|e| anyhow!(e))?,
        trace_id: row.try_get("trace_id")?,
        span_id: row.try_get("span_id")?,
        session_id: row.try_get("session_id")?,
        category: row.try_get("category")?,
        operation_name: row.try_get("operation_name")?,
        record_environment: row.try_get("record_environment")?,
        record_version: row.try_get("record_version")?,
        creation_time: row.try_get("creation_time")?,
        end_time: row.try_get("end_time")?,
        expiration_time: row.try_get("expiration_time")?,
        tags: tags.0,
        updated_at: row.try_get("updated_at")?,
    })
}

impl ArexRepository {
    async fn put_rolling_entry(
        conn: &mut sqlx::PgConnection,
        rec: &RollingCaseIndexRecord,
        segment: &str,
    ) -> Result<RollingCaseIndexRecord> {
        let row = sqlx::query(sql::UPSERT_ROLLING_CASE_INDEX)
            .bind(rec.workspace_id.as_uuid())
            .bind(&rec.record_id)
            .bind(rec.service_name.as_str())
            .bind(&rec.trace_id)
            .bind(&rec.span_id)
            .bind(&rec.session_id)
            .bind(&rec.category)
            .bind(&rec.operation_name)
            .bind(rec.record_environment)
            .bind(&rec.record_version)
            .bind(rec.creation_time)
            .bind(rec.end_time)
            .bind(rec.expiration_time)
            .bind(Json(&rec.tags))
            .bind(segment)
            .fetch_one(conn)
            .await
            .context("upsert rolling_case_index")?;
        map_rolling_case_index(&row)
    }

    pub async fn list_rolling_case_index(
        &self,
        workspace_id: WorkspaceId,
        q: &RollingCaseQuery,
    ) -> Result<Vec<RollingCaseIndexRecord>> {
        let now_ms = if q.now_ms > 0 {
            q.now_ms
        } else {
            Utc::now().timestamp_millis()
        };
        let tags_filter = q
            .tags
            .as_ref()
            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
            .map(Json);
        let rows = sqlx::query(sql::LIST_ROLLING_CASE_INDEX)
            .bind(workspace_id.as_uuid())
            .bind(&q.service_name)
            .bind(&q.category)
            .bind(&q.trace_id)
            .bind(&q.operation_name)
            .bind(q.begin_time)
            .bind(q.end_time)
            .bind(tags_filter)
            .bind(now_ms)
            .bind(q.limit.clamp(1, 5000) as i64)
            .bind(q.offset as i64)
            .bind(q.case_ids.as_deref())
            .fetch_all(self.pool())
            .await
            .context("list rolling_case_index")?;
        rows.iter().map(map_rolling_case_index).collect()
    }

    pub async fn count_rolling_case_index(
        &self,
        workspace_id: WorkspaceId,
        q: &RollingCaseQuery,
    ) -> Result<i64> {
        let now_ms = if q.now_ms > 0 {
            q.now_ms
        } else {
            Utc::now().timestamp_millis()
        };
        let tags_filter = q
            .tags
            .as_ref()
            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
            .map(Json);
        let row = sqlx::query(sql::COUNT_ROLLING_CASE_INDEX)
            .bind(workspace_id.as_uuid())
            .bind(&q.service_name)
            .bind(&q.category)
            .bind(&q.trace_id)
            .bind(&q.operation_name)
            .bind(q.begin_time)
            .bind(q.end_time)
            .bind(tags_filter)
            .bind(now_ms)
            .bind(q.case_ids.as_deref())
            .fetch_one(self.pool())
            .await
            .context("count rolling_case_index")?;
        Ok(row.try_get::<i64, _>("total_count")?)
    }

    pub async fn delete_rolling_case_index(
        &self,
        workspace_id: WorkspaceId,
        service_name: Option<&str>,
        category: Option<&str>,
        trace_id: Option<&str>,
        record_id: Option<&str>,
        operation_name: Option<&str>,
    ) -> Result<u64> {
        let res = sqlx::query(sql::DELETE_ROLLING_CASE_INDEX)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(category)
            .bind(trace_id)
            .bind(record_id)
            .bind(operation_name)
            .execute(self.pool())
            .await
            .context("delete rolling_case_index")?;
        Ok(res.rows_affected())
    }

    pub async fn count_rolling_ops(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        begin_time: Option<i64>,
        end_time: Option<i64>,
    ) -> Result<Vec<(String, String, i64)>> {
        let now_ms = Utc::now().timestamp_millis();
        let rows = sqlx::query(sql::COUNT_ROLLING_OPS)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(begin_time)
            .bind(end_time)
            .bind(now_ms)
            .fetch_all(self.pool())
            .await
            .context("count rolling_case_index ops")?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            out.push((
                r.try_get("category")?,
                r.try_get("operation_name")?,
                r.try_get("case_count")?,
            ));
        }
        Ok(out)
    }

    pub async fn list_rolling_versions(
        &self,
        workspace_id: WorkspaceId,
        service_name: &str,
        categories: &[String],
        begin_time: i64,
        end_time: i64,
    ) -> Result<Vec<(String, i64)>> {
        let now_ms = Utc::now().timestamp_millis();
        let rows = sqlx::query(sql::LIST_ROLLING_VERSIONS)
            .bind(workspace_id.as_uuid())
            .bind(service_name)
            .bind(categories)
            .bind(begin_time)
            .bind(end_time)
            .bind(now_ms)
            .fetch_all(self.pool())
            .await
            .context("list rolling_case_index versions")?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            out.push((r.try_get("record_version")?, r.try_get("case_count")?));
        }
        Ok(out)
    }

    pub async fn update_rolling_case_tags(
        &self,
        workspace_id: WorkspaceId,
        category: &str,
        trace_id: &str,
        tags: &Value,
        span_id: Option<&str>,
        service_name: Option<&str>,
    ) -> Result<u64> {
        let res = sqlx::query(sql::UPDATE_ROLLING_CASE_TAGS)
            .bind(workspace_id.as_uuid())
            .bind(category)
            .bind(trace_id)
            .bind(span_id)
            .bind(Json(tags))
            .bind(service_name)
            .execute(self.pool())
            .await
            .context("update rolling_case_index tags")?;
        Ok(res.rows_affected())
    }
}
