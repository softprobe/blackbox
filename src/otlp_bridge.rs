//! Unified in-process OTLP `/v1/traces`, `/v1/logs`, and `/v1/metrics` bridge.

use crate::auth::IngestWorkspace;
use crate::mocker::{lookup_mock_category, CategoryType};
use crate::routes::ArexState;
use anyhow::{anyhow, Result};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::{DateTime, Utc};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::metrics::v1::metric::Data as MetricDataVariant;
use opentelemetry_proto::tonic::metrics::v1::number_data_point::Value as NumberPointValue;
use opentelemetry_proto::tonic::trace::v1::span::Event as OtlpSpanEvent;
use prost::Message as _;
use serde_json::{json, Value};
use softprobe_runtime::api::ingest::IngestResponse;
use softprobe_runtime::api::AppState;
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::models::Log as LogData;
use softprobe_runtime::promotion::{parse_promotion_manifest, PromotionManifest, TelemetryTable};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;
use uuid::Uuid;

static PROMOTED_WORKSPACES_IN_PROCESS: LazyLock<Mutex<HashSet<(usize, String, String)>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static PROMOTED_SHARED_SCOPES_IN_PROCESS: LazyLock<Mutex<HashSet<(usize, String)>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static PROMOTION_INFLIGHT_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

pub const EMBEDDED_SOFTPROBE_PROMOTION_YAML: &str =
    include_str!("../config/softprobe-promotion.yaml");

/// Ensure the local workspace has `softprobe-promotion.yaml` (`llm-v1 ∪ mocker-v1`) active on `traces`
/// and mark the DuckLake writer table ready in this process (idempotent across restarts).
pub async fn ensure_workspace_mocker_promotion(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
) -> Result<()> {
    let thelake_ptr = std::sync::Arc::as_ptr(&thelake.workspaces) as usize;
    let ducklake_cfg = &thelake.workspaces.config().ducklake;
    let metadata_schema = ducklake_cfg.effective_metadata_schema().to_string();
    let is_shared = ducklake_cfg.workspace_scope_mode
        == softprobe_runtime::workspace_scope::WorkspaceScopeMode::Shared;
    let cache_key = (
        thelake_ptr,
        metadata_schema.clone(),
        workspace_auth.workspace_id.clone(),
    );
    if let Ok(guard) = PROMOTED_WORKSPACES_IN_PROCESS.lock() {
        if guard.contains(&cache_key) {
            return Ok(());
        }
    }

    let _inflight = PROMOTION_INFLIGHT_LOCK.lock().await;
    if let Ok(guard) = PROMOTED_WORKSPACES_IN_PROCESS.lock() {
        if guard.contains(&cache_key) {
            return Ok(());
        }
    }

    let ws = thelake.workspace_for_auth(workspace_auth).await?;
    let shared_key = (thelake_ptr, metadata_schema);
    let shared_already_promoted = is_shared
        && PROMOTED_SHARED_SCOPES_IN_PROCESS
            .lock()
            .is_ok_and(|g| g.contains(&shared_key));

    if !shared_already_promoted {
        let parsed = parse_promotion_manifest(EMBEDDED_SOFTPROBE_PROMOTION_YAML)
            .map_err(|e| anyhow!("parse embedded softprobe-promotion.yaml: {e}"))?;
        if let PromotionManifest::TelemetryColumns(spec) = parsed {
            let tables: Vec<String> = spec
                .target
                .tables
                .iter()
                .map(|t| match t {
                    TelemetryTable::Traces => "traces".to_string(),
                    TelemetryTable::Logs => "logs".to_string(),
                })
                .collect();
            ws.admin()
                .apply_and_record_telemetry_promotion(
                    EMBEDDED_SOFTPROBE_PROMOTION_YAML,
                    &spec,
                    &tables,
                )
                .await?;
        }
        if is_shared {
            if let Ok(mut guard) = PROMOTED_SHARED_SCOPES_IN_PROCESS.lock() {
                guard.insert(shared_key);
            }
        }
    }

    if let Ok(mut guard) = PROMOTED_WORKSPACES_IN_PROCESS.lock() {
        guard.insert(cache_key);
    }
    Ok(())
}

/// Decode Base64 `Servlet` request body when recorded as Base64 by `sp-obi` or `sp-agent-java`.
pub fn decode_servlet_request_body_for_replay(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.starts_with('<')
    {
        return raw.to_string();
    }
    if let Ok(bytes) = STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
    {
        if let Ok(utf8) = String::from_utf8(bytes) {
            let u_trim = utf8.trim();
            if u_trim.starts_with('{')
                || u_trim.starts_with('[')
                || u_trim.contains('=')
                || u_trim.chars().all(|c| !c.is_control() || c.is_whitespace())
            {
                return utf8;
            }
        }
    }
    raw.to_string()
}

/// Unwrap `HttpResponseWrapper` / `ResponseEntityWrapper` or Base64 `Servlet` payloads for UI/CLI display.
pub fn unwrap_mocker_body_for_display(category: &str, side: &str, target: &Value) -> String {
    let raw_body = target
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if raw_body.is_empty() {
        return String::new();
    }
    let payload_type = target
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if side == "request"
        && (category.eq_ignore_ascii_case("Servlet") || category.eq_ignore_ascii_case("HttpClient"))
    {
        return decode_servlet_request_body_for_replay(raw_body);
    }

    if side == "response" {
        if payload_type.contains("HttpResponseWrapper")
            || payload_type.contains("ResponseEntityWrapper")
            || (raw_body.starts_with('{')
                && (raw_body.contains("\"statusLine\"") || raw_body.contains("\"httpStatus\"")))
        {
            if let Ok(wrapper) = serde_json::from_str::<Value>(raw_body) {
                if let Some(b64_content) = wrapper.get("content").and_then(Value::as_str) {
                    if let Ok(bytes) = STANDARD
                        .decode(b64_content.trim())
                        .or_else(|_| STANDARD_NO_PAD.decode(b64_content.trim()))
                    {
                        if let Ok(text) = String::from_utf8(bytes) {
                            return text;
                        }
                    }
                }
                if let Some(inner) = wrapper.get("body") {
                    return match inner {
                        Value::String(s) => s.clone(),
                        Value::Null => String::new(),
                        other => {
                            crate::compare::unwrap_jackson_typed_value(other.clone()).to_string()
                        }
                    };
                }
            }
        }
        if raw_body.starts_with('{') && raw_body.contains("\"@class\"") {
            if let Ok(parsed) = serde_json::from_str::<Value>(raw_body) {
                let unwrapped = crate::compare::unwrap_jackson_typed_value(parsed);
                return match unwrapped {
                    Value::String(s) => s,
                    Value::Null => String::new(),
                    other => other.to_string(),
                };
            }
        }
    }

    raw_body.to_string()
}

