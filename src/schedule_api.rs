//! Replay scheduler, WebSocket reverse tunnel, client-driven local replay,
//! MQ pull replay, scheduled tasks, notification channels, and OpenAPI v1 triggers.

use crate::auth::BoundWorkspace;
use crate::compare::{compare_bodies, compare_exchange, CompareInput};
use crate::domain::{
    validate_record_id, validate_target_endpoint, CompareResult, DiffStatus, EntryCapture,
    MockStub, ReplayItemStatus, ReplayPlan, ReplayPlanConfig, ReplayPlanItem, ReplayPlanStatus,
    ServiceName, TargetPayload, TestCase, TestCaseFilter, TestCasePayload, TestCaseSource,
    WorkspaceId,
};
use crate::envelope::{
    common_err, common_ok, envelope_err, envelope_ok, RESPONSE_CODE_EXCEPTION,
    RESPONSE_CODE_NOT_FOUND, RESPONSE_CODE_PARAM_INVALID,
};
use crate::mocker::{strip_replay_headers, MockSettings, RegisterReplaySessionInput};
use crate::repo_control::PinnedMockerQuery;
use crate::routes::ArexState;
use axum::extract::ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::Utc;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelRequestFrame {
    pub request_id: String,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelResponseFrame {
    pub request_id: String,
    #[serde(default = "default_ok_u16", alias = "status")]
    pub status_code: u16,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: String,
}

fn default_ok_u16() -> u16 {
    200
}

type ActiveTunnelKey = (WorkspaceId, String);
type ActiveTunnelEntry = (u64, mpsc::UnboundedSender<String>);

#[derive(Clone, Default)]
pub struct TunnelRegistry {
    active: Arc<DashMap<ActiveTunnelKey, ActiveTunnelEntry>>,
    pending: Arc<DashMap<ActiveTunnelKey, oneshot::Sender<TunnelResponseFrame>>>,
    seq: Arc<std::sync::atomic::AtomicU64>,
}

impl TunnelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn has_tunnel(&self, workspace_id: WorkspaceId, app_id: &str) -> bool {
        self.active
            .contains_key(&(workspace_id, app_id.to_string()))
    }

    pub fn list_tunnels(&self, workspace_id: WorkspaceId) -> Vec<String> {
        let mut apps: Vec<String> = self
            .active
            .iter()
            .filter(|entry| entry.key().0 == workspace_id)
            .map(|entry| entry.key().1.clone())
            .collect();
        apps.sort();
        apps
    }

    pub async fn send_request(
        &self,
        workspace_id: WorkspaceId,
        app_id: &str,
        frame: TunnelRequestFrame,
        timeout: Duration,
    ) -> Result<TunnelResponseFrame, String> {
        let sender = self
            .active
            .get(&(workspace_id, app_id.to_string()))
            .map(|entry| entry.value().1.clone())
            .ok_or_else(|| format!("no active tunnel for `{app_id}` in workspace"))?;

        let req_id = frame.request_id.clone();
        let serialized = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        let (tx, rx) = oneshot::channel();
        self.pending.insert((workspace_id, req_id.clone()), tx);

        if sender.send(serialized).is_err() {
            self.pending.remove(&(workspace_id, req_id));
            return Err(format!("tunnel `{app_id}` disconnected"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => Err(format!("tunnel `{app_id}` closed before replying")),
            Err(_) => {
                self.pending.remove(&(workspace_id, req_id));
                Err(format!("tunnel `{app_id}` timed out waiting for reply"))
            }
        }
    }
}

pub fn schedule_and_tunnel_routes() -> Router<ArexState> {
    Router::new()
        .route("/api/ws/tunnel", get(ws_tunnel_upgrade_handler))
        .route("/api/ws/tunnel/list", get(ws_tunnel_list_handler))
        .route(
            "/api/createPlan",
            get(create_plan_get_handler).post(create_plan_post_handler),
        )
        .route("/api/reRunPlan", post(rerun_plan_handler))
        .route("/api/stopPlan", get(stop_plan_handler))
        .route("/api/progress", get(plan_progress_handler))
        .route("/api/replayPlanSnapshot", get(plan_snapshot_handler))
        .route(
            "/api/plan/{plan_id}/runtimeMetrics",
            get(plan_runtime_metrics_handler),
        )
        .route(
            "/api/replay/pressure/config",
            get(replay_pressure_config_handler),
        )
        .route(
            "/api/createRealTimePlan",
            post(create_realtime_plan_handler),
        )
        .route("/api/queue/control/pause", get(queue_pause_handler))
        .route("/api/queue/control/resume", get(queue_resume_handler))
        .route("/api/queue/control/stop", get(queue_stop_handler))
        .route("/api/queue/control/clear", get(queue_clear_handler))
        .route("/api/queue/control/status", get(queue_status_handler))
        .route(
            "/api/queue/control/remain-count",
            get(queue_remain_count_handler),
        )
        .route(
            "/api/realtime/log/caseStats",
            get(realtime_log_case_stats_handler),
        )
        .route("/api/realtime/log/phases", get(realtime_log_phases_handler))
        .route(
            "/api/realtime/log/sliceDistribution",
            get(realtime_log_slice_dist_handler),
        )
        .route("/api/realtime/log/query", post(realtime_log_query_handler))
        .route("/api/compareCase", post(compare_case_handler))
        .route("/api/queryNoise", get(query_noise_handler))
        .route("/api/excludeNoise", post(exclude_noise_handler))
        .route("/api/updateCaseStatus", post(update_case_status_handler))
        .route(
            "/api/replay/local/queryCaseId",
            post(local_query_case_id_handler),
        )
        .route(
            "/api/replay/local/queryReRunCaseId",
            post(local_query_rerun_case_id_handler),
        )
        .route(
            "/api/replay/local/queryReplaySenderParameters",
            post(local_query_sender_params_handler),
        )
        .route("/api/replay/local/preSend", post(local_pre_send_handler))
        .route("/api/replay/local/postSend", post(local_post_send_handler))
        .route("/api/replay/local/log", post(local_log_handler))
        .route(
            "/api/replay/local/finishPlan",
            get(local_finish_plan_handler),
        )
        .route("/api/replay/mq/poll", post(crate::agent_dispatch::poll))
        .route("/api/replay/mq/ack", post(crate::agent_dispatch::ack))
        .route("/api/scheduledTask/list", get(scheduled_task_list_handler))
        .route("/api/scheduledTask/run", post(scheduled_task_run_handler))
        .route(
            "/api/config/scheduledTask/add",
            post(scheduled_task_add_handler),
        )
        .route(
            "/api/config/scheduledTask/modify",
            post(scheduled_task_modify_handler),
        )
        .route(
            "/api/config/scheduledTask/delete",
            post(scheduled_task_delete_handler),
        )
        .route(
            "/api/config/scheduledTask/updateStatus",
            post(scheduled_task_update_status_handler),
        )
        .route(
            "/api/config/scheduledTask/get/{task_id}",
            get(scheduled_task_get_handler),
        )
        .route(
            "/api/config/scheduledTask/getStatus/{task_id}",
            get(scheduled_task_get_status_handler),
        )
        .route(
            "/api/config/schedule/editList/appId/{app_id}",
            get(schedule_cfg_list_handler),
        )
        .route(
            "/api/config/schedule/useResult/appId/{app_id}",
            get(schedule_cfg_single_handler),
        )
        .route(
            "/api/config/schedule/useResultAsList/appId/{app_id}",
            get(schedule_cfg_list_handler),
        )
        .route(
            "/api/config/schedule/useResultAsListSimple/appId/{app_id}",
            get(schedule_cfg_list_handler),
        )
        .route(
            "/api/config/schedule/useResultAsListSimplePaged/appId/{app_id}",
            get(schedule_cfg_paged_handler),
        )
        .route(
            "/api/config/schedule/modify/{modify_type}",
            post(schedule_cfg_modify_handler),
        )
        .route(
            "/api/config/schedule/batchModify/{modify_type}",
            post(schedule_cfg_batch_modify_handler),
        )
        .route("/vi/schedule/monitor", get(vi_schedule_monitor_handler))
        .route("/vi/schedule/instances", get(vi_schedule_instances_handler))
        .route(
            "/vi/schedule/grafana/apps",
            get(vi_schedule_grafana_apps_handler),
        )
        .route(
            "/api/notification-channels",
            get(notification_channels_list_handler).post(notification_channels_create_handler),
        )
        .route(
            "/api/notification-channels/{id}",
            delete(notification_channels_delete_handler),
        )
        .route(
            "/api/notification-channels/{id}/test",
            post(notification_channels_test_handler),
        )
        .route(
            "/openapi/v1/notification-channels",
            get(notification_channels_list_handler).post(notification_channels_create_handler),
        )
        .route(
            "/openapi/v1/notification-channels/{id}",
            delete(notification_channels_delete_handler),
        )
        .route(
            "/openapi/v1/notification-channels/{id}/test",
            post(notification_channels_test_handler),
        )
        .route(
            "/openapi/v1/replay-triggers",
            post(openapi_replay_trigger_handler),
        )
        .route(
            "/openapi/v1/replay-runs/{plan_id}",
            get(openapi_replay_run_get_handler),
        )
        .route(
            "/openapi/v1/replay-runs/{plan_id}/diagnosis",
            get(openapi_replay_diagnosis_get_handler).post(openapi_replay_diagnosis_post_handler),
        )
        .route(
            "/openapi/v1/replay-runs/{plan_id}/card/resend",
            post(openapi_replay_card_resend_handler),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TunnelUpgradeQuery {
    app: Option<String>,
    app_id: Option<String>,
}

async fn ws_tunnel_upgrade_handler(
    ws: WebSocketUpgrade,
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<TunnelUpgradeQuery>,
) -> Response {
    let raw_app = query
        .app
        .as_deref()
        .or(query.app_id.as_deref())
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_app) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "app query parameter is required"})),
        )
            .into_response();
    };
    let app_key = service_name.as_str().to_string();
    let tunnels = state.tunnels.clone();
    let ws_id = bound.workspace_id;
    // Register the active tunnel channel before returning `101 Switching Protocols` so callers
    // querying `/api/ws/tunnel/list` or dispatching `tunnel://<app>` immediately after upgrade
    // cannot race the spawned WebSocket task.
    let conn_id = tunnels
        .seq
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    tunnels
        .active
        .insert((ws_id, app_key.clone()), (conn_id, tx));

    ws.on_upgrade(move |socket| handle_tunnel_socket(socket, rx, tunnels, ws_id, app_key, conn_id))
}

