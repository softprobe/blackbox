use super::*;
use serde_json::json;
use sqlx::{PgConnection, Postgres, Transaction};
use std::collections::HashSet;

pub(crate) type InvalidRecordings = HashSet<(String, String, String)>;

pub(crate) fn invalidated(
    invalid: &InvalidRecordings,
    service: &str,
    trace: &str,
    segment: &str,
) -> bool {
    !invalid.is_empty()
        && ["", segment]
            .into_iter()
            .any(|s| invalid.contains(&(service.to_owned(), trace.to_owned(), s.to_owned())))
}

impl ArexRepository {
    pub(crate) async fn invalid_recordings(
        &self,
        ws: WorkspaceId,
        traces: &[String],
    ) -> Result<InvalidRecordings> {
        let rows = sqlx::query_as(sql::LIST_INVALID_RECORDINGS)
            .bind(ws.as_uuid())
            .bind(traces)
            .fetch_all(self.pool())
            .await?;
        Ok(rows.into_iter().collect())
    }

    pub(super) async fn lock_recording(
        &self,
        ws: WorkspaceId,
        service: &str,
        trace: &str,
    ) -> Result<Transaction<'_, Postgres>> {
        let mut tx = self.pool().begin().await?;
        sqlx::query(sql::LOCK_RECORDING)
            .bind(ws.as_uuid())
            .bind(service)
            .bind(trace)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    pub(crate) async fn invalidate_recording(
        &self,
        ws: WorkspaceId,
        service: &str,
        trace: &str,
        segment: &str,
        kind: &str,
        body: &Value,
    ) -> Result<()> {
        let mut tx = self.lock_recording(ws, service, trace).await?;
        for stmt in [
            sql::INSERT_INVALID_RECORDING,
            sql::DELETE_INVALID_ROLLING_ENTRIES,
            sql::DELETE_INVALID_PINNED_MOCKERS,
            sql::DELETE_INVALID_DEDUP_SCENES,
        ] {
            sqlx::query(stmt)
                .bind(ws.as_uuid())
                .bind(service)
                .bind(trace)
                .bind(segment)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(sql::INSERT_REPLAY_AUDIT_EVENT)
            .bind(ws.as_uuid())
            .bind(format!("{kind}:{}", Uuid::new_v4().simple()))
            .bind(kind)
            .bind(service)
            .bind(body["replayId"].as_str())
            .bind(trace)
            .bind(Json(body))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn publish_recording(
        &self,
        rec: &RollingCaseIndexRecord,
        payload: Value,
        scene: Option<&str>,
    ) -> Result<()> {
        let ws = rec.workspace_id;
        let service = rec.service_name.as_str();
        let segment = payload["segmentId"]
            .as_str()
            .or(rec.span_id.as_deref())
            .unwrap_or("");
        let mut tx = self.lock_recording(ws, service, &rec.trace_id).await?;
        if is_invalid(&mut tx, ws, service, &rec.trace_id, segment).await? {
            return Ok(());
        }
        if let Some(hash) = scene {
            let claim = json!({"traceId": rec.trace_id,"operationName": rec.operation_name,
                "createdAt":rec.creation_time,"segmentId":segment});
            let winner = sqlx::query(sql::CLAIM_DEDUP_SCENE)
                .bind(ws.as_uuid())
                .bind(format!("dedup_scene:{service}:{hash}"))
                .bind(service)
                .bind(hash)
                .bind(Json(claim))
                .execute(&mut *tx)
                .await?;
            if winner.rows_affected() == 0 {
                return Ok(());
            }
            let pin = PinnedMockerRecord {
                workspace_id: ws,
                id: format!("dedup-{}", rec.record_id),
                provider: "Dedup".into(),
                service_name: rec.service_name.clone(),
                category: rec.category.clone(),
                trace_id: rec.trace_id.clone(),
                operation_name: rec.operation_name.clone(),
                span_id: rec.span_id.clone(),
                parent_span_id: None,
                creation_time: rec.creation_time,
                tags: rec.tags.clone(),
                payload: payload.clone(),
                updated_at: Utc::now(),
            };
            Self::put_pin(&mut tx, &pin).await?;
        }
        Self::put_rolling_entry(&mut tx, rec, segment).await?;
        tx.commit().await?;
        Ok(())
    }
}

pub(super) async fn is_invalid(
    conn: &mut PgConnection,
    ws: WorkspaceId,
    service: &str,
    trace: &str,
    segment: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(sql::IS_RECORDING_INVALID)
        .bind(ws.as_uuid())
        .bind(service)
        .bind(trace)
        .bind(segment)
        .fetch_one(conn)
        .await?)
}