/// Handle `POST /v1/traces` (Protobuf or JSON): normalize mocker spans and ingest into `thelake`.
pub async fn handle_otlp_traces_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let body_size = body.len();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut request = if content_type.contains("protobuf") {
        match ExportTraceServiceRequest::decode(body.as_ref()) {
            Ok(req) => req,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Protobuf decode failed: {err}"),
                )
                    .into_response();
            }
        }
    } else {
        match decode_otlp_traces_json(&body) {
            Ok(req) => req,
            Err(err) => {
                tracing::warn!("OTLP JSON trace decode failed: {err}");
                return (StatusCode::BAD_REQUEST, format!("Invalid JSON: {err}")).into_response();
            }
        }
    };

    let _ = ensure_workspace_mocker_promotion(&state.thelake, &workspace_auth).await;
    let now_ms = Utc::now().timestamp_millis();

    for rs in &mut request.resource_spans {
        let has_canonical_res_service = rs
            .resource
            .as_ref()
            .and_then(|r| find_kv_str(&r.attributes, "service.name"))
            .is_some_and(|s| !s.trim().is_empty());
        let res_service_name = rs
            .resource
            .as_ref()
            .and_then(|r| find_service_name_in_kvs(&r.attributes));

        let mut inferred_app_id: Option<String> = res_service_name.clone();

        for ss in &mut rs.scope_spans {
            for span in &mut ss.spans {
                normalize_dotted_mocker_attrs(&mut span.attributes);
                if inferred_app_id.is_none() {
                    inferred_app_id = find_kv_str(&span.attributes, "sp_app_id")
                        .or_else(|| find_service_name_in_kvs(&span.attributes));
                }

                let Some(raw_cat) = find_kv_str(&span.attributes, "sp_category_type") else {
                    continue;
                };
                let canonical_cat =
                    lookup_mock_category(&raw_cat).unwrap_or_else(|| CategoryType {
                        name: raw_cat.trim().to_string(),
                        entry_point: false,
                        skip_comparison: false,
                    });
                upsert_kv_str(
                    &mut span.attributes,
                    "sp_category_type",
                    &canonical_cat.name,
                );

                if span.trace_id.is_empty() {
                    if let Some(attr_tid) = find_kv_str(&span.attributes, "sp_trace_id")
                        .and_then(|s| hex::decode(s.trim()).ok())
                        .filter(|b| !b.is_empty())
                    {
                        span.trace_id = attr_tid;
                    }
                }
                if span.span_id.is_empty() {
                    if let Some(attr_sid) = find_kv_str(&span.attributes, "sp_span_id")
                        .and_then(|s| hex::decode(s.trim()).ok())
                        .filter(|b| !b.is_empty())
                    {
                        span.span_id = attr_sid;
                    } else {
                        span.span_id = Uuid::new_v4().as_bytes()[..8].to_vec();
                    }
                }

                let span_hex = hex::encode(&span.span_id);
                let raw_op = find_kv_str(&span.attributes, "sp_operation_name")
                    .unwrap_or_else(|| span.name.clone());
                let stripped_op = raw_op
                    .split('?')
                    .next()
                    .unwrap_or(&raw_op)
                    .trim()
                    .to_string();
                upsert_kv_str(&mut span.attributes, "sp_operation_name", &stripped_op);

                let app_id = find_kv_str(&span.attributes, "sp_app_id")
                    .or_else(|| find_service_name_in_kvs(&span.attributes))
                    .or_else(|| res_service_name.clone())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "unknown-service".to_string());
                upsert_kv_str(&mut span.attributes, "sp_app_id", &app_id);
                if inferred_app_id.is_none() {
                    inferred_app_id = Some(app_id.clone());
                }

                let record_id = find_kv_str(&span.attributes, "sp_record_id")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| {
                        if !span_hex.is_empty() {
                            span_hex.clone()
                        } else {
                            Uuid::new_v4().simple().to_string()
                        }
                    });
                upsert_kv_str(&mut span.attributes, "sp_record_id", &record_id);

                let mocker_id = find_kv_str(&span.attributes, "sp_mocker_id")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| record_id.clone());
                upsert_kv_str(&mut span.attributes, "sp_mocker_id", &mocker_id);

                let span_start_ms = if span.start_time_unix_nano > 0 {
                    (span.start_time_unix_nano / 1_000_000) as i64
                } else {
                    now_ms
                };
                let creation_ms = find_kv_i64(&span.attributes, "sp_creation_time")
                    .filter(|v| *v > 0)
                    .unwrap_or(span_start_ms)
                    .min(now_ms + 60_000);
                upsert_kv_i64(&mut span.attributes, "sp_creation_time", creation_ms);

                let rec_env = find_kv_i64(&span.attributes, "sp_record_environment").unwrap_or(0);
                upsert_kv_i64(&mut span.attributes, "sp_record_environment", rec_env);

                let _ = sync_target_attributes_and_events(
                    &mut span.attributes,
                    &mut span.events,
                    span.start_time_unix_nano,
                );
            }
        }

        if let Some(app_id) = inferred_app_id {
            let res = rs.resource.get_or_insert_with(Default::default);
            if !has_canonical_res_service {
                upsert_kv_str(&mut res.attributes, "service.name", &app_id);
            }
            if find_kv_str(&res.attributes, "sp.app.id").is_none_or(|s| s.trim().is_empty()) {
                upsert_kv_str(&mut res.attributes, "sp.app.id", &app_id);
            }
        }
    }

    let baggage_headers: Vec<String> = headers
        .get_all("baggage")
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_owned))
        .collect();

    let ingest_res = softprobe_runtime::api::ingest::process_traces_with_baggage(
        state.thelake.clone(),
        request,
        body_size,
        Some(workspace_auth),
        &baggage_headers,
    )
    .await;

    match ingest_res {
        Ok(count) => Json(IngestResponse {
            success: true,
            ingested_count: count,
            message: format!("Successfully ingested {count} spans"),
        })
        .into_response(),
        Err(err) => {
            let msg = err.to_string();
            if err
                .downcast_ref::<softprobe_runtime::models::span::SpanValidationError>()
                .is_some()
                || msg.contains("invalid")
                || msg.contains("range")
                || msg.contains("exceeds")
            {
                (StatusCode::BAD_REQUEST, msg).into_response()
            } else {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(IngestResponse {
                        success: false,
                        ingested_count: 0,
                        message: format!("Ingestion failed: {msg}"),
                    }),
                )
                    .into_response()
            }
        }
    }
}