async fn handle_tunnel_socket(
    socket: WebSocket,
    mut rx: mpsc::UnboundedReceiver<String>,
    tunnels: TunnelRegistry,
    workspace_id: WorkspaceId,
    app_id: String,
    conn_id: u64,
) {
    let (mut sink, mut stream) = socket.split();
    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sink.send(AxumWsMessage::Text(msg.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(frame)) = stream.next().await {
        match frame {
            AxumWsMessage::Text(text) => {
                if let Ok(resp) = serde_json::from_str::<TunnelResponseFrame>(&text) {
                    if let Some((_, waiter)) = tunnels
                        .pending
                        .remove(&(workspace_id, resp.request_id.clone()))
                    {
                        let _ = waiter.send(resp);
                    }
                }
            }
            AxumWsMessage::Close(_) => break,
            _ => {}
        }
    }

    writer.abort();
    tunnels
        .active
        .remove_if(&(workspace_id, app_id), |_, (cid, _)| *cid == conn_id);
}

async fn ws_tunnel_list_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let tunnels = state.tunnels.list_tunnels(bound.workspace_id);
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "tunnels": tunnels,
        })),
    )
        .into_response()
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OperationCaseInfoInput {
    operation_id: Option<String>,
    operation_name: Option<String>,
    #[serde(default)]
    replay_id_list: Vec<String>,
    #[serde(default)]
    trace_id_list: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CreatePlanInput {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    target_env: String,
    plan_name: Option<String>,
    source_provider: Option<String>,
    #[serde(default)]
    case_ids: Vec<String>,
    operation_name: Option<String>,
    replay_plan_type: Option<i32>,
    #[serde(default)]
    _case_source_type: Option<i32>,
    case_source_from: Option<Value>,
    case_source_to: Option<Value>,
    case_count_limit: Option<usize>,
    enable_mock: Option<bool>,
    #[serde(flatten)]
    mock_settings: MockSettings,
    traffic_coloring: Option<BTreeMap<String, String>>,
    #[serde(default)]
    operation_case_info_list: Vec<OperationCaseInfoInput>,
}

enum SchedulePlanError {
    InvalidTarget(String),
    NoCasesFound,
    Other(String),
}

impl std::fmt::Display for SchedulePlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidTarget(msg) => f.write_str(msg),
            Self::NoCasesFound => f.write_str("no test cases found for replay plan"),
            Self::Other(msg) => f.write_str(msg),
        }
    }
}

impl From<SchedulePlanError> for String {
    fn from(err: SchedulePlanError) -> Self {
        err.to_string()
    }
}

#[derive(Debug, Clone, Copy)]
struct ParsedTimeBound {
    epoch_ms: i64,
    widen_naive_tz: bool,
}

fn parse_plan_time_bound(raw: Option<&Value>) -> Option<ParsedTimeBound> {
    let v = raw?;
    if let Some(n) = v.as_i64() {
        return Some(ParsedTimeBound {
            epoch_ms: n,
            widen_naive_tz: false,
        });
    }
    let s = v.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<i64>() {
        return Some(ParsedTimeBound {
            epoch_ms: n,
            widen_naive_tz: false,
        });
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(ParsedTimeBound {
            epoch_ms: dt.timestamp_millis(),
            widen_naive_tz: false,
        });
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        // Legacy schedule API clients format `YYYY-MM-DD HH:MM:SS` in host local time (often GMT+8)
        // without an offset; widen naive bounds by +-9h when querying Rolling and Pinned indices.
        return Some(ParsedTimeBound {
            epoch_ms: naive.and_utc().timestamp_millis(),
            widen_naive_tz: true,
        });
    }
    None
}

fn validate_schedule_target(
    state: &ArexState,
    workspace_id: WorkspaceId,
    raw_target: &str,
    allow_local_scheme: bool,
) -> Result<String, SchedulePlanError> {
    let trimmed = raw_target.trim();
    if let Some(rest) = trimmed.strip_prefix("tunnel://") {
        let tunnel_app = rest.trim().trim_end_matches('/');
        if tunnel_app.is_empty() {
            return Err(SchedulePlanError::InvalidTarget(
                "tunnel target must specify an application id".to_string(),
            ));
        }
        if !state.tunnels.has_tunnel(workspace_id, tunnel_app) {
            return Err(SchedulePlanError::Other(format!(
                "no active WebSocket tunnel for `{tunnel_app}`"
            )));
        }
        return Ok(format!("tunnel://{tunnel_app}"));
    }
    if let Some(host) = crate::agent_dispatch::target(trimmed) {
        if host.is_empty() || host.contains('/') || host.contains(char::is_whitespace) {
            return Err(SchedulePlanError::InvalidTarget(
                "expected a host or *".into(),
            ));
        }
        return Ok(trimmed.to_string());
    }
    if allow_local_scheme && trimmed.starts_with("local://") {
        return Ok(trimmed.to_string());
    }
    validate_target_endpoint(trimmed, state.auth_config.allow_private_targets)
        .map_err(SchedulePlanError::InvalidTarget)
}