/// Handle `POST /v1/logs` (Protobuf, OTLP JSON, or Agent flat JSON) and emit P0 self-metrics.
pub async fn handle_otlp_logs_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let start = Instant::now();
    let body_size = body.len();
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_ascii_lowercase();
    let ct_label = if content_type.contains("protobuf") {
        "application/x-protobuf"
    } else {
        "application/json"
    };
    let default_app_header = headers
        .get("sp-app-id")
        .or_else(|| headers.get("appId"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let parsed_batch: Result<(Vec<LogData>, &'static str, bool, usize), String> = if content_type
        .contains("protobuf")
    {
        match ExportLogsServiceRequest::decode(body.as_ref()) {
            Ok(req) => convert_otlp_logs_request(req).map(|logs| (logs, "otlp_protobuf", false, 0)),
            Err(e) => Err(format!("Protobuf decode failed: {e}")),
        }
    } else {
        match serde_json::from_slice::<Value>(&body) {
            Ok(val) => {
                if val.get("resourceLogs").is_some() {
                    match decode_otlp_logs_value(val) {
                        Ok(req) => {
                            convert_otlp_logs_request(req).map(|logs| (logs, "otlp_json", false, 0))
                        }
                        Err(e) => Err(format!("Invalid OTLP JSON: {e}")),
                    }
                } else {
                    let (logs, rejected) = convert_agent_flat_logs_json(&val, default_app_header);
                    Ok((logs, "agent_json", true, rejected))
                }
            }
            Err(e) => Err(format!("Invalid JSON: {e}")),
        }
    };

    let (mut logs, kind_label, is_agent_batch, rejected_count) = match parsed_batch {
        Ok(tuple) => tuple,
        Err(err_msg) => {
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "error",
                    kind: "unknown",
                    content_type: ct_label,
                    source_counts: &BTreeMap::new(),
                    forward_result: "failure",
                    duration_ms: start.elapsed().as_secs_f64() * 1000.0,
                },
            )
            .await;
            return (StatusCode::BAD_REQUEST, err_msg).into_response();
        }
    };

    let mut source_counts: BTreeMap<String, usize> = BTreeMap::new();
    for log in &mut logs {
        log.workspace_id = Some(workspace_auth.workspace_id.clone());
        log.agent_id = workspace_auth.agent_id.clone();
        log.agent_name = workspace_auth.agent_name.clone();
        let src = log
            .attributes
            .get("sp.source")
            .or_else(|| log.attributes.get("sp.log_source"))
            .or_else(|| log.resource_attributes.get("sp.source"))
            .cloned()
            .unwrap_or_else(|| "unknown".to_string());
        *source_counts.entry(src).or_insert(0) += 1;
    }
    if source_counts.is_empty() {
        source_counts.insert("unknown".to_string(), 0);
    }

    let ws = match state.thelake.workspace_for_auth(&workspace_auth).await {
        Ok(ws) => ws,
        Err(e) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("workspace unavailable: {e}"),
            )
                .into_response();
        }
    };

    let ingested_count = logs.len();
    let write_res = if logs.is_empty() {
        Ok(())
    } else {
        ws.ingest().add_logs(logs, body_size).await
    };
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

    match write_res {
        Ok(()) => {
            let fwd_res = if ingested_count == 0 {
                "skipped_empty"
            } else {
                "success"
            };
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "ok",
                    kind: kind_label,
                    content_type: ct_label,
                    source_counts: &source_counts,
                    forward_result: fwd_res,
                    duration_ms: elapsed_ms,
                },
            )
            .await;

            if is_agent_batch {
                (
                    StatusCode::OK,
                    [
                        ("X-Sp-Log-Batch", "1".to_string()),
                        ("X-Sp-Log-Rejected", rejected_count.to_string()),
                    ],
                    Json(json!({
                        "success": true,
                        "ingested_count": ingested_count,
                        "rejected_count": rejected_count,
                    })),
                )
                    .into_response()
            } else {
                Json(IngestResponse {
                    success: true,
                    ingested_count,
                    message: format!("Successfully ingested {ingested_count} log records"),
                })
                .into_response()
            }
        }
        Err(e) => {
            let _ = emit_log_pipeline_p0_metrics(
                &state.thelake,
                &workspace_auth,
                LogIngestMetricsSample {
                    status: "unavailable",
                    kind: kind_label,
                    content_type: ct_label,
                    source_counts: &source_counts,
                    forward_result: "failure",
                    duration_ms: elapsed_ms,
                },
            )
            .await;
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(IngestResponse {
                    success: false,
                    ingested_count: 0,
                    message: format!("Ingestion failed: {e}"),
                }),
            )
                .into_response()
        }
    }
}

/// Handle `POST /v1/metrics` (Protobuf or OTLP JSON) by bridging datapoints into `thelake` `logs`.
pub async fn handle_otlp_metrics_http(
    state: &ArexState,
    workspace_auth: WorkspaceAuth,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    if body.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "empty OTLP metrics payload"})),
        )
            .into_response();
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut metric_logs = Vec::new();
    if content_type.contains("protobuf") {
        let Ok(req) = ExportMetricsServiceRequest::decode(body.as_ref()) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "Protobuf metrics decode failed"})),
            )
                .into_response();
        };
        metric_logs = convert_proto_metrics_to_logs(req, &workspace_auth);
    } else if let Ok(json_val) = serde_json::from_slice::<Value>(&body) {
        if let Some(rm_arr) = json_val.get("resourceMetrics").and_then(Value::as_array) {
            metric_logs = convert_json_metrics_to_logs(rm_arr, &workspace_auth);
        }
    } else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "Malformed OTLP metrics payload"})),
        )
            .into_response();
    }

    let count = metric_logs.len();
    if !metric_logs.is_empty() {
        if let Ok(ws) = state.thelake.workspace_for_auth(&workspace_auth).await {
            let _ = ws.ingest().add_logs(metric_logs, body.len()).await;
        }
    }
    (
        StatusCode::OK,
        Json(json!({"partialSuccess": {}, "acceptedPoints": count})),
    )
        .into_response()
}

pub(crate) async fn otlp_metrics_ingest_handler(
    State(state): State<ArexState>,
    ingest: IngestWorkspace,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_otlp_metrics_http(&state, ingest.workspace_auth, &headers, body).await
}