fn mocker_records_to_test_case(
    workspace_id: WorkspaceId,
    service_name: &ServiceName,
    trace_id: &str,
    records: &[Value],
    source: TestCaseSource,
) -> Option<TestCase> {
    let entry_rec = records.iter().find(|r| {
        let cat = r
            .get("categoryType")
            .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
            .unwrap_or("");
        crate::mocker::lookup_mock_category(cat)
            .map(|c| c.entry_point)
            .unwrap_or(false)
    })?;

    let op_str = entry_rec
        .get("operationName")
        .and_then(Value::as_str)
        .unwrap_or("/")
        .to_string();
    let req_attrs = entry_rec
        .get("targetRequest")
        .and_then(|tr| tr.get("attributes"));
    let method = req_attrs
        .and_then(|a| a.get("HttpMethod").or_else(|| a.get("method")))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            op_str
                .split_whitespace()
                .next()
                .filter(|m| {
                    matches!(
                        *m,
                        "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS"
                    )
                })
                .map(str::to_string)
        })
        .unwrap_or_else(|| "POST".to_string());
    let base_path = req_attrs
        .and_then(|a| {
            a.get("RequestPath")
                .or_else(|| a.get("path"))
                .or_else(|| a.get("url"))
        })
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| op_str.split_whitespace().nth(1).map(str::to_string))
        .unwrap_or_else(|| {
            if op_str.starts_with('/') {
                op_str.clone()
            } else {
                format!("/{op_str}")
            }
        });
    let query_str = req_attrs
        .and_then(|a| a.get("QueryString"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let path = match query_str {
        Some(qs) if !base_path.contains('?') => {
            format!("{base_path}?{}", qs.trim_start_matches('?'))
        }
        _ => base_path,
    };

    let mut entry_headers = BTreeMap::new();
    if let Some(hdrs_val) = req_attrs.and_then(|a| a.get("Headers")) {
        let parsed_hdrs = match hdrs_val {
            Value::String(s) => serde_json::from_str::<Value>(s).ok(),
            other => Some(other.clone()),
        };
        if let Some(Value::Object(hm)) = parsed_hdrs {
            for (hk, hv) in hm {
                let lower = hk.trim().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "" | "host"
                        | "content-length"
                        | "connection"
                        | "transfer-encoding"
                        | "accept-encoding"
                        | "traceparent"
                        | "tracestate"
                ) {
                    continue;
                }
                if let Some(vs) = hv.as_str().or_else(|| {
                    hv.as_array()
                        .and_then(|arr| arr.first())
                        .and_then(Value::as_str)
                }) {
                    entry_headers.insert(hk, vs.to_string());
                }
            }
        }
    }

    if let Some(batch_no) = req_attrs
        .and_then(|a| a.get("configBatchNo"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry_headers.insert(
            "sp_replay_prepare_dependency".to_string(),
            batch_no.to_string(),
        );
    }

    let category = entry_rec
        .pointer("/categoryType/name")
        .or_else(|| entry_rec.get("categoryType"))
        .and_then(Value::as_str)?;
    let target = entry_rec
        .get("targetRequest")
        .and_then(|r| serde_json::from_value::<TargetPayload>(r.clone()).ok())
        .unwrap_or_default();
    let req_body = entry_rec
        .get("targetRequest")
        .and_then(|tr| tr.get("body"))
        .and_then(Value::as_str)
        .map(|body| {
            if category == "Servlet" {
                crate::otlp_bridge::decode_servlet_request_body_for_replay(body)
            } else {
                body.to_owned()
            }
        });
    if let Some(ref b) = req_body {
        let trimmed_b = b.trim();
        if (trimmed_b.starts_with('{') || trimmed_b.starts_with('['))
            && !entry_headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("content-type"))
        {
            entry_headers.insert("content-type".to_string(), "application/json".to_string());
        }
    }

    let rec_body = entry_rec
        .get("targetResponse")
        .and_then(|tr| tr.get("body"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let rec_status = entry_rec
        .get("targetResponse")
        .and_then(|tr| tr.get("attributes"))
        .and_then(|a| a.get("Status").or_else(|| a.get("HttpStatus")))
        .and_then(Value::as_u64)
        .map(|n| n as u16)
        .unwrap_or(200);

    let entry_id = entry_rec.get("id").and_then(Value::as_str).unwrap_or("");
    let mut mocks = Vec::new();
    for (seq, dep) in records
        .iter()
        .filter(|r| r.get("id").and_then(Value::as_str) != Some(entry_id))
        .enumerate()
    {
        let cat = dep
            .get("categoryType")
            .and_then(|c| c.get("name").and_then(Value::as_str).or_else(|| c.as_str()))
            .unwrap_or("HttpClient")
            .to_string();
        if cat.eq_ignore_ascii_case("Coverage") {
            continue;
        }
        mocks.push(MockStub {
            payload_capture: None,
            id: dep
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("stub-{seq}")),
            category: cat,
            operation_name: dep
                .get("operationName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            sequence: seq as u32,
            target_request: dep
                .get("targetRequest")
                .and_then(|v| serde_json::from_value::<TargetPayload>(v.clone()).ok())
                .unwrap_or_default(),
            target_response: dep
                .get("targetResponse")
                .and_then(|v| serde_json::from_value::<TargetPayload>(v.clone()).ok())
                .unwrap_or_default(),
        });
    }

    let now = entry_rec
        .get("creationTime")
        .and_then(Value::as_i64)
        .and_then(chrono::DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now);
    Some(TestCase {
        workspace_id,
        id: trace_id.to_string(),
        service_name: service_name.clone(),
        operation_name: Some(op_str.clone()),
        title: op_str,
        description: String::new(),
        labels: Vec::new(),
        suite_name: None,
        source,
        source_trace_id: Some(trace_id.to_string()),
        source_session_id: None,
        environment: None,
        version: None,
        payload: TestCasePayload {
            entry: EntryCapture {
                agent: (category != "Servlet")
                    .then(|| crate::domain::AgentEntry::from_target(category, &target)),
                payload_capture: None,
                method,
                path,
                headers: entry_headers,
                request_body: req_body,
                recorded_status: rec_status,
                recorded_headers: BTreeMap::new(),
                recorded_body: rec_body,
                segment_id: entry_rec
                    .get("segmentId")
                    .or_else(|| entry_rec.get("spanId"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            mocks,
        },
        created_at: now,
        updated_at: now,
    })
}

struct CollectCasesQuery<'a> {
    service_name: &'a ServiceName,
    source_provider: Option<&'a str>,
    filter_case_ids: &'a [String],
    operation_name: Option<&'a str>,
    begin_bound: Option<ParsedTimeBound>,
    end_bound: Option<ParsedTimeBound>,
    max_limit: usize,
    settle_recent_otlp: bool,
}

async fn collect_cases_for_service(
    state: &ArexState,
    bound: &BoundWorkspace,
    query: CollectCasesQuery<'_>,
) -> Vec<TestCase> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let workspace_id = bound.workspace_id;
    let mut out = Vec::new();
    let mut seen_ids = std::collections::BTreeSet::new();

    let is_pinned_only = query
        .source_provider
        .is_some_and(|p| p.eq_ignore_ascii_case("Pinned") || p.eq_ignore_ascii_case("AutoPinned"));

    let adj_begin = query.begin_bound.map(|b| {
        if b.widen_naive_tz {
            b.epoch_ms - 32_400_000
        } else {
            b.epoch_ms
        }
    });
    let adj_end = query.end_bound.map(|e| {
        if e.widen_naive_tz {
            e.epoch_ms + 32_400_000
        } else {
            e.epoch_ms
        }
    });

    if !is_pinned_only {
        let rolling_limit = if query.filter_case_ids.is_empty() {
            // Multiple operations without explicit case ids filter post-query in run_create_plan.
            query.max_limit.max(1000).clamp(1, 5000)
        } else {
            query
                .max_limit
                .max(query.filter_case_ids.len())
                .clamp(1, 5000)
        };
        let rolling_idx = repo
            .list_rolling_case_index(
                workspace_id,
                &crate::repo_control::RollingCaseQuery {
                    service_name: Some(query.service_name.as_str().to_string()),
                    case_ids: (!query.filter_case_ids.is_empty())
                        .then(|| query.filter_case_ids.to_vec()),
                    operation_name: query.operation_name.map(str::to_string),
                    begin_time: if query.filter_case_ids.is_empty() {
                        adj_begin
                    } else {
                        None
                    },
                    end_time: if query.filter_case_ids.is_empty() {
                        adj_end
                    } else {
                        None
                    },
                    limit: rolling_limit,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();

        let matched_rolling: Vec<_> = rolling_idx
            .into_iter()
            .filter(|idx| {
                if !query.filter_case_ids.is_empty()
                    && !query.filter_case_ids.contains(&idx.trace_id)
                    && !query.filter_case_ids.contains(&idx.record_id)
                {
                    return false;
                }
                if query.filter_case_ids.is_empty() {
                    if let (Some(b), Some(e)) = (adj_begin, adj_end) {
                        if idx.creation_time < b || idx.creation_time > e {
                            return false;
                        }
                    }
                }
                true
            })
            .collect();

        if query.settle_recent_otlp {
            let newest_unsettled_ms = matched_rolling
                .iter()
                .filter(|idx| {
                    !state
                        .recent_traces
                        .has_dependency(workspace_id, &idx.trace_id)
                })
                .map(|idx| idx.creation_time)
                .max();
            if let Some(newest_ms) = newest_unsettled_ms {
                let age_ms = Utc::now().timestamp_millis() - newest_ms;
                if (0..3_000).contains(&age_ms) {
                    tokio::time::sleep(Duration::from_millis((3_000 - age_ms) as u64)).await;
                }
            }
        }

        for idx in matched_rolling {
            if out.len() >= query.max_limit {
                break;
            }
            if seen_ids.contains(&idx.trace_id) {
                continue;
            }
            let trace_mockers = crate::otlp_bridge::load_rolling_mockers_for_trace_for_service(
                state,
                bound,
                &idx.trace_id,
                Some(query.service_name.as_str()),
            )
            .await;
            let placeholder_only = !trace_mockers.is_empty()
                && trace_mockers
                    .iter()
                    .all(crate::otlp_bridge::is_lean_rolling_placeholder);
            let missing_expected = state.recent_traces.has_missing_records(
                workspace_id,
                &idx.trace_id,
                Some(query.service_name.as_str()),
                &trace_mockers,
            );
            if placeholder_only || missing_expected {
                if let Ok(Some(existing)) = repo.get_test_case(workspace_id, &idx.trace_id).await {
                    seen_ids.insert(idx.trace_id.clone());
                    out.push(existing);
                    continue;
                }
            }
            if let Some(synthesized) = mocker_records_to_test_case(
                workspace_id,
                query.service_name,
                &idx.trace_id,
                &trace_mockers,
                TestCaseSource::Pinned,
            ) {
                if synthesized.payload.mocks.is_empty() {
                    if let Ok(Some(existing)) =
                        repo.get_test_case(workspace_id, &idx.trace_id).await
                    {
                        if !existing.payload.mocks.is_empty() {
                            seen_ids.insert(idx.trace_id.clone());
                            out.push(existing);
                            continue;
                        }
                    }
                }
                seen_ids.insert(idx.trace_id.clone());
                let persisted = if placeholder_only || missing_expected {
                    synthesized
                } else {
                    repo.upsert_test_case(&synthesized)
                        .await
                        .unwrap_or(synthesized)
                };
                out.push(persisted);
            }
        }
    }

    let pinned_rows = repo
        .list_pinned_mockers(
            workspace_id,
            &PinnedMockerQuery {
                provider: query
                    .source_provider
                    .filter(|p| !p.eq_ignore_ascii_case("Rolling"))
                    .map(str::to_string),
                service_name: Some(query.service_name.as_str().to_string()),
                operation_name: query.operation_name.map(str::to_string),
                begin_time: if query.filter_case_ids.is_empty() {
                    adj_begin
                } else {
                    None
                },
                end_time: if query.filter_case_ids.is_empty() {
                    adj_end
                } else {
                    None
                },
                limit: 2000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();

    let mut by_trace: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for row in pinned_rows {
        by_trace
            .entry(row.trace_id.clone())
            .or_default()
            .push(row.payload);
    }

    for (trace_id, records) in by_trace {
        if out.len() >= query.max_limit {
            break;
        }
        if seen_ids.contains(&trace_id) {
            continue;
        }
        if !query.filter_case_ids.is_empty() && !query.filter_case_ids.contains(&trace_id) {
            continue;
        }
        if let Some(synthesized) = mocker_records_to_test_case(
            workspace_id,
            query.service_name,
            &trace_id,
            &records,
            TestCaseSource::Pinned,
        ) {
            seen_ids.insert(trace_id);
            let persisted = repo
                .upsert_test_case(&synthesized)
                .await
                .unwrap_or(synthesized);
            out.push(persisted);
        }
    }

    if query.begin_bound.is_none() || !query.filter_case_ids.is_empty() {
        if let Ok(saved_cases) = repo
            .list_test_cases(
                workspace_id,
                &TestCaseFilter {
                    service_name: Some(query.service_name.clone()),
                    operation_name: query.operation_name.map(str::to_string),
                    limit: 500,
                    ..Default::default()
                },
            )
            .await
        {
            for tc in saved_cases {
                if out.len() >= query.max_limit {
                    break;
                }
                if seen_ids.contains(&tc.id)
                    || tc
                        .source_trace_id
                        .as_ref()
                        .is_some_and(|tid| seen_ids.contains(tid))
                {
                    continue;
                }
                if !query.filter_case_ids.is_empty()
                    && !query.filter_case_ids.contains(&tc.id)
                    && tc
                        .source_trace_id
                        .as_ref()
                        .map(|tid| !query.filter_case_ids.contains(tid))
                        .unwrap_or(true)
                {
                    continue;
                }
                seen_ids.insert(tc.id.clone());
                out.push(tc);
            }
        }
    }

    out
}

async fn prepare_dispatch(
    state: &ArexState,
    plan: &ReplayPlan,
    case: &TestCase,
    recorded_tid: &str,
    replay_id: &str,
    coloring_headers: Option<&BTreeMap<String, String>>,
) -> anyhow::Result<BTreeMap<String, String>> {
    state.sessions.register_plan_session(
        RegisterReplaySessionInput {
            workspace_id: plan.workspace_id,
            replay_id: replay_id.to_string(),
            trace_id: Some(recorded_tid),
            service_name: plan.service_name.clone(),
            case_id: case.id.clone(),
            stubs: case.payload.mocks.clone(),
            policies: &[],
            ignore_dependencies: plan.config.ignore_dependencies,
        },
        &plan.config.mock_settings,
        plan.config
            .case_operation_ids
            .get(&case.id)
            .map(String::as_str)
            .or(case.operation_name.as_deref())
            .unwrap_or_default(),
    )?;

    let mut headers = case.payload.entry.headers.clone();
    if let Some(ch) = coloring_headers {
        for (ck, cv) in ch {
            headers.insert(ck.clone(), cv.clone());
        }
    }
    strip_replay_headers(&mut headers);
    headers.retain(|k, _| {
        !matches!(
            k.trim().to_ascii_lowercase().as_str(),
            "traceparent"
                | "tracestate"
                | "sp-record-id"
                | "arex-record-id"
                | "sp-schedule-replay"
                | "sp-replay-id"
                | "sp-segment-id"
        )
    });
    headers.insert(
        "traceparent".to_string(),
        format!("00-{recorded_tid}-{replay_id}-01"),
    );
    headers.insert(
        "tracestate".to_string(),
        format!("sp=mode:replay;tid:{recorded_tid};rid:{replay_id}"),
    );
    let key = state
        .require_arex_repo()?
        .replay_key(plan.workspace_id)
        .await?;
    headers.insert(
        crate::replay_signature::HEADER.into(),
        key.sign(replay_id, recorded_tid, plan.service_name.as_str())?,
    );
    headers.insert("sp-record-id".to_string(), recorded_tid.to_string());
    headers.insert("arex-record-id".to_string(), recorded_tid.to_string());
    headers.insert("sp-schedule-replay".to_string(), "true".to_string());
    headers.insert("sp-replay-id".to_string(), replay_id.to_owned());
    if let Some(seg_id) = case
        .payload
        .entry
        .segment_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        headers.insert("sp-segment-id".to_string(), seg_id.to_string());
    }

    Ok(headers)
}

async fn execute_schedule_plan_cases(
    state: &ArexState,
    bound: &BoundWorkspace,
    plan: &ReplayPlan,
    cases: &[TestCase],
    coloring_headers: Option<&BTreeMap<String, String>>,
) -> Result<(ReplayPlan, Vec<ReplayPlanItem>, Vec<CompareResult>), String> {
    let repo = state.require_arex_repo().map_err(|e| e.to_string())?;
    let workspace_id = bound.workspace_id;
    let policies = repo
        .list_replay_policies(workspace_id, Some(&plan.service_name), None)
        .await
        .map_err(|e| e.to_string())?;
    let compare_specs = crate::policy_api::load_applicable_compare_specs(
        state,
        bound,
        Some(plan.service_name.as_str()),
        Some(&plan.id),
    )
    .await;

    let mut running_plan = repo
        .update_replay_plan_status(workspace_id, &plan.id, ReplayPlanStatus::Running)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| plan.clone());

    let mut items = Vec::with_capacity(cases.len());
    let mut results = Vec::with_capacity(cases.len());
    let mut any_error =
        crate::agent_dispatch::target(&plan.target_endpoint).is_some() && cases.is_empty();

    for case in cases {
        if crate::agent_dispatch::target(&plan.target_endpoint).is_some()
            && repo
                .get_replay_plan(workspace_id, &plan.id)
                .await
                .map_err(|e| e.to_string())?
                .is_none_or(|p| p.status == ReplayPlanStatus::Stopped)
        {
            break;
        }
        let item_id = format!("item-{}", Uuid::new_v4().simple());
        let replay_id = Uuid::new_v4().simple().to_string()[..16].to_string();
        let fallback_trace_hex = Uuid::new_v4().simple().to_string();
        let recorded_tid = case
            .source_trace_id
            .as_deref()
            .filter(|s| s.len() == 32 && s.chars().all(|c| c.is_ascii_hexdigit()))
            .or_else(|| {
                (case.id.len() == 32 && case.id.chars().all(|c| c.is_ascii_hexdigit()))
                    .then_some(case.id.as_str())
            })
            .unwrap_or(&fallback_trace_hex);

        let running_item = repo
            .upsert_replay_plan_item(&ReplayPlanItem {
                workspace_id,
                id: item_id.clone(),
                plan_id: plan.id.clone(),
                case_id: case.id.clone(),
                status: ReplayItemStatus::Running,
                replay_trace_id: Some(replay_id.clone()),
                error_message: None,
                updated_at: Utc::now(),
            })
            .await
            .map_err(|e| e.to_string())?;

        let headers = prepare_dispatch(
            state,
            plan,
            case,
            recorded_tid,
            &replay_id,
            coloring_headers,
        )
        .await
        .map_err(|e| e.to_string())?;

        if crate::agent_dispatch::target(&plan.target_endpoint).is_some() {
            let error = state
                .agent_dispatch
                .send(repo, plan, case, headers)
                .await
                .err();
            any_error |= error.is_some();
            let item = repo
                .upsert_replay_plan_item(&ReplayPlanItem {
                    status: if error.is_some() {
                        ReplayItemStatus::Error
                    } else {
                        ReplayItemStatus::Passed
                    },
                    error_message: error.map(|e| e.to_string()),
                    updated_at: Utc::now(),
                    ..running_item
                })
                .await
                .map_err(|e| e.to_string())?;
            items.push(item);
            continue;
        }

        let entry_path = if case.payload.entry.path.starts_with('/') {
            case.payload.entry.path.clone()
        } else {
            format!("/{}", case.payload.entry.path)
        };

        let app_key = plan.service_name.as_str();
        let dispatch_outcome: Result<(u16, String), String> =
            if let Some(tunnel_app) = plan.target_endpoint.strip_prefix("tunnel://") {
                let frame = TunnelRequestFrame {
                    request_id: format!("treq-{}", Uuid::new_v4().simple()),
                    method: case.payload.entry.method.clone(),
                    path: entry_path.clone(),
                    headers,
                    body: case.payload.entry.request_body.clone().unwrap_or_default(),
                };
                state
                    .tunnels
                    .send_request(workspace_id, tunnel_app, frame, Duration::from_secs(15))
                    .await
                    .map(|reply| (reply.status_code, reply.body))
            } else {
                let mut tunnel_result: Option<Result<(u16, String), String>> = None;
                if state.tunnels.has_tunnel(workspace_id, app_key) {
                    let frame = TunnelRequestFrame {
                        request_id: format!("treq-{}", Uuid::new_v4().simple()),
                        method: case.payload.entry.method.clone(),
                        path: entry_path.clone(),
                        headers: headers.clone(),
                        body: case.payload.entry.request_body.clone().unwrap_or_default(),
                    };
                    match state
                        .tunnels
                        .send_request(workspace_id, app_key, frame, Duration::from_secs(15))
                        .await
                    {
                        Ok(reply) => tunnel_result = Some(Ok((reply.status_code, reply.body))),
                        Err(e)
                            if e.contains("disconnected")
                                || e.contains("closed")
                                || e.contains("no active tunnel") =>
                        {
                            tunnel_result = None;
                        }
                        Err(e) => tunnel_result = Some(Err(e)),
                    }
                }

                if let Some(tr) = tunnel_result {
                    tr
                } else {
                    let target_url = format!(
                        "{}{}",
                        plan.target_endpoint.trim_end_matches('/'),
                        entry_path
                    );
                    let method = Method::from_bytes(case.payload.entry.method.as_bytes())
                        .unwrap_or(Method::POST);
                    let mut req_builder = state.http_client.request(method, &target_url);
                    for (k, v) in &headers {
                        req_builder = req_builder.header(k, v);
                    }
                    if let Some(ref b) = case.payload.entry.request_body {
                        req_builder = req_builder.body(b.clone());
                    }
                    match req_builder.send().await {
                        Ok(resp) => {
                            let code = resp.status().as_u16();
                            let txt = resp.text().await.map_err(|e| e.to_string())?;
                            Ok((code, txt))
                        }
                        Err(e) => Err(e.to_string()),
                    }
                }
            };

        let log_msg = match &dispatch_outcome {
            Ok((code, _)) => format!("softprobe replay dispatched {entry_path} -> HTTP {code}"),
            Err(err) => format!("softprobe replay dispatch error on {entry_path}: {err}"),
        };
        crate::otlp_bridge::emit_backend_replay_log(
            &state.thelake,
            &bound.workspace_auth,
            recorded_tid,
            &replay_id,
            Some(&plan.id),
            Some(&item_id),
            log_msg,
        )
        .await;

        let finished_session =
            state
                .sessions
                .snapshot_session(workspace_id, &replay_id, Some(recorded_tid));
        let unrecorded = finished_session
            .as_ref()
            .map(|s| s.unrecorded_dependencies.as_slice())
            .unwrap_or(&[]);

        match dispatch_outcome {
            Ok((actual_status, actual_body)) => {
                let replay_now_ms = Utc::now().timestamp_millis();
                let record_ms = Some(case.created_at.timestamp_millis());
                let adv_rules = crate::compare::AdvancedCompareRules::from_policy_specs(
                    &compare_specs,
                    case.operation_name.as_deref(),
                );
                let mut outcome = compare_exchange(
                    &CompareInput {
                        operation_name: case.operation_name.as_deref(),
                        expected_status: case.payload.entry.recorded_status,
                        actual_status,
                        expected_body: case.payload.entry.recorded_body.as_deref(),
                        actual_body: Some(&actual_body),
                        unrecorded_dependencies: unrecorded,
                    },
                    &policies,
                );
                outcome.diffs = crate::compare::filter_schedule_diffs_with_defaults(
                    outcome.diffs,
                    &adv_rules,
                    record_ms,
                    Some(replay_now_ms),
                );
                outcome.status = if outcome.diffs.is_empty() {
                    DiffStatus::Match
                } else {
                    DiffStatus::Mismatch
                };
                let item_status = match outcome.status {
                    DiffStatus::Match => ReplayItemStatus::Passed,
                    DiffStatus::Mismatch => ReplayItemStatus::DiffFailed,
                    DiffStatus::Error => ReplayItemStatus::Error,
                };
                let saved_item = repo
                    .upsert_replay_plan_item(&ReplayPlanItem {
                        status: item_status,
                        updated_at: Utc::now(),
                        ..running_item
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                let saved_cmp = repo
                    .insert_compare_result(&CompareResult {
                        workspace_id,
                        id: format!("cmp-{}", Uuid::new_v4().simple()),
                        plan_id: plan.id.clone(),
                        item_id: saved_item.id.clone(),
                        case_id: case.id.clone(),
                        diff_status: outcome.status,
                        diffs: outcome.diffs,
                        created_at: Utc::now(),
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                items.push(saved_item);
                results.push(saved_cmp);
            }
            Err(err_msg) => {
                any_error = true;
                let saved_item = repo
                    .upsert_replay_plan_item(&ReplayPlanItem {
                        status: ReplayItemStatus::Error,
                        error_message: Some(err_msg),
                        updated_at: Utc::now(),
                        ..running_item
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                let saved_cmp = repo
                    .insert_compare_result(&CompareResult {
                        workspace_id,
                        id: format!("cmp-{}", Uuid::new_v4().simple()),
                        plan_id: plan.id.clone(),
                        item_id: saved_item.id.clone(),
                        case_id: case.id.clone(),
                        diff_status: DiffStatus::Error,
                        diffs: Vec::new(),
                        created_at: Utc::now(),
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                items.push(saved_item);
                results.push(saved_cmp);
            }
        }
    }

    let final_status = if any_error {
        ReplayPlanStatus::Failed
    } else {
        ReplayPlanStatus::Completed
    };
    running_plan = repo
        .update_replay_plan_status(workspace_id, &plan.id, final_status)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or(running_plan);

    Ok((running_plan, items, results))
}

async fn collect_plan_cases(
    state: &ArexState,
    bound: &BoundWorkspace,
    service_name: &ServiceName,
    input: &CreatePlanInput,
    local: bool,
) -> Vec<TestCase> {
    let mut filter_ids = input.case_ids.clone();
    let mut op_names_from_list: Vec<String> = Vec::new();
    for op_info in &input.operation_case_info_list {
        for rid in &op_info.replay_id_list {
            if !rid.trim().is_empty() {
                filter_ids.push(rid.trim().to_string());
            }
        }
        for tid in &op_info.trace_id_list {
            if !tid.trim().is_empty() {
                filter_ids.push(tid.trim().to_string());
            }
        }
        if let Some(op_n) = op_info
            .operation_name
            .as_deref()
            .or(op_info.operation_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !op_names_from_list.iter().any(|existing| existing == op_n) {
                op_names_from_list.push(op_n.to_string());
            }
        }
    }
    let op_filter = input.operation_name.clone().or_else(|| {
        if filter_ids.is_empty() && op_names_from_list.len() == 1 {
            op_names_from_list.first().cloned()
        } else {
            None
        }
    });

    let effective_provider = input.source_provider.clone().or_else(|| {
        if input.replay_plan_type == Some(2) {
            Some("Pinned".to_string())
        } else {
            None
        }
    });
    let begin_bound = parse_plan_time_bound(input.case_source_from.as_ref());
    let end_bound = parse_plan_time_bound(input.case_source_to.as_ref());
    let (default_limit, cap) = if local { (200, 1000) } else { (500, 2000) };
    let output_limit = input
        .case_count_limit
        .unwrap_or(default_limit)
        .clamp(1, cap);
    let max_limit = if filter_ids.is_empty() && op_names_from_list.len() > 1 {
        cap
    } else {
        output_limit
    };

    let mut cases = collect_cases_for_service(
        state,
        bound,
        CollectCasesQuery {
            service_name,
            source_provider: effective_provider.as_deref(),
            filter_case_ids: &filter_ids,
            operation_name: op_filter.as_deref(),
            begin_bound,
            end_bound,
            max_limit,
            settle_recent_otlp: !local && filter_ids.is_empty(),
        },
    )
    .await;
    if filter_ids.is_empty() && op_names_from_list.len() > 1 {
        cases.retain(|c| {
            c.operation_name
                .as_deref()
                .is_some_and(|op| op_names_from_list.iter().any(|want| want == op))
        });
        cases.truncate(output_limit);
    }

    cases
}

// A client-supplied operation ID may be opaque and distinct from its display
// name. Resolve it against the selected cases once, then keep the binding on
// the plan for local sends, tunnel dispatch, and retries.
fn bind_operation_ids(
    input: &CreatePlanInput,
    cases: &[TestCase],
) -> anyhow::Result<BTreeMap<String, String>> {
    let mut ids = BTreeMap::new();
    for case in cases {
        let mut selected = None;
        for info in &input.operation_case_info_list {
            let Some(id) = info
                .operation_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            let matches = if info.trace_id_list.is_empty() && info.replay_id_list.is_empty() {
                case.operation_name.as_deref()
                    == Some(info.operation_name.as_deref().unwrap_or(id).trim())
            } else {
                info.trace_id_list
                    .iter()
                    .chain(&info.replay_id_list)
                    .any(|entry| {
                        entry.trim() == case.id
                            || Some(entry.trim()) == case.source_trace_id.as_deref()
                    })
            };
            if matches {
                anyhow::ensure!(
                    selected.is_none_or(|previous| previous == id),
                    "Conflicting operation IDs for case {}",
                    case.id
                );
                selected = Some(id);
            }
        }
        if let Some(op) = selected.or(case.operation_name.as_deref()) {
            ids.insert(case.id.clone(), op.to_string());
        }
    }
    input.mock_settings.validate(
        input.enable_mock == Some(false),
        ids.values().map(String::as_str),
    )?;
    Ok(ids)
}

async fn run_create_plan(
    state: &ArexState,
    bound: &BoundWorkspace,
    input: CreatePlanInput,
) -> Result<(ReplayPlan, Vec<ReplayPlanItem>, Vec<CompareResult>), SchedulePlanError> {
    let repo = state
        .require_arex_repo()
        .map_err(|e| SchedulePlanError::Other(e.to_string()))?;
    let service_name =
        ServiceName::parse(&input.app_id).map_err(|e| SchedulePlanError::Other(e.to_string()))?;
    let target_endpoint =
        validate_schedule_target(state, bound.workspace_id, &input.target_env, false)?;

    let cases = collect_plan_cases(state, bound, &service_name, &input, false).await;

    let requires_non_empty = input.replay_plan_type.is_some()
        || input.case_source_from.is_some()
        || !input.operation_case_info_list.is_empty()
        || crate::agent_dispatch::target(&target_endpoint).is_some();
    if cases.is_empty() && requires_non_empty {
        return Err(SchedulePlanError::NoCasesFound);
    }

    let plan_id = format!("plan-{}", Uuid::new_v4().simple());
    let now = Utc::now();
    let ignore_deps = input.enable_mock == Some(false);
    let case_operation_ids =
        bind_operation_ids(&input, &cases).map_err(|e| SchedulePlanError::Other(e.to_string()))?;
    let mut mock_settings = input.mock_settings;
    mock_settings
        .pin(repo, bound.workspace_id, &service_name)
        .await
        .map_err(|e| SchedulePlanError::Other(e.to_string()))?;
    let plan = repo
        .upsert_replay_plan(&ReplayPlan {
            workspace_id: bound.workspace_id,
            id: plan_id.clone(),
            service_name: service_name.clone(),
            status: ReplayPlanStatus::Pending,
            target_endpoint: target_endpoint.clone(),
            config: ReplayPlanConfig {
                plan_name: input.plan_name,
                case_ids: cases.iter().map(|c| c.id.clone()).collect(),
                ignore_dependencies: ignore_deps,
                mock_settings,
                case_operation_ids,
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        })
        .await
        .map_err(|e| SchedulePlanError::Other(e.to_string()))?;

    let op_list: Vec<Value> = cases
        .iter()
        .filter_map(|c| {
            Some((
                plan.config.case_operation_ids.get(&c.id)?,
                c.operation_name.as_deref()?,
            ))
        })
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .map(|(id, name)| json!({"operationId": id, "operationName": name}))
        .collect();
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("plan_meta:{plan_id}"),
            "plan_meta",
            Some(service_name.as_str()),
            Some(&plan_id),
            &json!({
                "planId": plan_id,
                "appId": service_name.as_str(),
                "targetEnv": target_endpoint,
                "trafficColoring": input.traffic_coloring.clone().unwrap_or_default(),
                "operationList": op_list,
            }),
        )
        .await;

    if crate::agent_dispatch::target(&target_endpoint).is_some() {
        let (state, bound, queued) = (state.clone(), bound.clone(), plan.clone());
        tokio::spawn(async move {
            if let Err(err) = execute_schedule_plan_cases(
                &state,
                &bound,
                &queued,
                &cases,
                input.traffic_coloring.as_ref(),
            )
            .await
            {
                tracing::error!(plan_id=%queued.id, %err, "agent dispatch failed");
                if let Some(repo) = state.arex_repo() {
                    let _ = repo
                        .update_replay_plan_status(
                            bound.workspace_id,
                            &queued.id,
                            ReplayPlanStatus::Failed,
                        )
                        .await;
                }
            }
        });
        return Ok((plan, Vec::new(), Vec::new()));
    }

    execute_schedule_plan_cases(state, bound, &plan, &cases, input.traffic_coloring.as_ref())
        .await
        .map_err(SchedulePlanError::Other)
}

fn format_create_plan_response(
    res: Result<(ReplayPlan, Vec<ReplayPlanItem>, Vec<CompareResult>), SchedulePlanError>,
) -> Response {
    match res {
        Ok((plan, items, _)) => common_ok(json!({
            "replayPlanId": plan.id,
            "planId": plan.id,
            "reasonCode": 0,
            "status": plan.status,
            "totalCaseCount": plan.config.case_ids.len().max(items.len()),
        })),
        Err(SchedulePlanError::InvalidTarget(msg)) => (
            StatusCode::OK,
            Json(json!({
                "result": 2,
                "desc": msg,
                "data": {"reasonCode": 104},
            })),
        )
            .into_response(),
        Err(SchedulePlanError::NoCasesFound) => (
            StatusCode::OK,
            Json(json!({
                "result": 2,
                "desc": "no recorded cases found",
                "data": {"reasonCode": 200},
            })),
        )
            .into_response(),
        Err(SchedulePlanError::Other(msg)) => common_err(msg),
    }
}

async fn create_plan_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(input): Json<CreatePlanInput>,
) -> Response {
    format_create_plan_response(run_create_plan(&state, &bound, input).await)
}

async fn create_plan_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(input): Query<CreatePlanInput>,
) -> Response {
    format_create_plan_response(run_create_plan(&state, &bound, input).await)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ReRunPlanRequest {
    #[serde(default)]
    plan_id: String,
    target_env: Option<String>,
}

async fn rerun_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ReRunPlanRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(mut plan) = repo
        .get_replay_plan(bound.workspace_id, req.plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return common_err("replay plan not found");
    };

    if let Some(ref override_target) = req.target_env {
        match validate_schedule_target(&state, bound.workspace_id, override_target, false) {
            Ok(validated) => {
                plan.target_endpoint = validated;
                plan.updated_at = Utc::now();
                let _ = repo.upsert_replay_plan(&plan).await;
            }
            Err(SchedulePlanError::InvalidTarget(msg) | SchedulePlanError::Other(msg)) => {
                return common_err(msg)
            }
            Err(SchedulePlanError::NoCasesFound) => return common_err("no cases found"),
        }
    }

    let cases = collect_cases_for_service(
        &state,
        &bound,
        CollectCasesQuery {
            service_name: &plan.service_name,
            source_provider: None,
            filter_case_ids: &plan.config.case_ids,
            operation_name: None,
            begin_bound: None,
            end_bound: None,
            max_limit: 500,
            settle_recent_otlp: false,
        },
    )
    .await;

    match execute_schedule_plan_cases(&state, &bound, &plan, &cases, None).await {
        Ok((updated, items, _)) => common_ok(json!({
            "replayPlanId": updated.id,
            "planId": updated.id,
            "totalCaseCount": items.len(),
        })),
        Err(msg) => common_err(msg),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PlanIdQuery {
    #[serde(default)]
    plan_id: String,
    real_count: Option<usize>,
}

async fn stop_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if query.plan_id.trim().is_empty() {
        return common_err("planId is required");
    }
    match repo
        .update_replay_plan_status(
            bound.workspace_id,
            query.plan_id.trim(),
            ReplayPlanStatus::Stopped,
        )
        .await
    {
        Ok(Some(_)) => {
            state
                .agent_dispatch
                .cancel(bound.workspace_id, query.plan_id.trim());
            common_ok(true)
        }
        Ok(None) => common_err("replay plan not found"),
        Err(err) => common_err(err.to_string()),
    }
}

async fn plan_progress_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, query.plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return common_err("replay plan not found");
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, &plan.id)
        .await
        .unwrap_or_default();
    let total = items.len();
    let finished = items
        .iter()
        .filter(|i| {
            !matches!(
                i.status,
                ReplayItemStatus::Pending | ReplayItemStatus::Running
            )
        })
        .count();
    let percent = if matches!(
        plan.status,
        ReplayPlanStatus::Completed | ReplayPlanStatus::Failed | ReplayPlanStatus::Stopped
    ) {
        100.0
    } else if total == 0 {
        0.0
    } else {
        (finished as f64 / total as f64) * 100.0
    };
    common_ok(json!({
        "planId": plan.id,
        "status": plan.status,
        "totalCount": total,
        "finishedCount": finished,
        "percent": percent,
        "lastUpdateTime": plan.updated_at.timestamp_millis(),
    }))
}

async fn plan_snapshot_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let pid = query.plan_id.trim();
    if pid.is_empty() {
        return common_err("planId is required");
    }
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, pid)
        .await
        .ok()
        .flatten()
    else {
        return common_err("replay plan not found");
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, &plan.id)
        .await
        .unwrap_or_default();
    let results = repo
        .list_compare_results(bound.workspace_id, Some(&plan.id), None, 500)
        .await
        .unwrap_or_default();
    let meta = repo
        .get_control_config(bound.workspace_id, &format!("plan_meta:{}", plan.id))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload);
    let coloring = meta
        .as_ref()
        .and_then(|m| m.get("trafficColoring").cloned())
        .unwrap_or_else(|| json!({}));
    let op_list = meta
        .as_ref()
        .and_then(|m| m.get("operationList").cloned())
        .unwrap_or_else(|| json!([]));
    common_ok(json!({
        "planId": plan.id,
        "appId": plan.service_name.as_str(),
        "targetEnv": plan.target_endpoint,
        "trafficColoring": coloring,
        "operationList": op_list,
        "plan": plan,
        "items": items,
        "results": results,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RuntimeMetricsQuery {
    window_sec: Option<u64>,
}

async fn plan_runtime_metrics_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Query(q): Query<RuntimeMetricsQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let pid = plan_id.trim();
    if pid.is_empty() {
        return common_err("planId required");
    }
    let items = repo
        .list_replay_plan_items(bound.workspace_id, pid)
        .await
        .unwrap_or_default();
    let passed = items
        .iter()
        .filter(|i| i.status == ReplayItemStatus::Passed)
        .count();
    let failed = items
        .iter()
        .filter(|i| {
            matches!(
                i.status,
                ReplayItemStatus::DiffFailed | ReplayItemStatus::Error
            )
        })
        .count();
    let window_sec = q.window_sec.unwrap_or(30).max(10);
    let ratio = if items.is_empty() {
        1.0
    } else {
        passed as f64 / items.len() as f64
    };
    common_ok(json!({
        "planId": pid,
        "windowSec": window_sec,
        "avgDispatchRps": items.len() as f64 / window_sec as f64,
        "inFlight": 0,
        "successRatioWindow": ratio,
        "persistedSnapshot": true,
        "totalCases": items.len(),
        "passedCases": passed,
        "failedCases": failed,
        "sendQps": items.len(),
    }))
}

async fn replay_pressure_config_handler(_bound: BoundWorkspace) -> Response {
    common_ok(json!({
        "maxConcurrency": 20,
        "sendMaxQps": 50,
        "autoThrottle": true,
        "allowFixedRpsMode": true,
        "allowSpeedMultiplierTune": true,
        "maxTotalRpsCap": 500,
        "maxSpeedMultiplier": 10.0,
        "minSpeedMultiplier": 0.1,
    }))
}

async fn create_realtime_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(input): Json<CreatePlanInput>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&input.app_id) else {
        return common_err("appId is required");
    };
    let queue_id = format!("rt_queue:{}", service_name.as_str());
    match run_create_plan(&state, &bound, input).await {
        Ok((plan, items, _)) => {
            let _ = repo
                .upsert_control_config(
                    bound.workspace_id,
                    &queue_id,
                    "realtime_queue",
                    Some(service_name.as_str()),
                    Some(&plan.id),
                    &json!({
                        "appId": service_name.as_str(),
                        "planId": plan.id,
                        "status": "RUNNING",
                        "remainCount": 0,
                        "processedCount": items.len(),
                    }),
                )
                .await;
            common_ok(json!({
                "replayPlanId": plan.id,
                "planId": plan.id,
                "status": "RUNNING",
            }))
        }
        Err(SchedulePlanError::InvalidTarget(msg) | SchedulePlanError::Other(msg)) => {
            common_err(msg)
        }
        Err(SchedulePlanError::NoCasesFound) => common_err("no cases found"),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct QueueControlQuery {
    app_id: Option<String>,
}

async fn update_queue_state(
    state: &ArexState,
    bound: &BoundWorkspace,
    app_id: Option<&str>,
    new_status: &str,
    clear_remain: bool,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc = app_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let id = format!("rt_queue:{svc}");
    let mut payload = repo
        .get_control_config(bound.workspace_id, &id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": svc, "remainCount": 0}));
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("status".to_string(), json!(new_status));
        if clear_remain {
            obj.insert("remainCount".to_string(), json!(0));
        }
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "realtime_queue",
            Some(svc),
            Some(svc),
            &payload,
        )
        .await;
    common_ok(payload)
}

async fn queue_pause_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    update_queue_state(&state, &bound, q.app_id.as_deref(), "PAUSED", false).await
}

async fn queue_resume_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    update_queue_state(&state, &bound, q.app_id.as_deref(), "RUNNING", false).await
}

async fn queue_stop_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    update_queue_state(&state, &bound, q.app_id.as_deref(), "STOPPED", false).await
}

async fn queue_clear_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    update_queue_state(&state, &bound, q.app_id.as_deref(), "IDLE", true).await
}

async fn queue_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc = q
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let id = format!("rt_queue:{svc}");
    let payload = repo
        .get_control_config(bound.workspace_id, &id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": svc, "status": "IDLE", "remainCount": 0}));
    common_ok(payload)
}

async fn queue_remain_count_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<QueueControlQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc = q
        .app_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let id = format!("rt_queue:{svc}");
    let remain = repo
        .get_control_config(bound.workspace_id, &id)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.payload.get("remainCount").and_then(Value::as_u64))
        .unwrap_or(0);
    common_ok(remain)
}

async fn realtime_log_case_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, q.plan_id.trim())
        .await
        .unwrap_or_default();
    common_ok(json!({
        "planId": q.plan_id,
        "total": items.len(),
        "passed": items.iter().filter(|i| i.status == ReplayItemStatus::Passed).count(),
        "failed": items.iter().filter(|i| i.status != ReplayItemStatus::Passed).count(),
    }))
}

async fn realtime_log_phases_handler(
    _bound: BoundWorkspace,
    Query(q): Query<PlanIdQuery>,
) -> Response {
    common_ok(json!({
        "planId": q.plan_id,
        "phases": ["LOAD_CASES", "SEND_REPLAY", "COMPARE", "FINISH"],
    }))
}

async fn realtime_log_slice_dist_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, q.plan_id.trim())
        .await
        .unwrap_or_default();
    common_ok(json!({
        "planId": q.plan_id,
        "slices": [{"sliceIndex": 0, "count": items.len()}],
    }))
}

async fn realtime_log_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body.get("planId").and_then(Value::as_str);
    let logs = repo
        .list_replay_audit_events(bound.workspace_id, "local_replay_log", plan_id, None, 200)
        .await
        .unwrap_or_default();
    common_ok(json!({
        "logs": logs.into_iter().map(|l| l.payload).collect::<Vec<_>>(),
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CompareCaseRequest {
    app_id: Option<String>,
    operation_name: Option<String>,
    base_msg: Option<String>,
    test_msg: Option<String>,
}

async fn compare_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<CompareCaseRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc_opt = req
        .app_id
        .as_deref()
        .and_then(|s| ServiceName::parse(s).ok());
    let policies = repo
        .list_replay_policies(bound.workspace_id, svc_opt.as_ref(), None)
        .await
        .unwrap_or_default();
    let outcome = compare_bodies(
        req.base_msg.as_deref(),
        req.test_msg.as_deref(),
        &policies,
        req.operation_name.as_deref(),
    );
    common_ok(json!({
        "diffResultCode": if outcome.diffs.is_empty() { 0 } else { 1 },
        "diffs": outcome.diffs,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct NoiseQuery {
    plan_id: Option<String>,
    app_id: Option<String>,
}

async fn query_noise_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<NoiseQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "noise_exclusion", q.app_id.as_deref())
        .await
        .unwrap_or_default();
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|r| match q.plan_id.as_deref() {
            Some(pid) if !pid.is_empty() => {
                r.payload.get("planId").and_then(Value::as_str) == Some(pid)
            }
            _ => true,
        })
        .map(|r| r.payload)
        .collect();
    common_ok(json!({
        "interfaceNoiseItemList": filtered,
        "items": filtered,
    }))
}

async fn exclude_noise_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let id = format!("noise:{}", Uuid::new_v4().simple());
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "noise_exclusion",
            app_id,
            body.get("fieldPath").and_then(Value::as_str),
            &body,
        )
        .await
    {
        Ok(_) => common_ok(true),
        Err(err) => common_err(err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateCaseStatusRequest {
    #[serde(default)]
    plan_id: String,
    #[serde(default)]
    case_id: String,
    #[serde(default)]
    status: i32,
}

async fn update_case_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<UpdateCaseStatusRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if req.plan_id.trim().is_empty() || req.case_id.trim().is_empty() {
        return common_err("planId and caseId are required");
    }
    let items = repo
        .list_replay_plan_items(bound.workspace_id, req.plan_id.trim())
        .await
        .unwrap_or_default();
    let mapped_status = match req.status {
        0 | 2 => ReplayItemStatus::Passed,
        1 => ReplayItemStatus::DiffFailed,
        _ => ReplayItemStatus::Error,
    };
    for mut item in items {
        if item.case_id == req.case_id {
            item.status = mapped_status;
            item.updated_at = Utc::now();
            let _ = repo.upsert_replay_plan_item(&item).await;
        }
    }
    common_ok(true)
}

async fn local_query_case_id_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(input): Json<CreatePlanInput>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&input.app_id) else {
        return common_err("appId is required");
    };
    let target = if input.target_env.trim().is_empty() {
        "local://cli".to_string()
    } else {
        input.target_env.trim().to_string()
    };
    if let Err(msg) = validate_schedule_target(&state, bound.workspace_id, &target, true) {
        return common_err(msg);
    }

    let cases = collect_plan_cases(&state, &bound, &service_name, &input, true).await;
    let case_ids: Vec<String> = cases.iter().map(|c| c.id.clone()).collect();
    let case_operation_ids = match bind_operation_ids(&input, &cases) {
        Ok(ids) => ids,
        Err(err) => return common_err(err.to_string()),
    };
    let ignore_dependencies = input.enable_mock == Some(false);
    let mut mock_settings = input.mock_settings;
    if let Err(e) = mock_settings
        .pin(repo, bound.workspace_id, &service_name)
        .await
    {
        return common_err(e.to_string());
    }
    let plan_id = format!("lplan-{}", Uuid::new_v4().simple());
    let now = Utc::now();

    if let Err(err) = repo
        .upsert_replay_plan(&ReplayPlan {
            workspace_id: bound.workspace_id,
            id: plan_id.clone(),
            service_name,
            status: ReplayPlanStatus::Running,
            target_endpoint: target,
            config: ReplayPlanConfig {
                plan_name: input.plan_name,
                case_ids: case_ids.clone(),
                ignore_dependencies,
                mock_settings,
                case_operation_ids,
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        })
        .await
    {
        return common_err(err.to_string());
    }

    common_ok(json!({
        "replayPlanId": plan_id,
        "planId": plan_id,
        "replayCaseBatchInfos": [{"caseIds": case_ids}],
    }))
}

async fn local_query_rerun_case_id_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ReRunPlanRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, req.plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return common_err("replay plan not found");
    };
    common_ok(json!({
        "replayPlanId": plan.id,
        "planId": plan.id,
        "replayCaseBatchInfos": [{"caseIds": plan.config.case_ids}],
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LocalSenderParamsRequest {
    #[serde(default)]
    plan_id: String,
    #[serde(default)]
    case_ids: Vec<String>,
}

async fn local_query_sender_params_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<LocalSenderParamsRequest>,
) -> Response {
    if req.case_ids.is_empty() {
        return common_err("caseIds must not be empty");
    }
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(Some(plan)) = repo.get_replay_plan(bound.workspace_id, &req.plan_id).await else {
        return common_err("replay plan not found");
    };
    if req
        .case_ids
        .iter()
        .any(|id| !plan.config.case_ids.contains(id))
    {
        return common_err("case not selected by this plan");
    }
    let cases = collect_cases_for_service(
        &state,
        &bound,
        CollectCasesQuery {
            service_name: &plan.service_name,
            source_provider: None,
            filter_case_ids: &req.case_ids,
            operation_name: None,
            begin_bound: None,
            end_bound: None,
            max_limit: req.case_ids.len().clamp(1, 1000),
            settle_recent_otlp: false,
        },
    )
    .await;
    let mut params = BTreeMap::new();
    for case in cases {
        let replay_id = Uuid::new_v4().simple().to_string()[..16].to_owned();
        let fallback_tid = Uuid::new_v4().simple().to_string();
        let tid = case
            .source_trace_id
            .as_deref()
            .filter(|v| v.len() == 32 && v.bytes().all(|c| c.is_ascii_hexdigit()))
            .unwrap_or(&fallback_tid);
        let headers = match prepare_dispatch(&state, &plan, &case, tid, &replay_id, None).await {
            Ok(headers) => headers,
            Err(e) => return common_err(e.to_string()),
        };
        let sender = json!({
            "recordId": case.id,
            "traceId": tid,
            "appId": plan.service_name.as_str(),
            "planId": plan.id,
            "url": plan.target_endpoint,
            "method": case.payload.entry.method,
            "operation": case.payload.entry.path,
            "headers": headers,
            "message": case.payload.entry.request_body,
        });
        let encoded = match crate::mocker::encode_zstd_json(&sender) {
            Ok(bytes) => STANDARD.encode(bytes),
            Err(e) => return common_err(e.to_string()),
        };
        let item = ReplayPlanItem {
            workspace_id: bound.workspace_id,
            id: format!("litem-{replay_id}"),
            plan_id: plan.id.clone(),
            case_id: case.id.clone(),
            status: ReplayItemStatus::Pending,
            replay_trace_id: Some(replay_id.clone()),
            error_message: None,
            updated_at: Utc::now(),
        };
        if let Err(e) = repo.upsert_replay_plan_item(&item).await {
            state
                .sessions
                .finish_session(bound.workspace_id, &replay_id, Some(tid));
            return common_err(e.to_string());
        }
        params.insert(case.id, encoded);
    }
    common_ok(json!({"replaySenderParametersMap": params}))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LocalPreSendRequest {
    #[serde(default)]
    plan_id: String,
    #[serde(default)]
    case_id: String,
}

async fn local_pre_send_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<LocalPreSendRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(items) = repo
        .list_replay_plan_items(bound.workspace_id, req.plan_id.trim())
        .await
    else {
        return common_err("replay plan not found");
    };
    let Some(item) = items
        .iter()
        .filter(|item| item.case_id == req.case_id && item.status == ReplayItemStatus::Pending)
        .max_by_key(|item| item.updated_at)
    else {
        return common_err("case not prepared");
    };
    let Some(replay_id) = item.replay_trace_id.as_deref() else {
        return common_err("case has no replay ID");
    };
    if !state
        .sessions
        .contains_replay_session(bound.workspace_id, replay_id)
    {
        return common_err("replay binding expired");
    }
    common_ok(replay_id)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LocalPostSendRequest {
    #[serde(default)]
    plan_id: String,
    #[serde(default)]
    case_id: String,
    replay_id: Option<String>,
    #[serde(default = "default_ok_u16")]
    status_code: u16,
    response_body: Option<String>,
}

async fn local_post_send_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<LocalPostSendRequest>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, req.plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return common_err("replay plan not found");
    };
    let cases = collect_cases_for_service(
        &state,
        &bound,
        CollectCasesQuery {
            service_name: &plan.service_name,
            source_provider: None,
            filter_case_ids: std::slice::from_ref(&req.case_id),
            operation_name: None,
            begin_bound: None,
            end_bound: None,
            max_limit: 10,
            settle_recent_otlp: false,
        },
    )
    .await;
    let policies = repo
        .list_replay_policies(bound.workspace_id, Some(&plan.service_name), None)
        .await
        .unwrap_or_default();

    let Some(rid) = req.replay_id.as_deref() else {
        return common_err("replayId is required");
    };
    let Ok(items) = repo
        .list_replay_plan_items(bound.workspace_id, &plan.id)
        .await
    else {
        return common_err("replay plan not found");
    };
    let Some(item) = items.into_iter().find(|item| {
        item.case_id == req.case_id
            && item.replay_trace_id.as_deref() == Some(rid)
            && item.status == ReplayItemStatus::Pending
    }) else {
        return common_err("case not prepared for this replay");
    };
    let Some(finished) = state.sessions.finish_session(bound.workspace_id, rid, None) else {
        return common_err("replay binding expired");
    };
    let unrecorded = finished.unrecorded_dependencies.as_slice();

    let (expected_status, expected_body, op_name) = match cases.first() {
        Some(c) => (
            c.payload.entry.recorded_status,
            c.payload.entry.recorded_body.clone(),
            c.operation_name.clone(),
        ),
        None => (200, None, None),
    };

    let outcome = compare_exchange(
        &CompareInput {
            operation_name: op_name.as_deref(),
            expected_status,
            actual_status: req.status_code,
            expected_body: expected_body.as_deref(),
            actual_body: req.response_body.as_deref(),
            unrecorded_dependencies: unrecorded,
        },
        &policies,
    );
    let item_status = match outcome.status {
        DiffStatus::Match => ReplayItemStatus::Passed,
        DiffStatus::Mismatch => ReplayItemStatus::DiffFailed,
        DiffStatus::Error => ReplayItemStatus::Error,
    };
    let item_id = item.id;
    let _ = repo
        .upsert_replay_plan_item(&ReplayPlanItem {
            workspace_id: bound.workspace_id,
            id: item_id.clone(),
            plan_id: plan.id.clone(),
            case_id: req.case_id.clone(),
            status: item_status,
            replay_trace_id: Some(rid.to_string()),
            error_message: None,
            updated_at: Utc::now(),
        })
        .await;
    let _ = repo
        .insert_compare_result(&CompareResult {
            workspace_id: bound.workspace_id,
            id: format!("lcmp-{}", Uuid::new_v4().simple()),
            plan_id: plan.id,
            item_id,
            case_id: req.case_id,
            diff_status: outcome.status,
            diffs: outcome.diffs.clone(),
            created_at: Utc::now(),
        })
        .await;

    common_ok(json!({
        "passed": outcome.status == DiffStatus::Match,
        "diffs": outcome.diffs,
    }))
}

async fn local_log_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body.get("planId").and_then(Value::as_str);
    let id = format!("llog:{}", Uuid::new_v4().simple());
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &id,
            "local_replay_log",
            body.get("appId").and_then(Value::as_str),
            plan_id,
            None,
            &body,
        )
        .await;
    common_ok(true)
}