/// Emit correlated `sp.source = "backend"` log line during replay execution so unified log queries
/// return all three sources (`agent`, `app`, `backend`) with non-empty attributes.
pub async fn emit_backend_replay_log(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
    trace_id: &str,
    replay_id: &str,
    plan_id: Option<&str>,
    plan_item_id: Option<&str>,
    message: String,
) {
    let now = Utc::now();
    let mut attrs = HashMap::new();
    attrs.insert("sp.source".to_string(), "backend".to_string());
    attrs.insert("sp.mode".to_string(), "replay".to_string());
    attrs.insert("sp.replay_id".to_string(), replay_id.to_string());
    attrs.insert(
        "logger_name".to_string(),
        "softprobe.replay.sender".to_string(),
    );
    attrs.insert("deployment.environment".to_string(), "local".to_string());
    attrs.insert("service.namespace".to_string(), "softprobe".to_string());
    if let Some(pid) = plan_id.filter(|s| !s.is_empty()) {
        attrs.insert("sp.plan_id".to_string(), pid.to_string());
    }
    if let Some(iid) = plan_item_id.filter(|s| !s.is_empty()) {
        attrs.insert("sp.plan_item_id".to_string(), iid.to_string());
    }

    let mut res_attrs = HashMap::new();
    res_attrs.insert("service.name".to_string(), "sp-backend".to_string());
    res_attrs.insert("sp.source".to_string(), "backend".to_string());
    res_attrs.insert("deployment.environment".to_string(), "local".to_string());
    res_attrs.insert("service.namespace".to_string(), "softprobe".to_string());

    let log_record = LogData {
        session_id: None,
        timestamp: now,
        observed_timestamp: Some(now),
        severity_number: 9,
        severity_text: "INFO".to_string(),
        body: message,
        attributes: attrs,
        resource_attributes: res_attrs,
        trace_id: if trace_id.trim().is_empty() {
            None
        } else {
            Some(trace_id.trim().to_string())
        },
        span_id: None,
        workspace_id: Some(workspace_auth.workspace_id.clone()),
        agent_id: None,
        agent_name: None,
    };

    if let Ok(ws) = thelake.workspace_for_auth(workspace_auth).await {
        let _ = ws.ingest().add_logs(vec![log_record], 256).await;
    }
}

struct LogIngestMetricsSample<'a> {
    status: &'a str,
    kind: &'a str,
    content_type: &'a str,
    source_counts: &'a BTreeMap<String, usize>,
    forward_result: &'a str,
    duration_ms: f64,
}

struct MetricLogRowSpec<'a> {
    timestamp: DateTime<Utc>,
    workspace_auth: &'a WorkspaceAuth,
    service_name: &'a str,
    metric_name: &'a str,
    metric_type: &'a str,
    metric_unit: &'a str,
    value: f64,
    count: Option<i64>,
    labels: HashMap<String, String>,
}

async fn emit_log_pipeline_p0_metrics(
    thelake: &AppState,
    workspace_auth: &WorkspaceAuth,
    sample: LogIngestMetricsSample<'_>,
) -> Result<()> {
    let ws = thelake.workspace_for_auth(workspace_auth).await?;
    let now = Utc::now();

    let mut req_labels = HashMap::new();
    req_labels.insert("status".to_string(), sample.status.to_string());
    req_labels.insert("kind".to_string(), sample.kind.to_string());
    req_labels.insert("content_type".to_string(), sample.content_type.to_string());

    let mut points = Vec::with_capacity(3 + sample.source_counts.len());
    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.ingest.requests",
        metric_type: "sum",
        metric_unit: "",
        value: 1.0,
        count: None,
        labels: req_labels,
    }));

    for (src, cnt) in sample.source_counts {
        let mut rec_labels = HashMap::new();
        rec_labels.insert("kind".to_string(), sample.kind.to_string());
        rec_labels.insert("source".to_string(), src.clone());
        points.push(build_metric_log_row(MetricLogRowSpec {
            timestamp: now,
            workspace_auth,
            service_name: "sp-backend",
            metric_name: "sp.logs.ingest.records",
            metric_type: "sum",
            metric_unit: "",
            value: *cnt as f64,
            count: None,
            labels: rec_labels,
        }));
    }

    let mut fwd_labels = HashMap::new();
    fwd_labels.insert("result".to_string(), sample.forward_result.to_string());
    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.forward.results",
        metric_type: "sum",
        metric_unit: "",
        value: 1.0,
        count: None,
        labels: fwd_labels,
    }));

    points.push(build_metric_log_row(MetricLogRowSpec {
        timestamp: now,
        workspace_auth,
        service_name: "sp-backend",
        metric_name: "sp.logs.forward.duration_ms",
        metric_type: "histogram",
        metric_unit: "ms",
        value: sample.duration_ms.max(0.001),
        count: Some(1),
        labels: HashMap::new(),
    }));

    ws.ingest().add_logs(points, 512).await
}

fn build_metric_log_row(mut spec: MetricLogRowSpec<'_>) -> LogData {
    spec.labels
        .insert("sp.signal".to_string(), "metric".to_string());
    spec.labels
        .insert("sp.metric.name".to_string(), spec.metric_name.to_string());
    spec.labels
        .insert("sp.metric.type".to_string(), spec.metric_type.to_string());
    spec.labels
        .insert("sp.metric.unit".to_string(), spec.metric_unit.to_string());
    spec.labels
        .insert("sp.metric.value".to_string(), spec.value.to_string());
    if let Some(c) = spec.count {
        spec.labels.insert("count".to_string(), c.to_string());
    }

    let mut res = HashMap::new();
    res.insert("service.name".to_string(), spec.service_name.to_string());

    LogData {
        session_id: None,
        timestamp: spec.timestamp,
        observed_timestamp: Some(spec.timestamp),
        severity_number: 9,
        severity_text: "INFO".to_string(),
        body: spec.metric_name.to_string(),
        attributes: spec.labels,
        resource_attributes: res,
        trace_id: None,
        span_id: None,
        workspace_id: Some(spec.workspace_auth.workspace_id.clone()),
        agent_id: spec.workspace_auth.agent_id.clone(),
        agent_name: spec.workspace_auth.agent_name.clone(),
    }
}

fn is_dotted_mocker_attr(key: &str) -> bool {
    matches!(
        key,
        "sp.category.type"
            | "sp.operation.name"
            | "sp.record.id"
            | "sp.record.environment"
            | "sp.record.version"
            | "sp.record.deleted"
            | "sp.record.ghost"
            | "sp.record.replay.id"
            | "sp.mocker.id"
            | "sp.creation.time"
            | "sp.expiration.time"
            | "sp.update.time"
            | "sp.transaction.id"
            | "sp.segment.id"
            | "sp.trace.id"
            | "sp.span.id"
            | "sp.replay.id"
            | "sp.plan.id"
            | "sp.plan.item.id"
            | "sp.mode"
            | "sp.source"
            | "sp.log.source"
            | "sp.title"
            | "sp.tags.json"
            | "sp.target.request.json"
            | "sp.target.response.json"
            | "sp.signal"
            | "sp.metric.name"
            | "sp.metric.type"
            | "sp.metric.unit"
            | "sp.metric.value"
    )
}

fn normalize_dotted_mocker_attrs(attrs: &mut [KeyValue]) {
    for kv in attrs.iter_mut() {
        if is_dotted_mocker_attr(&kv.key) {
            kv.key = kv.key.replace('.', "_");
        }
    }
}