async fn local_finish_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<PlanIdQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if q.plan_id.trim().is_empty() {
        return common_err("planId is required");
    }
    let _ = repo
        .update_replay_plan_status(
            bound.workspace_id,
            q.plan_id.trim(),
            ReplayPlanStatus::Completed,
        )
        .await;
    common_ok(json!({
        "planId": q.plan_id,
        "realCount": q.real_count.unwrap_or(0),
        "completed": true,
    }))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppIdFilterQuery {
    app_id: Option<String>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn scheduled_task_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<AppIdFilterQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            "scheduled_task",
            q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        )
        .await
        .unwrap_or_default();
    let list: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(list)
}

async fn scheduled_task_add_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    if let Some(target_env) = body
        .get("targetEnv")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Err(msg) = validate_schedule_target(&state, bound.workspace_id, target_env, false) {
            return envelope_err(RESPONSE_CODE_PARAM_INVALID, msg);
        }
    }
    let task_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("st-{}", Uuid::new_v4().simple()));
    let cfg_key = format!("scheduled_task:{task_id}");
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(task_id));
        obj.entry("enabled".to_string())
            .or_insert_with(|| json!(true));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_key,
            "scheduled_task",
            Some(service_name.as_str()),
            Some(&task_id),
            &body,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn scheduled_task_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    scheduled_task_add_handler(State(state), bound, Json(body)).await
}

async fn scheduled_task_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(task_id) = body
        .get("id")
        .or_else(|| body.get("taskId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "id is required");
    };
    let cfg_key = format!("scheduled_task:{task_id}");
    let deleted = repo
        .delete_control_configs(bound.workspace_id, Some(&cfg_key), None)
        .await
        .unwrap_or(0);
    envelope_ok(deleted > 0)
}

async fn scheduled_task_update_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(task_id) = body
        .get("id")
        .or_else(|| body.get("taskId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "id is required");
    };
    let cfg_key = format!("scheduled_task:{task_id}");
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_key)
        .await
        .ok()
        .flatten()
    else {
        return envelope_err(RESPONSE_CODE_NOT_FOUND, "scheduled task not found");
    };
    let mut payload = existing.payload;
    if let Some(obj) = payload.as_object_mut() {
        if let Some(en) = body.get("enabled") {
            obj.insert("enabled".to_string(), en.clone());
        }
        if let Some(st) = body.get("status") {
            obj.insert("status".to_string(), st.clone());
        }
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_key,
            "scheduled_task",
            existing.service_name.as_deref(),
            Some(task_id),
            &payload,
        )
        .await
    {
        Ok(saved) => envelope_ok(saved.payload),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn scheduled_task_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(task_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_key = format!("scheduled_task:{}", task_id.trim());
    match repo.get_control_config(bound.workspace_id, &cfg_key).await {
        Ok(Some(rec)) => envelope_ok(rec.payload),
        Ok(None) => envelope_err(RESPONSE_CODE_NOT_FOUND, "scheduled task not found"),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn scheduled_task_get_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(task_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_key = format!("scheduled_task:{}", task_id.trim());
    match repo.get_control_config(bound.workspace_id, &cfg_key).await {
        Ok(Some(rec)) => {
            let enabled = rec
                .payload
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            envelope_ok(json!({
                "id": task_id,
                "enabled": enabled,
                "status": if enabled { "ENABLED" } else { "DISABLED" },
            }))
        }
        Ok(None) => envelope_err(RESPONSE_CODE_NOT_FOUND, "scheduled task not found"),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn scheduled_task_run_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(task_id) = body
        .get("taskId")
        .or_else(|| body.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return common_err("taskId is required");
    };
    let cfg_key = format!("scheduled_task:{task_id}");
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_key)
        .await
        .ok()
        .flatten()
    else {
        return common_err("scheduled task not found");
    };
    let app_id = rec
        .payload
        .get("appId")
        .and_then(Value::as_str)
        .or(rec.service_name.as_deref())
        .unwrap_or_default()
        .to_string();
    let target_env = rec
        .payload
        .get("targetEnv")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    match run_create_plan(
        &state,
        &bound,
        CreatePlanInput {
            app_id,
            target_env,
            plan_name: Some(format!("scheduled:{task_id}")),
            ..Default::default()
        },
    )
    .await
    {
        Ok((plan, _, _)) => common_ok(json!({
            "taskId": task_id,
            "replayPlanId": plan.id,
            "planId": plan.id,
        })),
        Err(msg) => common_err(msg),
    }
}

async fn schedule_cfg_single_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "schedule", Some(service_name.as_str()))
        .await
        .unwrap_or_default();
    let item = rows
        .into_iter()
        .next()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": service_name.as_str(), "sendMaxQps": 20}));
    envelope_ok(item)
}

async fn schedule_cfg_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "schedule", Some(service_name.as_str()))
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn schedule_cfg_paged_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Query(q): Query<AppIdFilterQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Ok(service_name) = ServiceName::parse(&app_id) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid appId");
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "schedule", Some(service_name.as_str()))
        .await
        .unwrap_or_default();
    let page = q.page.unwrap_or(1).max(1);
    let page_size = q.page_size.unwrap_or(20).clamp(1, 200);
    let total = rows.len();
    let items: Vec<Value> = rows
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .map(|r| r.payload)
        .collect();
    envelope_ok(json!({
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": items,
    }))
}