struct SpanTargetSideSpec<'a> {
    attr_key: &'a str,
    event_name: &'a str,
    body_attr_key: &'a str,
    headers_attr_key: &'a str,
    type_attr_key: &'a str,
    span_start_ns: u64,
}

fn sync_target_attributes_and_events(
    attrs: &mut Vec<KeyValue>,
    events: &mut Vec<OtlpSpanEvent>,
    span_start_ns: u64,
) -> (String, String) {
    let req_json = sync_one_side(
        attrs,
        events,
        SpanTargetSideSpec {
            attr_key: "sp_target_request_json",
            event_name: "http.request",
            body_attr_key: "http.request.body",
            headers_attr_key: "http.request.headers",
            type_attr_key: "http.request.type",
            span_start_ns,
        },
    );
    let resp_json = sync_one_side(
        attrs,
        events,
        SpanTargetSideSpec {
            attr_key: "sp_target_response_json",
            event_name: "http.response",
            body_attr_key: "http.response.body",
            headers_attr_key: "http.response.headers",
            type_attr_key: "http.response.type",
            span_start_ns,
        },
    );
    (req_json, resp_json)
}

fn sync_one_side(
    attrs: &mut Vec<KeyValue>,
    events: &mut Vec<OtlpSpanEvent>,
    spec: SpanTargetSideSpec<'_>,
) -> String {
    let existing_attr = find_kv_str(attrs, spec.attr_key).filter(|s| !s.trim().is_empty());
    let ev_idx = events.iter().position(|e| e.name == spec.event_name);

    if let Some(target_str) = existing_attr {
        if let Some(idx) = ev_idx {
            upsert_kv_str(&mut events[idx].attributes, spec.body_attr_key, &target_str);
        } else {
            events.push(OtlpSpanEvent {
                time_unix_nano: spec.span_start_ns,
                name: spec.event_name.to_string(),
                attributes: vec![KeyValue {
                    key: spec.body_attr_key.to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(target_str.clone())),
                    }),
                }],
                dropped_attributes_count: 0,
            });
        }
        return target_str;
    }

    if let Some(idx) = ev_idx {
        let ev_body = find_kv_str(&events[idx].attributes, spec.body_attr_key).unwrap_or_default();
        let ev_headers = find_kv_str(&events[idx].attributes, spec.headers_attr_key);
        let ev_type = find_kv_str(&events[idx].attributes, spec.type_attr_key)
            .unwrap_or_else(|| "java.lang.String".to_string());
        let target_str = if ev_body.trim().starts_with('{')
            && serde_json::from_str::<Value>(&ev_body)
                .ok()
                .is_some_and(|v| v.get("body").is_some() && v.get("attributes").is_some())
        {
            ev_body
        } else {
            let mut target_attrs = serde_json::Map::new();
            if let Some(h) = ev_headers {
                let parsed_h = serde_json::from_str::<Value>(&h).unwrap_or(Value::String(h));
                target_attrs.insert("Headers".to_string(), parsed_h);
            }
            json!({
                "body": ev_body,
                "attributes": target_attrs,
                "type": ev_type,
            })
            .to_string()
        };
        upsert_kv_str(attrs, spec.attr_key, &target_str);
        upsert_kv_str(&mut events[idx].attributes, spec.body_attr_key, &target_str);
        return target_str;
    }

    json!({"body": Value::Null, "attributes": {}}).to_string()
}

fn find_service_name_in_kvs(kvs: &[KeyValue]) -> Option<String> {
    for key in [
        "service.name",
        "service_name",
        "sp.app.id",
        "appId",
        "app_id",
    ] {
        if let Some(val) = find_kv_str(kvs, key).filter(|s| !s.trim().is_empty()) {
            return Some(val);
        }
    }
    None
}

fn find_kv_str(kvs: &[KeyValue], key: &str) -> Option<String> {
    let kv = kvs.iter().find(|kv| kv.key == key)?;
    match kv.value.as_ref()?.value.as_ref()? {
        any_value::Value::StringValue(s) => Some(s.clone()),
        any_value::Value::IntValue(i) => Some(i.to_string()),
        any_value::Value::BoolValue(b) => Some(b.to_string()),
        any_value::Value::DoubleValue(d) => Some(d.to_string()),
        _ => None,
    }
}

fn find_kv_i64(kvs: &[KeyValue], key: &str) -> Option<i64> {
    let kv = kvs.iter().find(|kv| kv.key == key)?;
    match kv.value.as_ref()?.value.as_ref()? {
        any_value::Value::IntValue(i) => Some(*i),
        any_value::Value::StringValue(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn upsert_kv_str(kvs: &mut Vec<KeyValue>, key: &str, val: &str) {
    if let Some(existing) = kvs.iter_mut().find(|kv| kv.key == key) {
        existing.value = Some(AnyValue {
            value: Some(any_value::Value::StringValue(val.to_string())),
        });
    } else {
        kvs.push(KeyValue {
            key: key.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(val.to_string())),
            }),
        });
    }
}

fn upsert_kv_i64(kvs: &mut Vec<KeyValue>, key: &str, val: i64) {
    if let Some(existing) = kvs.iter_mut().find(|kv| kv.key == key) {
        existing.value = Some(AnyValue {
            value: Some(any_value::Value::IntValue(val)),
        });
    } else {
        kvs.push(KeyValue {
            key: key.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::IntValue(val)),
            }),
        });
    }
}