async fn schedule_cfg_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(modify_type): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Ok(service_name) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("schedule:{}", service_name.as_str()));
    if modify_type.eq_ignore_ascii_case("DELETE") {
        let deleted = repo
            .delete_control_configs(bound.workspace_id, Some(&id), Some(service_name.as_str()))
            .await
            .unwrap_or(0);
        return envelope_ok(deleted > 0);
    }
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(id));
    }
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &id,
            "schedule",
            Some(service_name.as_str()),
            Some(service_name.as_str()),
            &body,
        )
        .await
    {
        Ok(_) => envelope_ok(true),
        Err(err) => envelope_err(RESPONSE_CODE_EXCEPTION, err.to_string()),
    }
}

async fn schedule_cfg_batch_modify_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(modify_type): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let raw_app = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let Ok(service_name) = ServiceName::parse(raw_app) else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "appId is required");
    };
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![body.clone()]);
    let mut updated = 0_usize;
    for (idx, mut item) in items.into_iter().enumerate() {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("schedule:{}:{idx}", service_name.as_str()));
        if modify_type.eq_ignore_ascii_case("DELETE") {
            let _ = repo
                .delete_control_configs(bound.workspace_id, Some(&id), Some(service_name.as_str()))
                .await;
            updated += 1;
        } else {
            if let Some(obj) = item.as_object_mut() {
                obj.insert("id".to_string(), json!(id));
                obj.entry("appId".to_string())
                    .or_insert_with(|| json!(service_name.as_str()));
            }
            if repo
                .upsert_control_config(
                    bound.workspace_id,
                    &id,
                    "schedule",
                    Some(service_name.as_str()),
                    Some(&id),
                    &item,
                )
                .await
                .is_ok()
            {
                updated += 1;
            }
        }
    }
    envelope_ok(updated)
}