fn convert_otlp_logs_request(
    request: ExportLogsServiceRequest,
) -> std::result::Result<Vec<LogData>, String> {
    let mut logs = Vec::new();
    for rl in request.resource_logs {
        let mut res_attrs = LogData::extract_resource_attributes(&rl);
        if res_attrs
            .get("service.name")
            .is_none_or(|s| s.trim().is_empty())
        {
            if let Some(svc) = ["service_name", "sp.app.id", "appId", "app_id"]
                .iter()
                .find_map(|k| res_attrs.get(*k).map(String::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                res_attrs.insert("service.name".to_string(), svc);
            }
        }
        for sl in rl.scope_logs {
            let scope_name = sl
                .scope
                .as_ref()
                .map(|s| s.name.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            for lr in sl.log_records {
                let mut ld = LogData::from_otlp(lr, &res_attrs).map_err(|e| e.to_string())?;
                LogData::promote_scope_logger_name(&mut ld.attributes, scope_name.as_deref());
                logs.push(ld);
            }
        }
    }
    Ok(logs)
}

fn convert_agent_flat_logs_json(
    root: &Value,
    default_app_id: Option<&str>,
) -> (Vec<LogData>, usize) {
    let items: Vec<&Value> = match root {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(_) => vec![root],
        _ => return (Vec::new(), 1),
    };
    let mut out = Vec::with_capacity(items.len());
    let mut rejected = 0_usize;

    for item in items {
        let Some(obj) = item.as_object() else {
            rejected += 1;
            continue;
        };
        let ts = obj
            .get("timestamp")
            .and_then(|v| {
                v.as_str()
                    .and_then(|s| {
                        DateTime::parse_from_rfc3339(s)
                            .ok()
                            .map(|d| d.with_timezone(&Utc))
                    })
                    .or_else(|| v.as_i64().and_then(DateTime::from_timestamp_millis))
            })
            .unwrap_or_else(Utc::now);

        let sev_txt = obj
            .get("severity")
            .or_else(|| obj.get("level"))
            .and_then(Value::as_str)
            .unwrap_or("INFO")
            .to_ascii_uppercase();
        let body = obj
            .get("body")
            .or_else(|| obj.get("message"))
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default();

        let svc = obj
            .get("service_name")
            .or_else(|| obj.get("service.name"))
            .or_else(|| obj.get("sp.app.id"))
            .or_else(|| obj.get("appId"))
            .or_else(|| obj.get("app_id"))
            .and_then(Value::as_str)
            .or(default_app_id)
            .unwrap_or("unknown")
            .to_string();

        let mut res_attrs = HashMap::new();
        res_attrs.insert("service.name".to_string(), svc.clone());
        res_attrs.insert("sp.app.id".to_string(), svc);

        let mut attrs = HashMap::new();
        for (k, v) in obj {
            if matches!(
                k.as_str(),
                "timestamp" | "severity" | "level" | "body" | "message"
            ) {
                continue;
            }
            if let Some(sub_obj) = v.as_object() {
                if k == "attributes" {
                    for (ak, av) in sub_obj {
                        if let Some(s) = scalar_to_opt_str(av) {
                            attrs.insert(ak.clone(), s);
                        }
                    }
                    continue;
                }
            }
            if let Some(s) = scalar_to_opt_str(v) {
                attrs.insert(k.clone(), s);
            }
        }
        if let Some(src) = attrs.get("sp.log_source").cloned() {
            attrs.entry("sp.source".to_string()).or_insert(src);
        }
        attrs
            .entry("sp.source".to_string())
            .or_insert_with(|| "agent".to_string());
        if let Some(title) = attrs.get("sp.title").cloned() {
            attrs.entry("logger_name".to_string()).or_insert(title);
        }

        let trace_id = obj
            .get("trace_id")
            .or_else(|| obj.get("traceId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let span_id = obj
            .get("span_id")
            .or_else(|| obj.get("spanId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        out.push(LogData {
            session_id: obj
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_string),
            timestamp: ts,
            observed_timestamp: Some(ts),
            severity_number: 9,
            severity_text: sev_txt,
            body,
            attributes: attrs,
            resource_attributes: res_attrs,
            trace_id,
            span_id,
            workspace_id: None,
            agent_id: None,
            agent_name: None,
        });
    }
    (out, rejected)
}

fn scalar_to_opt_str(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn convert_proto_metrics_to_logs(
    req: ExportMetricsServiceRequest,
    workspace_auth: &WorkspaceAuth,
) -> Vec<LogData> {
    let mut out = Vec::new();
    let now = Utc::now();
    for rm in req.resource_metrics {
        let svc = rm
            .resource
            .as_ref()
            .and_then(|r| find_service_name_in_kvs(&r.attributes))
            .unwrap_or_else(|| "unknown".to_string());
        for sm in rm.scope_metrics {
            for m in sm.metrics {
                let name = m.name.clone();
                let unit = m.unit.clone();
                match m.data {
                    Some(MetricDataVariant::Sum(sum)) => {
                        for dp in sum.data_points {
                            let val = match dp.value {
                                Some(NumberPointValue::AsDouble(d)) => d,
                                Some(NumberPointValue::AsInt(i)) => i as f64,
                                None => 0.0,
                            };
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "sum",
                                metric_unit: &unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                    Some(MetricDataVariant::Gauge(g)) => {
                        for dp in g.data_points {
                            let val = match dp.value {
                                Some(NumberPointValue::AsDouble(d)) => d,
                                Some(NumberPointValue::AsInt(i)) => i as f64,
                                None => 0.0,
                            };
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "gauge",
                                metric_unit: &unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                    Some(MetricDataVariant::Histogram(h)) => {
                        for dp in h.data_points {
                            let val = dp.sum.unwrap_or(dp.count as f64);
                            let labels = kvs_to_hashmap(&dp.attributes);
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: ts_from_nano(dp.time_unix_nano, now),
                                workspace_auth,
                                service_name: &svc,
                                metric_name: &name,
                                metric_type: "histogram",
                                metric_unit: &unit,
                                value: val,
                                count: Some(dp.count as i64),
                                labels,
                            }));
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    out
}

fn convert_json_metrics_to_logs(rm_arr: &[Value], workspace_auth: &WorkspaceAuth) -> Vec<LogData> {
    let mut out = Vec::new();
    let now = Utc::now();
    for rm in rm_arr {
        let svc = rm
            .pointer("/resource/attributes")
            .and_then(Value::as_array)
            .and_then(|arr| {
                [
                    "service.name",
                    "service_name",
                    "sp.app.id",
                    "appId",
                    "app_id",
                ]
                .iter()
                .find_map(|target_key| {
                    arr.iter().find_map(|kv| {
                        (kv.get("key").and_then(Value::as_str) == Some(*target_key))
                            .then(|| kv.pointer("/value/stringValue").and_then(Value::as_str))
                            .flatten()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                })
            })
            .unwrap_or("sp-agent")
            .to_string();

        let Some(sm_arr) = rm.get("scopeMetrics").and_then(Value::as_array) else {
            continue;
        };
        for sm in sm_arr {
            let Some(m_arr) = sm.get("metrics").and_then(Value::as_array) else {
                continue;
            };
            for m in m_arr {
                let name = m.get("name").and_then(Value::as_str).unwrap_or("unknown");
                let unit = m.get("unit").and_then(Value::as_str).unwrap_or("");
                for (kind_key, kind_name) in [
                    ("sum", "sum"),
                    ("gauge", "gauge"),
                    ("histogram", "histogram"),
                ] {
                    if let Some(dps) = m
                        .get(kind_key)
                        .and_then(|k| k.get("dataPoints"))
                        .and_then(Value::as_array)
                    {
                        for dp in dps {
                            let val = dp
                                .get("asDouble")
                                .and_then(Value::as_f64)
                                .or_else(|| {
                                    dp.get("asInt")
                                        .and_then(|v| {
                                            v.as_i64().or_else(|| v.as_str()?.parse().ok())
                                        })
                                        .map(|i| i as f64)
                                })
                                .or_else(|| dp.get("sum").and_then(Value::as_f64))
                                .unwrap_or(1.0);
                            let mut labels = HashMap::new();
                            if let Some(attrs) = dp.get("attributes").and_then(Value::as_array) {
                                for kv in attrs {
                                    if let (Some(k), Some(v)) = (
                                        kv.get("key").and_then(Value::as_str),
                                        kv.pointer("/value/stringValue").and_then(Value::as_str),
                                    ) {
                                        labels.insert(k.to_string(), v.to_string());
                                    }
                                }
                            }
                            out.push(build_metric_log_row(MetricLogRowSpec {
                                timestamp: now,
                                workspace_auth,
                                service_name: &svc,
                                metric_name: name,
                                metric_type: kind_name,
                                metric_unit: unit,
                                value: val,
                                count: None,
                                labels,
                            }));
                        }
                    }
                }
            }
        }
    }
    out
}

fn ts_from_nano(ns: u64, fallback: DateTime<Utc>) -> DateTime<Utc> {
    if ns > 0 && ns <= i64::MAX as u64 {
        DateTime::from_timestamp_nanos(ns as i64)
    } else {
        fallback
    }
}

fn kvs_to_hashmap(kvs: &[KeyValue]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for kv in kvs {
        if let Some(val) = find_kv_str(std::slice::from_ref(kv), &kv.key) {
            map.insert(kv.key.clone(), val);
        }
    }
    map
}

fn decode_otlp_traces_json(body: &[u8]) -> serde_json::Result<ExportTraceServiceRequest> {
    let mut root: Value = serde_json::from_slice(body)?;
    if let Some(rs_arr) = root.get_mut("resourceSpans").and_then(Value::as_array_mut) {
        for rs in rs_arr {
            if let Some(attrs) = rs.pointer_mut("/resource/attributes") {
                normalize_json_kvs(attrs);
            }
            if let Some(ss_arr) = rs.get_mut("scopeSpans").and_then(Value::as_array_mut) {
                for ss in ss_arr {
                    if let Some(attrs) = ss.pointer_mut("/scope/attributes") {
                        normalize_json_kvs(attrs);
                    }
                    if let Some(spans) = ss.get_mut("spans").and_then(Value::as_array_mut) {
                        for sp in spans {
                            if let Some(sp_obj) = sp.as_object_mut() {
                                normalize_proto3_id_field(sp_obj, "traceId", 16, false);
                                normalize_proto3_id_field(sp_obj, "spanId", 8, false);
                                normalize_proto3_id_field(sp_obj, "parentSpanId", 8, true);
                                normalize_u64_str_field(sp_obj, "startTimeUnixNano");
                                normalize_u64_str_field(sp_obj, "endTimeUnixNano");
                                normalize_span_kind_field(sp_obj);
                                normalize_span_status_field(sp_obj);
                            }
                            if let Some(attrs) = sp.get_mut("attributes") {
                                normalize_json_kvs(attrs);
                            }
                            if let Some(evs) = sp.get_mut("events").and_then(Value::as_array_mut) {
                                for ev in evs {
                                    if let Some(ev_obj) = ev.as_object_mut() {
                                        normalize_u64_str_field(ev_obj, "timeUnixNano");
                                    }
                                    if let Some(attrs) = ev.get_mut("attributes") {
                                        normalize_json_kvs(attrs);
                                    }
                                }
                            }
                            if let Some(links) = sp.get_mut("links").and_then(Value::as_array_mut) {
                                for lk in links {
                                    if let Some(lk_obj) = lk.as_object_mut() {
                                        normalize_proto3_id_field(lk_obj, "traceId", 16, false);
                                        normalize_proto3_id_field(lk_obj, "spanId", 8, false);
                                    }
                                    if let Some(attrs) = lk.get_mut("attributes") {
                                        normalize_json_kvs(attrs);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    serde_json::from_value(root)
}

fn decode_otlp_logs_value(mut root: Value) -> serde_json::Result<ExportLogsServiceRequest> {
    if let Some(rl_arr) = root.get_mut("resourceLogs").and_then(Value::as_array_mut) {
        for rl in rl_arr {
            if let Some(attrs) = rl.pointer_mut("/resource/attributes") {
                normalize_json_kvs(attrs);
            }
            if let Some(sl_arr) = rl.get_mut("scopeLogs").and_then(Value::as_array_mut) {
                for sl in sl_arr {
                    if let Some(attrs) = sl.pointer_mut("/scope/attributes") {
                        normalize_json_kvs(attrs);
                    }
                    if let Some(lrs) = sl.get_mut("logRecords").and_then(Value::as_array_mut) {
                        for lr in lrs {
                            if let Some(lr_obj) = lr.as_object_mut() {
                                normalize_proto3_id_field(lr_obj, "traceId", 16, true);
                                normalize_proto3_id_field(lr_obj, "spanId", 8, true);
                                normalize_u64_str_field(lr_obj, "timeUnixNano");
                                normalize_u64_str_field(lr_obj, "observedTimeUnixNano");
                                normalize_log_severity_number(lr_obj);
                                if lr_obj.get("body").is_some_and(|b| {
                                    b.is_null() || b.as_object().is_some_and(|m| m.is_empty())
                                }) {
                                    lr_obj.remove("body");
                                } else if let Some(b) = lr_obj.get_mut("body") {
                                    normalize_json_any_val(b);
                                }
                                if let Some(attrs) = lr_obj.get_mut("attributes") {
                                    normalize_json_kvs(attrs);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    serde_json::from_value(root)
}

fn normalize_proto3_id_field(
    obj: &mut serde_json::Map<String, Value>,
    field: &str,
    expected_bytes: usize,
    clear_if_all_zero: bool,
) {
    let Some(val) = obj.get_mut(field) else {
        return;
    };
    let Some(raw) = val.as_str() else {
        return;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let hex_len = expected_bytes * 2;
    if trimmed.len() == hex_len && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        if clear_if_all_zero && trimmed.chars().all(|c| c == '0') {
            *val = Value::String(String::new());
        } else {
            *val = Value::String(trimmed.to_ascii_lowercase());
        }
        return;
    }
    if let Ok(bytes) = STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed))
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
    {
        if clear_if_all_zero && bytes.iter().all(|b| *b == 0) {
            *val = Value::String(String::new());
        } else {
            *val = Value::String(hex::encode(bytes));
        }
    }
}

fn normalize_u64_str_field(obj: &mut serde_json::Map<String, Value>, field: &str) {
    if let Some(val) = obj.get_mut(field) {
        if let Some(u) = val.as_u64() {
            *val = Value::String(u.to_string());
        } else if let Some(i) = val.as_i64() {
            *val = Value::String(i.max(0).to_string());
        }
    }
}

fn normalize_span_kind_field(obj: &mut serde_json::Map<String, Value>) {
    let Some(val) = obj.get_mut("kind") else {
        return;
    };
    if let Some(s) = val.as_str() {
        let code = match s.trim().to_ascii_uppercase().as_str() {
            "SPAN_KIND_INTERNAL" | "INTERNAL" | "1" => 1,
            "SPAN_KIND_SERVER" | "SERVER" | "2" => 2,
            "SPAN_KIND_CLIENT" | "CLIENT" | "3" => 3,
            "SPAN_KIND_PRODUCER" | "PRODUCER" | "4" => 4,
            "SPAN_KIND_CONSUMER" | "CONSUMER" | "5" => 5,
            _ => 0,
        };
        *val = Value::Number(code.into());
    }
}

fn normalize_span_status_field(obj: &mut serde_json::Map<String, Value>) {
    let Some(code_val) = obj
        .get_mut("status")
        .and_then(Value::as_object_mut)
        .and_then(|st| st.get_mut("code"))
    else {
        return;
    };
    if let Some(s) = code_val.as_str() {
        let code = match s.trim().to_ascii_uppercase().as_str() {
            "STATUS_CODE_OK" | "OK" | "1" => 1,
            "STATUS_CODE_ERROR" | "ERROR" | "2" => 2,
            _ => 0,
        };
        *code_val = Value::Number(code.into());
    }
}

fn normalize_log_severity_number(obj: &mut serde_json::Map<String, Value>) {
    let Some(val) = obj.get_mut("severityNumber") else {
        return;
    };
    if let Some(s) = val.as_str() {
        let num = if let Ok(parsed) = s.trim().parse::<i32>() {
            parsed
        } else {
            let up = s.trim().to_ascii_uppercase();
            if up.contains("FATAL") {
                21
            } else if up.contains("ERROR") {
                17
            } else if up.contains("WARN") {
                13
            } else if up.contains("INFO") {
                9
            } else if up.contains("DEBUG") {
                5
            } else if up.contains("TRACE") {
                1
            } else {
                0
            }
        };
        *val = Value::Number(num.into());
    }
}

fn normalize_json_kvs(attrs: &mut Value) {
    let Some(items) = attrs.as_array_mut() else {
        return;
    };
    for item in items {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let value = obj.entry("value").or_insert(Value::Null);
        normalize_json_any_val(value);
    }
}

fn normalize_json_any_val(val: &mut Value) {
    if let Some(inner) = val
        .as_object_mut()
        .filter(|map| map.len() == 1)
        .and_then(|map| map.remove("value"))
    {
        *val = inner;
    }
    if val.is_null() || val.as_object().is_some_and(serde_json::Map::is_empty) {
        *val = json!({"stringValue": ""});
        return;
    }
    let Some(map) = val.as_object_mut() else {
        return;
    };
    if let Some(bytes_value) = map.get_mut("bytesValue") {
        let bytes = match bytes_value {
            Value::String(raw) => {
                let encoded = raw.trim();
                STANDARD
                    .decode(encoded)
                    .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                    .or_else(|_| URL_SAFE.decode(encoded))
                    .or_else(|_| URL_SAFE_NO_PAD.decode(encoded))
                    .ok()
            }
            Value::Array(raw) => raw
                .iter()
                .map(|value| value.as_u64().and_then(|byte| u8::try_from(byte).ok()))
                .collect(),
            _ => None,
        };
        if let Some(bytes) = bytes {
            *bytes_value = Value::String(STANDARD.encode(bytes));
        }
    }
    if let Some(items) = map
        .get_mut("arrayValue")
        .and_then(|array| array.get_mut("values"))
        .and_then(Value::as_array_mut)
    {
        for item in items {
            normalize_json_any_val(item);
        }
    }
    if let Some(items) = map
        .get_mut("kvlistValue")
        .and_then(|list| list.get_mut("values"))
    {
        normalize_json_kvs(items);
    }
}

#[cfg(test)]
mod otlp_json_tests {
    use super::*;

    #[test]
    fn pi_tool_and_finish_reasons_survive_the_http_json_bridge() {
        let body = json!({
            "resourceSpans": [{"scopeSpans": [{"spans": [{
                "traceId": "1202030405060708090a0b0c0d0e0f10",
                "spanId": "1202030405060708",
                "name": "pi.generation",
                "attributes": [
                    {"key": "gen_ai.response.finish_reasons",
                     "value": {"arrayValue": {"values": [{"stringValue": "toolUse"}]}}},
                    {"key": "sp.tool.call_names",
                     "value": {"arrayValue": {"values": [{"value": {"stringValue": "travel_search"}}]}}}
                ]
            }]}]}]
        });

        let decoded = decode_otlp_traces_json(body.to_string().as_bytes()).unwrap();
        let attributes = &decoded.resource_spans[0].scope_spans[0].spans[0].attributes;
        for (attribute, expected) in attributes.iter().zip(["toolUse", "travel_search"]) {
            let Some(any_value::Value::ArrayValue(array)) = attribute
                .value
                .as_ref()
                .and_then(|value| value.value.as_ref())
            else {
                panic!("Expected {} to be an array", attribute.key);
            };
            assert_eq!(
                array.values[0].value,
                Some(any_value::Value::StringValue(expected.into()))
            );
        }
        assert_eq!(attributes.len(), 2);
    }

    #[test]
    fn structured_log_body_keeps_base64_and_legacy_byte_arrays() {
        let body = json!({
            "resourceLogs": [{"scopeLogs": [{"logRecords": [{
                "body": {"kvlistValue": {"values": [{"key": "telemetry", "value": {
                    "arrayValue": {"values": [{"bytesValue": "AAEC"}, {"bytesValue": [3, 4]}]}
                }}]}}
            }]}]}]
        });

        let decoded = decode_otlp_logs_value(body).unwrap();
        let record = &decoded.resource_logs[0].scope_logs[0].log_records[0];
        let Some(any_value::Value::KvlistValue(fields)) =
            record.body.as_ref().and_then(|body| body.value.as_ref())
        else {
            panic!("Expected a structured log body");
        };
        let Some(any_value::Value::ArrayValue(array)) = fields.values[0]
            .value
            .as_ref()
            .and_then(|value| value.value.as_ref())
        else {
            panic!("Expected the log body field to be an array");
        };
        assert_eq!(
            array
                .values
                .iter()
                .map(|item| item.value.clone())
                .collect::<Vec<_>>(),
            [
                Some(any_value::Value::BytesValue(vec![0, 1, 2])),
                Some(any_value::Value::BytesValue(vec![3, 4]))
            ]
        );
    }
}