async fn vi_schedule_monitor_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let tunnels = state.tunnels.list_tunnels(bound.workspace_id);
    envelope_ok(json!({
        "status": "UP",
        "activeTunnels": tunnels.len(),
    }))
}

async fn vi_schedule_instances_handler(
    _state: State<ArexState>,
    _bound: BoundWorkspace,
) -> Response {
    envelope_ok(json!([
        {
            "instanceId": "softprobe-server-0",
            "role": "unified-scheduler",
            "status": "UP"
        }
    ]))
}

async fn vi_schedule_grafana_apps_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let apps = repo
        .list_service_registry(bound.workspace_id)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.service_name.as_str().to_string())
        .collect::<Vec<_>>();
    envelope_ok(apps)
}

async fn notification_channels_list_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "notification_channel", None)
        .await
        .unwrap_or_default();
    let list: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    common_ok(list)
}

async fn notification_channels_create_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let ch_id = match body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match validate_record_id("id", raw, 128) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"result": 2, "error": e.to_string()})),
                )
                    .into_response()
            }
        },
        None => format!("nc-{}", Uuid::new_v4().simple()),
    };

    if let Some(url) = body.get("webhookUrl").and_then(Value::as_str) {
        if let Err(msg) = validate_target_endpoint(url, state.auth_config.allow_private_targets) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"result": 2, "error": msg})),
            )
                .into_response();
        }
    }

    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(ch_id));
    }
    let cfg_key = format!("notification_channel:{ch_id}");
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_key,
            "notification_channel",
            None,
            Some(&ch_id),
            &body,
        )
        .await
    {
        Ok(saved) => (
            StatusCode::OK,
            Json(json!({
                "result": 1,
                "id": ch_id,
                "data": saved.payload,
            })),
        )
            .into_response(),
        Err(err) => common_err(err.to_string()),
    }
}

async fn notification_channels_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_key = format!("notification_channel:{}", id.trim());
    let deleted = repo
        .delete_control_configs(bound.workspace_id, Some(&cfg_key), None)
        .await
        .unwrap_or(0);
    common_ok(deleted > 0)
}

async fn notification_channels_test_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_key = format!("notification_channel:{}", id.trim());
    let Some(rec) = repo
        .get_control_config(bound.workspace_id, &cfg_key)
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"result": 2, "error": "notification channel not found"})),
        )
            .into_response();
    };
    if let Some(url) = rec.payload.get("webhookUrl").and_then(Value::as_str) {
        if let Err(err) = state
            .http_client
            .post(url)
            .json(&json!({"event": "notification_channel.test", "channelId": id}))
            .send()
            .await
        {
            return common_err(err.to_string());
        }
    }
    common_ok(json!({"tested": true, "channelId": id}))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OpenApiTriggerRequest {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    target_env: String,
    git_sha: Option<String>,
    plan_name: Option<String>,
}

async fn openapi_replay_trigger_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<OpenApiTriggerRequest>,
) -> Response {
    if let Err(err) = validate_schedule_target(&state, bound.workspace_id, &req.target_env, false) {
        let msg = err.to_string();
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"result": 2, "desc": msg, "error": msg})),
        )
            .into_response();
    }
    let name = req
        .plan_name
        .or_else(|| req.git_sha.map(|sha| format!("ci:{sha}")));
    match run_create_plan(
        &state,
        &bound,
        CreatePlanInput {
            app_id: req.app_id,
            target_env: req.target_env,
            plan_name: name,
            ..Default::default()
        },
    )
    .await
    {
        Ok((plan, items, _)) => (
            StatusCode::OK,
            Json(json!({
                "result": 1,
                "planId": plan.id,
                "data": {
                    "planId": plan.id,
                    "status": plan.status,
                    "totalCaseCount": items.len(),
                }
            })),
        )
            .into_response(),
        Err(err) => {
            let msg = err.to_string();
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"result": 2, "desc": msg, "error": msg})),
            )
                .into_response()
        }
    }
}

async fn openapi_replay_run_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"result": 2, "error": "replay run not found"})),
        )
            .into_response();
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, &plan.id)
        .await
        .unwrap_or_default();
    common_ok(json!({
        "planId": plan.id,
        "status": plan.status,
        "totalCases": items.len(),
        "items": items,
    }))
}

async fn openapi_replay_diagnosis_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"result": 2, "error": "replay run not found"})),
        )
            .into_response();
    };
    let cfg_key = format!("openapi_diag:{}", plan.id);
    match repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_key,
            "openapi_diagnosis",
            Some(plan.service_name.as_str()),
            Some(&plan.id),
            &body,
        )
        .await
    {
        Ok(saved) => common_ok(saved.payload),
        Err(err) => common_err(err.to_string()),
    }
}

async fn openapi_replay_diagnosis_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_key = format!("openapi_diag:{}", plan_id.trim());
    let payload = repo
        .get_control_config(bound.workspace_id, &cfg_key)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"planId": plan_id, "summary": ""}));
    common_ok(payload)
}

async fn openapi_replay_card_resend_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(plan) = repo
        .get_replay_plan(bound.workspace_id, plan_id.trim())
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"result": 2, "error": "replay run not found"})),
        )
            .into_response();
    };
    let channels = repo
        .list_control_configs(bound.workspace_id, "notification_channel", None)
        .await
        .unwrap_or_default();
    let mut delivered = 0_usize;
    for ch in channels {
        if let Some(url) = ch.payload.get("webhookUrl").and_then(Value::as_str) {
            if state
                .http_client
                .post(url)
                .json(&json!({"event": "replay.card", "planId": plan.id, "status": plan.status}))
                .send()
                .await
                .is_ok()
            {
                delivered += 1;
            }
        }
    }
    common_ok(json!({
        "planId": plan.id,
        "deliveredChannels": delivered,
    }))
}
