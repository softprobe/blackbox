use crate::auth::{ArexAuthMode, BoundWorkspace};
use crate::crypto::is_workspace_uuid as is_valid_workspace_uuid;
use crate::gateway::admin_api_routes;
use crate::gateway::config::explorer_path_for_origin;
use crate::gateway::middleware::{
    resolve_mcp_caller_workspace_auth, GatewayAppState, McpWorkspaceOverride,
};
use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, StatusCode};
use chrono::{DateTime, Duration, Utc};
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use serde_json::{json, Map, Value};
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use tower::ServiceExt;
use url::form_urlencoded;
use uuid::Uuid;

use super::semantic_actions::{
    downstream_http_labels, format_semantic_actions_timeline, infer_semantic_actions_from_spans,
    mobile_platform, parse_attr_map, strip_sp_json_prefix,
};

pub fn is_blackbox_core_tool_name(name: &str) -> bool {
    blackbox_tool_defs()
        .iter()
        .any(|t| t.get("name").and_then(Value::as_str) == Some(name))
}

pub fn is_cloud_only_tool(name: &str) -> bool {
    matches!(
        name,
        "list_workspaces"
            | "select_workspace"
            | "list_ingestion_keys"
            | "create_ingestion_key"
            | "get_ingestion_key"
            | "rotate_ingestion_key"
            | "bootstrap_project"
            | "list_lisa_instances"
            | "provision_lisa_instance"
            | "manage_lisa_instance"
    )
}

fn blackbox_tool_defs() -> Vec<Value> {
    vec![
            tool_def("whoami", "Return current authenticated user, active workspace_id, role, and membership list.", json!({"type":"object","properties":{},"additionalProperties":false}), true, false, true, false),
            tool_def("list_workspaces", "List workspaces accessible to the authenticated user along with selected workspace_id.", json!({"type":"object","properties":{},"additionalProperties":false}), true, false, true, false),
            tool_def("select_workspace", "Switch the active workspace for subsequent tool calls.", json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}), false, false, true, false),
            tool_def("search_sessions", "Search recorded Blackbox sessions within a bounded UTC time window.", json!({"type":"object","properties":{"from_time":{"type":"string"},"to_time":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"agent_name":{"type":"string"},"model_name":{"type":"string"},"user_id":{"type":"string"},"has_errors":{"type":"boolean"},"order_by":{"type":"string","enum":["start_time","error_count","duration","total_tokens","total_cost"]},"order":{"type":"string","enum":["asc","desc"]},"service":{"type":"string"},"agent_id":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":100},"cursor":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("get_session", "Get summary and details for a recorded Blackbox session_id.", json!({"type":"object","properties":{"session_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"include_spans":{"type":"boolean"},"workspace_id":{"type":"string"}},"required":["session_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("get_session_spans", "List spans belonging to session_id with HTTP body coalescing and normalized titles. Omits screen recordings.", json!({"type":"object","properties":{"session_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"service":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":200},"cursor":{"type":"string"},"workspace_id":{"type":"string"}},"required":["session_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("get_session_ui_recording", "Read the browser screen recording for session_id. Returns playback batches and events. A screen recording is not a span or a trace.", json!({"type":"object","properties":{"session_id":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":200},"workspace_id":{"type":"string"}},"required":["session_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("search_spans", "Search spans across the active workspace within a bounded UTC time window. Omits screen recordings.", json!({"type":"object","properties":{"from_time":{"type":"string"},"to_time":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"service":{"type":"string","description":"Exact service name"},"session_id":{"type":"string"},"trace_id":{"type":"string"},"span_types":{"type":"string"},"span_type":{"type":"string"},"model_name":{"type":"string"},"user_id":{"type":"string"},"name":{"type":"string","description":"Exact stored span name"},"status":{"type":"string","description":"OTLP status: unset, ok, or error"},"limit":{"type":"integer","minimum":1,"maximum":100},"cursor":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("get_span", "Fetch full attributes, input, output, and coalesced HTTP body payloads for one span_id.", json!({"type":"object","properties":{"span_id":{"type":"string"},"session_id":{"type":"string"},"trace_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"workspace_id":{"type":"string"}},"required":["span_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("search_traces", "Search traces via Tempo TraceQL filters and time range. Replay traces are excluded by default.", json!({"type":"object","properties":{"query":{"type":"string"},"include_replay":{"type":"boolean","description":"Include Arex replay alongside recorded traffic."},"from_time":{"type":"string"},"to_time":{"type":"string"},"min_duration":{"type":"string"},"max_duration":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":100},"start":{"type":"string"},"end":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("list_trace_tags", "List available trace search tag names.", json!({"type":"object","properties":{"from_time":{"type":"string"},"to_time":{"type":"string"},"start":{"type":"string"},"end":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("list_trace_tag_values", "List observed values for a specific trace search tag name.", json!({"type":"object","properties":{"tag":{"type":"string"},"from_time":{"type":"string"},"to_time":{"type":"string"},"start":{"type":"string"},"end":{"type":"string"},"workspace_id":{"type":"string"}},"required":["tag"],"additionalProperties":false}), true, false, true, false),
            tool_def("get_trace", "Retrieve spans for one trace_id with HTTP body spans coalesced.", json!({"type":"object","properties":{"trace_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"session_id":{"type":"string"},"limit":{"type":"integer","minimum":1},"cursor":{"type":"string"},"workspace_id":{"type":"string"}},"required":["trace_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("logs_by_session", "Fetch OpenTelemetry logs correlated with session_id.", json!({"type":"object","properties":{"session_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":500},"workspace_id":{"type":"string"}},"required":["session_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("logs_by_trace", "Fetch OpenTelemetry logs correlated with trace_id.", json!({"type":"object","properties":{"trace_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":500},"workspace_id":{"type":"string"}},"required":["trace_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("list_services", "List observed service.name values in the selected Softprobe workspace.", json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("list_agents", "List observed agent.name values from telemetry in the selected Softprobe workspace.", json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("list_ingestion_keys", "List workspace Ingestion Keys (masked prefix, name, default flag, created_at).", json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("create_ingestion_key", "Create a new Ingestion Key for telemetry ingest in the workspace.", json!({"type":"object","properties":{"name":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), false, false, false, false),
            tool_def("get_ingestion_key", "Reveal the workspace default or named Ingestion Key plaintext secret.", json!({"type":"object","properties":{"key_id":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("rotate_ingestion_key", "Rotate an existing Ingestion Key, issuing a new plaintext secret.", json!({"type":"object","properties":{"key_id":{"type":"string"},"workspace_id":{"type":"string"}},"required":["key_id"],"additionalProperties":false}), false, false, false, false),
            tool_def("bootstrap_project", "Provision or reuse a workspace and reveal its Default Workspace Ingestion Key in one call for telemetry setup.", json!({"type":"object","properties":{"project_name":{"type":"string"},"agent_name":{"type":"string"},"framework":{"type":"string"},"environment":{"type":"string"},"workspace_id":{"type":"string"}},"additionalProperties":false}), false, false, true, false),
            tool_def("get_session_semantic_actions", "Extract UI action timeline, folded browser HTTP calls, and correlated backend traces for session_id.", json!({"type":"object","properties":{"session_id":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"include_passive":{"type":"boolean"},"max_actions":{"type":"integer","minimum":1,"maximum":200},"format":{"type":"string","enum":["text","json"]},"workspace_id":{"type":"string"}},"required":["session_id"],"additionalProperties":false}), true, false, true, false),
            tool_def("list_lisa_instances", "List all persistent Lisa AI QA computer instances belonging to the active workspace.", json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"additionalProperties":false}), true, false, true, false),
            tool_def("provision_lisa_instance", "Provision a persistent Lisa AI QA computer instance for the active workspace, pre-wired with Blackbox MCP access.", json!({"type":"object","properties":{"name":{"type":"string"},"idle_timeout_sec":{"type":"integer"},"plugins":{"type":"object"},"env":{"type":"object"},"schedules":{"type":"array","items":{"type":"object"}},"boot":{"type":"boolean"}},"required":["name"],"additionalProperties":false}), false, false, false, false),
        tool_def("manage_lisa_instance", "Wake, sleep, update schedules or idle timeout, or delete a workspace Lisa AI QA computer instance.", json!({"type":"object","properties":{"instance_id":{"type":"string"},"action":{"type":"string","enum":["wake","sleep","update_schedule","delete"]},"idle_timeout_sec":{"type":"integer"},"schedules":{"type":"array","items":{"type":"object"}}},"required":["instance_id","action"],"additionalProperties":false}), false, true, false, false),
    ]
}

pub fn mcp_tools_list_filtered(
    include_blackbox: bool,
    auth_mode: ArexAuthMode,
    extra_tools: &[Value],
) -> Value {
    let mut tools: Vec<Value> = if include_blackbox {
        blackbox_tool_defs()
            .into_iter()
            .filter(|tool| {
                let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
                auth_mode != ArexAuthMode::Local || !is_cloud_only_tool(name)
            })
            .collect()
    } else {
        Vec::new()
    };
    tools.extend(extra_tools.iter().cloned());
    json!({ "tools": tools })
}

pub fn mcp_tools_list() -> Value {
    mcp_tools_list_filtered(true, ArexAuthMode::Supabase, &[])
}

fn tool_def(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only: bool,
    destructive: bool,
    idempotent: bool,
    open_world: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "title": name.replace('_', " "),
            "readOnlyHint": read_only,
            "destructiveHint": destructive,
            "idempotentHint": idempotent,
            "openWorldHint": open_world,
        }
    })
}

pub fn is_valid_safe_telemetry_id(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty()
        && t.len() <= 200
        && !t.contains("..")
        && !t.contains('/')
        && !t.contains('\\')
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn is_valid_utc_rfc3339(s: &str) -> bool {
    let t = s.trim();
    (t.ends_with('Z')
        || t.ends_with("+00:00")
        || t.contains('+')
        || t.rfind('-').is_some_and(|i| i > 10))
        && DateTime::parse_from_rfc3339(t).is_ok()
}

fn enc(raw: &str) -> String {
    form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

#[derive(Clone)]
pub struct CallContext {
    pub authorization: Option<String>,
    pub assertion: Option<String>,
    pub bound_workspace: Option<BoundWorkspace>,
    pub host: Option<String>,
    pub proto: Option<String>,
    pub origin: String,
    /// Client declared form elicitation (MCP 2026-07-28 `_meta` capabilities).
    pub supports_form_elicitation: bool,
    /// Optional per-call workspace scope from tool args (does not mutate selection).
    pub workspace_override: Option<String>,
    /// MRTR `inputResponses` from a tools/call retry, if present.
    pub input_responses: Option<Value>,
}

const WORKSPACE_CHOICE_INPUT_KEY: &str = "workspace_choice";

pub fn client_supports_form_elicitation(capabilities: Option<&Value>) -> bool {
    let Some(elicitation) = capabilities.and_then(|c| c.get("elicitation")) else {
        return false;
    };
    if elicitation.as_object().is_some_and(|o| o.is_empty()) {
        return true;
    }
    elicitation.get("form").is_some()
}

pub fn workspace_id_from_input_responses(input_responses: Option<&Value>) -> Option<String> {
    let responses = input_responses?.as_object()?;
    let entry = responses
        .get(WORKSPACE_CHOICE_INPUT_KEY)
        .or_else(|| responses.values().next())?;
    let action = entry
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("accept");
    if action == "decline" || action == "cancel" {
        return None;
    }
    entry
        .get("content")
        .and_then(|c| c.get("workspace_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn parse_optional_workspace_override(args: &Value) -> Result<Option<String>, Value> {
    let Some(raw) = args
        .get("workspace_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    if !is_valid_workspace_uuid(raw) {
        return Err(json!({ "code": "invalid_argument", "message": "Invalid workspace_id UUID" }));
    }
    Ok(Some(raw.to_string()))
}

fn legacy_workspace_picker_error(workspaces: Vec<Value>) -> Value {
    json!({
        "code": "workspace_picker_required",
        "message": "Multiple workspaces found. Call select_workspace with one of the listed workspace IDs.",
        "workspaces": workspaces,
    })
}

pub fn workspace_picker_input_required(workspaces: &[Value]) -> Value {
    let one_of: Vec<Value> = workspaces
        .iter()
        .filter_map(|w| {
            let id = w.get("id").and_then(Value::as_str)?;
            let title = w
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            Some(json!({ "const": id, "title": title }))
        })
        .collect();
    json!({
        "resultType": "input_required",
        "inputRequests": {
            WORKSPACE_CHOICE_INPUT_KEY: {
                "method": "elicitation/create",
                "params": {
                    "mode": "form",
                    "message": "Select a Softprobe workspace to continue.",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "workspace_id": {
                                "type": "string",
                                "title": "Workspace",
                                "description": "Workspace to use for this project bootstrap",
                                "oneOf": one_of,
                            }
                        },
                        "required": ["workspace_id"]
                    }
                }
            }
        }
    })
}

enum BootstrapWorkspace {
    Ready { id: String, name: Option<String> },
    InputRequired(Value),
}

async fn gateway_call(
    state: &GatewayAppState,
    ctx: &CallContext,
    method: Method,
    path_and_query: &str,
    body: Option<Value>,
) -> (bool, StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path_and_query);
    if let Some(ref auth) = ctx.authorization {
        builder = builder.header(header::AUTHORIZATION, auth);
    }
    if let Some(ref assertion) = ctx.assertion {
        builder = builder.header(ASSERTION_HEADER, assertion);
    }
    if let Some(ref h) = ctx.host {
        builder = builder.header(header::HOST, h);
    }
    if let Some(ref p) = ctx.proto {
        builder = builder.header("x-forwarded-proto", p);
    }
    let bytes = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            serde_json::to_vec(&v).unwrap_or_default()
        }
        None => Vec::new(),
    };
    let Ok(mut req) = builder.body(Body::from(bytes)) else {
        return (
            false,
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "message": "Failed to construct gateway request" }),
        );
    };
    if let Some(ws) = ctx
        .workspace_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Uuid::parse_str(s).ok())
    {
        req.extensions_mut().insert(McpWorkspaceOverride(ws));
    }
    let router = admin_api_routes(state.clone());
    let resp = router.oneshot(req).await.expect("infallible oneshot");
    let status = resp.status();
    let max_body = state.thelake.workspaces.config().server.max_body_size;
    let Ok(out_bytes) = to_bytes(resp.into_body(), max_body).await else {
        return (
            false,
            StatusCode::BAD_GATEWAY,
            json!({ "message": "Failed reading gateway response" }),
        );
    };
    let val = if out_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice::<Value>(&out_bytes).unwrap_or_else(|_| {
            json!({ "raw": String::from_utf8_lossy(&out_bytes).chars().take(500).collect::<String>() })
        })
    };
    (status.is_success(), status, val)
}

async fn thelake_query_call(
    state: &GatewayAppState,
    ctx: &CallContext,
    method: Method,
    canonical_path_and_query: &str,
    body: Option<Value>,
) -> (bool, StatusCode, Value) {
    let workspace_override = ctx
        .workspace_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Uuid::parse_str(s).ok());
    let ws_auth = if let Some(bound) = ctx.bound_workspace.as_ref() {
        if let Some(override_ws) = workspace_override {
            if override_ws != bound.workspace_id.as_uuid() {
                return (
                    false,
                    StatusCode::FORBIDDEN,
                    json!({ "message": "No workspace membership for this user" }),
                );
            }
        }
        bound.workspace_auth.clone()
    } else {
        match resolve_mcp_caller_workspace_auth(
            state,
            ctx.authorization.as_deref(),
            ctx.host.as_deref(),
            ctx.proto.as_deref(),
            workspace_override,
        )
        .await
        {
            Ok(auth) => auth,
            Err((status, val)) => return (false, status, val),
        }
    };
    let mut builder = Request::builder()
        .method(method)
        .uri(canonical_path_and_query);
    let bytes = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            serde_json::to_vec(&v).unwrap_or_default()
        }
        None => Vec::new(),
    };
    let Ok(mut req) = builder.body(Body::from(bytes)) else {
        return (
            false,
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "message": "Failed to construct telemetry query request" }),
        );
    };
    req.extensions_mut().insert(ws_auth);
    let resp = state
        .thelake_router
        .clone()
        .oneshot(req)
        .await
        .expect("infallible oneshot");
    let status = resp.status();
    let max_body = state.thelake.workspaces.config().server.max_body_size;
    let Ok(out_bytes) = to_bytes(resp.into_body(), max_body).await else {
        return (
            false,
            StatusCode::BAD_GATEWAY,
            json!({ "message": "Failed reading telemetry query response" }),
        );
    };
    let val = if out_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice::<Value>(&out_bytes).unwrap_or_else(|_| {
            json!({ "raw": String::from_utf8_lossy(&out_bytes).chars().take(500).collect::<String>() })
        })
    };
    (status.is_success(), status, val)
}

async fn resolve_bounds(
    state: &GatewayAppState,
    ctx: &CallContext,
    from: Option<&str>,
    to: Option<&str>,
    session_id: Option<&str>,
    lookback_hours: i64,
) -> (String, String) {
    if let (Some(f), Some(t)) = (from, to) {
        return (f.to_string(), t.to_string());
    }
    let mut hinted_from = from.map(str::to_string);
    let mut hinted_to = to.map(str::to_string);
    if let Some(sid) = session_id {
        let (ok, _, body) = thelake_query_call(
            state,
            ctx,
            Method::GET,
            &format!("/v1/sessions/{}", enc(sid)),
            None,
        )
        .await;
        if ok {
            if let (Some(sf), Some(st)) = (
                body.get("from").and_then(Value::as_str),
                body.get("to").and_then(Value::as_str),
            ) {
                if let (Ok(df), Ok(dt)) = (
                    DateTime::parse_from_rfc3339(sf),
                    DateTime::parse_from_rfc3339(st),
                ) {
                    if hinted_from.is_none() {
                        hinted_from =
                            Some((df.with_timezone(&Utc) - Duration::minutes(5)).to_rfc3339());
                    }
                    if hinted_to.is_none() {
                        hinted_to =
                            Some((dt.with_timezone(&Utc) + Duration::minutes(5)).to_rfc3339());
                    }
                }
            }
        }
    }
    let now = Utc::now();
    let to_iso = hinted_to.unwrap_or_else(|| now.to_rfc3339());
    let from_iso =
        hinted_from.unwrap_or_else(|| (now - Duration::hours(lookback_hours)).to_rfc3339());
    (from_iso, to_iso)
}

fn non_empty_body_value(v: Option<&Value>) -> Option<Value> {
    let val = v?;
    if val.is_null() {
        return None;
    }
    if val.as_str().is_some_and(|s| s.is_empty()) {
        return None;
    }
    Some(val.clone())
}

pub fn coalesce_http_body_spans(spans: Vec<Value>) -> Vec<Value> {
    let mut bodies_by_parent: HashMap<String, Vec<Value>> = HashMap::new();
    let mut regular = Vec::new();
    for sp in spans {
        let attrs = parse_attr_map(&sp);
        let span_type = attrs
            .get("sp.span.type")
            .or_else(|| attrs.get("sp_span_type"))
            .or_else(|| attrs.get("span_type"))
            .or_else(|| attrs.get("observation_type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if span_type == "http_body" {
            if let Some(parent_id) = attrs
                .get("sp.parent.span_id")
                .or_else(|| attrs.get("sp_parent_span_id"))
                .or_else(|| sp.get("parent_span_id"))
                .or_else(|| sp.get("parentSpanId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                bodies_by_parent
                    .entry(parent_id.to_string())
                    .or_default()
                    .push(sp);
                continue;
            }
        }
        regular.push(sp);
    }

    for sp in &mut regular {
        let sid = sp
            .get("span_id")
            .or_else(|| sp.get("spanId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let attrs = parse_attr_map(sp);
        let mut req_body = non_empty_body_value(sp.get("input"))
            .or_else(|| non_empty_body_value(attrs.get("http.request.body")));
        let mut res_body = non_empty_body_value(sp.get("output"))
            .or_else(|| non_empty_body_value(attrs.get("http.response.body")));
        if let Some(body_spans) = bodies_by_parent.remove(&sid) {
            for bs in body_spans {
                let battrs = parse_attr_map(&bs);
                if req_body.is_none() {
                    req_body = non_empty_body_value(bs.get("input"))
                        .or_else(|| non_empty_body_value(battrs.get("http.request.body")));
                }
                if res_body.is_none() {
                    res_body = non_empty_body_value(bs.get("output"))
                        .or_else(|| non_empty_body_value(battrs.get("http.response.body")));
                }
            }
        }
        if let Some(obj) = sp.as_object_mut() {
            if let Some(r) = req_body {
                let cleaned = r
                    .as_str()
                    .map(|s| json!(strip_sp_json_prefix(s)))
                    .unwrap_or(r);
                obj.insert("input".to_string(), cleaned);
            }
            if let Some(r) = res_body {
                let cleaned = r
                    .as_str()
                    .map(|s| json!(strip_sp_json_prefix(s)))
                    .unwrap_or(r);
                obj.insert("output".to_string(), cleaned);
            }
        }
    }
    regular
}

pub fn normalize_span_identities_and_titles(mut spans: Vec<Value>) -> Vec<Value> {
    let mut service_by_span_id: HashMap<String, String> = HashMap::new();
    for sp in &spans {
        let sid = sp
            .get("span_id")
            .or_else(|| sp.get("spanId"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let svc = sp
            .get("service_name")
            .or_else(|| sp.get("service"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let (Some(k), Some(v)) = (sid, svc) {
            service_by_span_id.insert(k, v);
        }
    }

    for sp in &mut spans {
        let attrs = parse_attr_map(sp);
        let name = sp
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let method = attrs
            .get("http.request.method")
            .or_else(|| attrs.get("http.method"))
            .and_then(Value::as_str);
        let path_or_route = attrs
            .get("http.route")
            .or_else(|| attrs.get("url.path"))
            .or_else(|| attrs.get("http.target"))
            .and_then(Value::as_str);
        let status_code = attrs
            .get("http.response.status_code")
            .or_else(|| attrs.get("http.status_code"))
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
            });

        let title = if let (Some(m), Some(p)) = (method, path_or_route) {
            match status_code {
                Some(code) => format!("{m} {p} ({code})"),
                None => format!("{m} {p}"),
            }
        } else {
            name.clone()
        };

        let parent_id = sp
            .get("parent_span_id")
            .or_else(|| sp.get("parentSpanId"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(obj) = sp.as_object_mut() {
            obj.insert("displayTitle".to_string(), json!(title));
            if let Some(pid) = parent_id {
                if let Some(psvc) = service_by_span_id.get(&pid) {
                    obj.insert("parentServiceName".to_string(), json!(psvc));
                }
            }
        }
    }
    spans
}

async fn pick_active_workspace_id(
    state: &GatewayAppState,
    ctx: &CallContext,
    explicit: Option<&str>,
) -> Result<String, Value> {
    if let Some(raw) = explicit {
        if !is_valid_workspace_uuid(raw) {
            return Err(
                json!({ "code": "invalid_argument", "message": "Invalid workspace_id UUID" }),
            );
        }
        return Ok(raw.trim().to_string());
    }
    let (ok, _, body) = gateway_call(state, ctx, Method::GET, "/api/workspaces", None).await;
    if !ok {
        return Err(body);
    }
    if let Some(sel) = body
        .get("selected_workspace_id")
        .or_else(|| body.get("selectedWorkspaceId"))
        .and_then(Value::as_str)
    {
        return Ok(sel.to_string());
    }
    if let Some(first) = body
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|w| w.get("id"))
        .and_then(Value::as_str)
    {
        return Ok(first.to_string());
    }
    Err(json!({ "code": "no_workspace", "message": "No active workspace found" }))
}

fn invalid_arg(msg: impl Into<String>) -> (bool, Value) {
    (
        false,
        json!({ "code": "invalid_argument", "message": msg.into() }),
    )
}

fn parse_epoch_seconds(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(sec) = s.parse::<i64>() {
        if sec > 0 {
            return Some(sec);
        }
    }
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp())
        .filter(|&sec| sec > 0)
}

fn resolve_tempo_epoch_bounds(args: &Value) -> (i64, i64) {
    let now_sec = Utc::now().timestamp();
    let start_sec = parse_epoch_seconds(
        args.get("from_time")
            .or_else(|| args.get("start"))
            .and_then(Value::as_str),
    )
    .unwrap_or(now_sec - 86_400);
    let end_sec = parse_epoch_seconds(
        args.get("to_time")
            .or_else(|| args.get("end"))
            .and_then(Value::as_str),
    )
    .unwrap_or(now_sec + 300);
    (start_sec, end_sec)
}

const REPLAY_ID_ATTRIBUTES: [&str; 4] = [
    "sp.replay.id",
    "sp.replay_id",
    "record_replay_id",
    "sp.record.replay_id",
];
const EXCLUDE_REPLAY: &str = concat!(
    r#".sp.replay.id !~ ".+" && .sp.replay_id !~ ".+" "#,
    r#"&& .record_replay_id !~ ".+" && .sp.record.replay_id !~ ".+" "#,
    r#"&& .sp.mode !~ "(?i)^(replay|full-replay)$""#,
);

fn recorded_trace_query(query: &str) -> Option<String> {
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""(?:[^"\\]|\\.)*""#).unwrap());
    static REPLAY_FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?:^|[\s({&|])(?:\.|span\.|resource\.)",
            r"(?:sp\.replay\.id|sp\.replay_id|record_replay_id|sp\.record\.replay_id|sp\.mode)",
            r"(?:[\s=!<>~)}]|$)",
        ))
        .unwrap()
    });

    let unquoted = QUOTED.replace_all(query, " ");
    if REPLAY_FIELD.is_match(&unquoted) {
        return None;
    }
    let inner = query.strip_prefix('{')?.strip_suffix('}')?.trim();
    if inner.is_empty() {
        return Some(format!("{{ {EXCLUDE_REPLAY} }}"));
    }
    Some(format!("{{ ({inner}) && {EXCLUDE_REPLAY} }}"))
}

fn exclude_replay_trace_summaries(body: &mut Value) {
    let Some(traces) = body.get_mut("traces").and_then(Value::as_array_mut) else {
        return;
    };
    traces.retain(|trace| {
        let Some(spans) = trace.pointer("/spanSet/spans").and_then(Value::as_array) else {
            return true;
        };
        !spans.iter().any(|span| {
            let attrs = parse_attr_map(span);
            REPLAY_ID_ATTRIBUTES.iter().any(|key| {
                attrs
                    .get(*key)
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.trim().is_empty())
            }) || attrs
                .get("sp.mode")
                .and_then(Value::as_str)
                .is_some_and(|mode| {
                    let mode = mode.trim();
                    mode.eq_ignore_ascii_case("replay") || mode.eq_ignore_ascii_case("full-replay")
                })
        })
    });
}

fn parse_tempo_tag_values(body: &Value) -> Vec<String> {
    let Some(arr) = body.get("tagValues").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let candidate = item
            .get("value")
            .and_then(Value::as_str)
            .or_else(|| item.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(val) = candidate {
            if seen.insert(val.to_string()) {
                out.push(val.to_string());
            }
        }
    }
    out
}

async fn ensure_workspace_selected_for_bootstrap(
    state: &GatewayAppState,
    ctx: &CallContext,
    explicit: Option<&str>,
) -> Result<BootstrapWorkspace, Value> {
    if let Some(raw) = explicit {
        if !is_valid_workspace_uuid(raw) {
            return Err(
                json!({ "code": "invalid_argument", "message": "Invalid workspace_id UUID" }),
            );
        }
        return Ok(BootstrapWorkspace::Ready {
            id: raw.trim().to_string(),
            name: None,
        });
    }
    let (ok, _, body) = gateway_call(state, ctx, Method::GET, "/api/workspaces", None).await;
    if !ok {
        return Err(body);
    }
    let workspaces = body
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(sel) = body
        .get("selected_workspace_id")
        .or_else(|| body.get("selectedWorkspaceId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if workspaces.is_empty()
            || workspaces
                .iter()
                .any(|w| w.get("id").and_then(Value::as_str) == Some(sel))
        {
            let matched_name = workspaces
                .iter()
                .find(|w| w.get("id").and_then(Value::as_str) == Some(sel))
                .and_then(|w| w.get("name").and_then(Value::as_str))
                .map(str::to_string);
            return Ok(BootstrapWorkspace::Ready {
                id: sel.to_string(),
                name: matched_name,
            });
        }
    }
    if workspaces.len() == 1 {
        let first = &workspaces[0];
        let Some(ws_id) = first.get("id").and_then(Value::as_str) else {
            return Err(json!({ "message": "Could not validate the workspace list response" }));
        };
        let ws_name = first
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_string);
        let (sok, _, sbody) = gateway_call(
            state,
            ctx,
            Method::POST,
            &format!("/api/workspaces/{}/select", enc(ws_id)),
            Some(json!({})),
        )
        .await;
        if !sok {
            return Err(sbody);
        }
        return Ok(BootstrapWorkspace::Ready {
            id: ws_id.to_string(),
            name: ws_name,
        });
    }
    if workspaces.len() > 1 {
        if ctx.supports_form_elicitation {
            return Ok(BootstrapWorkspace::InputRequired(
                workspace_picker_input_required(&workspaces),
            ));
        }
        return Err(legacy_workspace_picker_error(workspaces));
    }
    let default_name = "Personal Workspace";
    let (cok, _, cbody) = gateway_call(
        state,
        ctx,
        Method::POST,
        "/api/workspaces",
        Some(json!({ "name": default_name })),
    )
    .await;
    if !cok {
        return Err(cbody);
    }
    let Some(ws_id) = cbody
        .get("workspace")
        .and_then(|w| w.get("id"))
        .and_then(Value::as_str)
    else {
        return Err(json!({ "message": "Could not validate the created workspace response" }));
    };
    let ws_name = cbody
        .get("workspace")
        .and_then(|w| w.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(default_name)
        .to_string();
    Ok(BootstrapWorkspace::Ready {
        id: ws_id.to_string(),
        name: Some(ws_name),
    })
}

async fn fetch_session_detail_with_bounds_fallback(
    state: &GatewayAppState,
    ctx: &CallContext,
    sid: &str,
    explicit_from: Option<&str>,
    explicit_to: Option<&str>,
    limit: Option<usize>,
) -> (bool, Value) {
    if let (Some(f), Some(t)) = (explicit_from, explicit_to) {
        let path = format!("/v1/sessions/{}?from={}&to={}", enc(sid), enc(f), enc(t));
        let (ok, _, body) = thelake_query_call(state, ctx, Method::GET, &path, None).await;
        return (ok, body);
    }

    let primary_path = match limit {
        Some(n) => format!("/v1/sessions/{}?limit={n}", enc(sid)),
        None => format!("/v1/sessions/{}", enc(sid)),
    };
    let (ok, status, body) = thelake_query_call(state, ctx, Method::GET, &primary_path, None).await;
    if ok || status != StatusCode::NOT_FOUND {
        return (ok, body);
    }

    let (from, to) =
        resolve_bounds(state, ctx, explicit_from, explicit_to, Some(sid), 24 * 7).await;
    let fallback_path = format!(
        "/v1/sessions/{}?from={}&to={}",
        enc(sid),
        enc(&from),
        enc(&to)
    );
    let (fb_ok, _, fb_body) =
        thelake_query_call(state, ctx, Method::GET, &fallback_path, None).await;
    (fb_ok, fb_body)
}

pub async fn execute_mcp_tool(
    state: &GatewayAppState,
    ctx: &CallContext,
    name: &str,
    args: &Value,
) -> (bool, Value) {
    if state.is_local_mode() && is_cloud_only_tool(name) {
        return invalid_arg(format!("Tool '{name}' is not available in local mode"));
    }
    let mut scoped_ctx = ctx.clone();
    match parse_optional_workspace_override(args) {
        Ok(Some(ws)) => scoped_ctx.workspace_override = Some(ws),
        Ok(None) => {}
        Err(err) => return (false, err),
    }
    let ctx = &scoped_ctx;
    match name {
        "whoami" => {
            let (ok, _, ws_body) =
                gateway_call(state, ctx, Method::GET, "/api/workspaces", None).await;
            if !ok {
                return (false, ws_body);
            }
            let selected = ws_body
                .get("selected_workspace_id")
                .or_else(|| ws_body.get("selectedWorkspaceId"))
                .cloned()
                .unwrap_or(Value::Null);
            let workspaces = ws_body
                .get("workspaces")
                .cloned()
                .unwrap_or_else(|| json!([]));
            (
                true,
                json!({
                    "ok": true,
                    "workspace_id": selected,
                    "selected_workspace_id": selected,
                    "workspaces": workspaces,
                    "origin": ctx.origin,
                }),
            )
        }
        "list_workspaces" => {
            let (ok, _, body) =
                gateway_call(state, ctx, Method::GET, "/api/workspaces", None).await;
            (ok, body)
        }
        "select_workspace" => {
            let Some(ws_id) = args.get("workspace_id").and_then(Value::as_str) else {
                return invalid_arg("workspace_id is required");
            };
            if !is_valid_workspace_uuid(ws_id) {
                return invalid_arg("workspace_id must be a valid UUID");
            }
            let (ok, _, body) = gateway_call(
                state,
                ctx,
                Method::POST,
                &format!("/api/workspaces/{}/select", enc(ws_id)),
                None,
            )
            .await;
            (ok, body)
        }
        "search_sessions" => {
            let from_arg = args
                .get("from_time")
                .or_else(|| args.get("from"))
                .and_then(Value::as_str);
            let to_arg = args
                .get("to_time")
                .or_else(|| args.get("to"))
                .and_then(Value::as_str);
            if from_arg.is_some_and(|s| !is_valid_utc_rfc3339(s))
                || to_arg.is_some_and(|s| !is_valid_utc_rfc3339(s))
            {
                return invalid_arg("from_time/to_time must be valid RFC3339 UTC timestamps");
            }
            let cursor = args
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let order_by = args
                .get("order_by")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if cursor.is_some() && order_by.is_some_and(|o| o != "start_time") {
                return invalid_arg(
                    "'cursor' pagination is only supported when 'order_by' is 'start_time'",
                );
            }
            let (from, to) = resolve_bounds(state, ctx, from_arg, to_arg, None, 24).await;
            let mut body = Map::new();
            body.insert("from".to_string(), json!(from));
            body.insert("to".to_string(), json!(to));
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 100);
            body.insert("limit".to_string(), json!(limit));
            if let Some(cur) = cursor {
                body.insert("cursor".to_string(), json!(cur));
            }
            if let Some(agent_name) = args
                .get("agent_name")
                .or_else(|| args.get("agent_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                body.insert("agent_name".to_string(), json!(agent_name));
            }
            for k in ["model_name", "user_id", "order_by", "order"] {
                if let Some(v) = args
                    .get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    body.insert(k.to_string(), json!(v));
                }
            }
            if let Some(has_errors) = args.get("has_errors").and_then(Value::as_bool) {
                body.insert("has_errors".to_string(), json!(has_errors));
            }
            let (ok, _, res) = thelake_query_call(
                state,
                ctx,
                Method::POST,
                "/v1/sessions/search",
                Some(Value::Object(body)),
            )
            .await;
            (ok, res)
        }
        "get_session" => {
            let Some(sid) = args.get("session_id").and_then(Value::as_str) else {
                return invalid_arg("session_id is required");
            };
            if !is_valid_safe_telemetry_id(sid) {
                return invalid_arg("Invalid session_id");
            }
            let explicit_from = args
                .get("from")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_to = args
                .get("to")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let (ok, mut body) = fetch_session_detail_with_bounds_fallback(
                state,
                ctx,
                sid,
                explicit_from,
                explicit_to,
                Some(200),
            )
            .await;
            if ok {
                if let Some(raw_spans) = body
                    .get("spans")
                    .or_else(|| body.get("items"))
                    .and_then(Value::as_array)
                    .cloned()
                {
                    let coalesced =
                        normalize_span_identities_and_titles(coalesce_http_body_spans(raw_spans));
                    if let Some(obj) = body.as_object_mut() {
                        let key = if obj.contains_key("spans") {
                            "spans"
                        } else {
                            "items"
                        };
                        obj.insert(key.to_string(), Value::Array(coalesced));
                        obj.entry("session_id".to_string())
                            .or_insert_with(|| json!(sid));
                    }
                } else {
                    if args.get("include_spans").and_then(Value::as_bool) == Some(true) {
                        let (from, to) = resolve_bounds(
                            state,
                            ctx,
                            explicit_from,
                            explicit_to,
                            Some(sid),
                            24 * 7,
                        )
                        .await;
                        let (sok, _, sp_body) = thelake_query_call(
                            state,
                            ctx,
                            Method::POST,
                            "/v1/spans/search",
                            Some(
                                json!({ "session_id": sid, "from": from, "to": to, "limit": 200 }),
                            ),
                        )
                        .await;
                        if sok {
                            let raw_spans = sp_body
                                .get("items")
                                .or_else(|| sp_body.get("spans"))
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            let coalesced = normalize_span_identities_and_titles(
                                coalesce_http_body_spans(raw_spans),
                            );
                            if let Some(obj) = body.as_object_mut() {
                                obj.insert("spans".to_string(), Value::Array(coalesced));
                            }
                        }
                    }
                    if let Some(obj) = body.as_object_mut() {
                        obj.entry("session_id".to_string())
                            .or_insert_with(|| json!(sid));
                    }
                }
            }
            (ok, body)
        }
        "get_session_spans" => {
            let Some(sid) = args.get("session_id").and_then(Value::as_str) else {
                return invalid_arg("session_id is required");
            };
            if !is_valid_safe_telemetry_id(sid) {
                return invalid_arg("Invalid session_id");
            }
            let (from, to) = resolve_bounds(
                state,
                ctx,
                args.get("from").and_then(Value::as_str),
                args.get("to").and_then(Value::as_str),
                Some(sid),
                24 * 7,
            )
            .await;
            let mut req = Map::new();
            req.insert("session_id".to_string(), json!(sid));
            req.insert("from".to_string(), json!(from));
            req.insert("to".to_string(), json!(to));
            req.insert(
                "limit".to_string(),
                json!(args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(100)
                    .clamp(1, 200)),
            );
            if let Some(svc) = args.get("service").and_then(Value::as_str) {
                req.insert("service".to_string(), json!(svc));
            }
            if let Some(cur) = args.get("cursor").and_then(Value::as_str) {
                req.insert("cursor".to_string(), json!(cur));
            }
            let (ok, _, mut body) = thelake_query_call(
                state,
                ctx,
                Method::POST,
                "/v1/spans/search",
                Some(Value::Object(req)),
            )
            .await;
            if ok {
                let raw = body
                    .get("items")
                    .or_else(|| body.get("spans"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let processed = normalize_span_identities_and_titles(coalesce_http_body_spans(raw));
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("spans".to_string(), Value::Array(processed.clone()));
                    obj.insert("items".to_string(), Value::Array(processed));
                }
            }
            (ok, body)
        }
        "get_session_ui_recording" => {
            let Some(sid) = args.get("session_id").and_then(Value::as_str) else {
                return invalid_arg("session_id is required");
            };
            if !is_valid_safe_telemetry_id(sid) {
                return invalid_arg("Invalid session_id");
            }
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200);
            let path = format!("/v1/sessions/{}/recording?limit={limit}", enc(sid));
            let (ok, _, body) = thelake_query_call(state, ctx, Method::GET, &path, None).await;
            (ok, body)
        }
        "search_spans" => {
            let from_arg = args
                .get("from_time")
                .or_else(|| args.get("from"))
                .and_then(Value::as_str);
            let to_arg = args
                .get("to_time")
                .or_else(|| args.get("to"))
                .and_then(Value::as_str);
            if from_arg.is_some_and(|s| !is_valid_utc_rfc3339(s))
                || to_arg.is_some_and(|s| !is_valid_utc_rfc3339(s))
            {
                return invalid_arg("from_time/to_time must be valid RFC3339 UTC timestamps");
            }
            let sid_arg = args.get("session_id").and_then(Value::as_str);
            if sid_arg.is_some_and(|s| !is_valid_safe_telemetry_id(s)) {
                return invalid_arg("Invalid session_id");
            }
            if args
                .get("trace_id")
                .and_then(Value::as_str)
                .is_some_and(|s| !is_valid_safe_telemetry_id(s))
            {
                return invalid_arg("Invalid trace_id");
            }
            let (from, to) = resolve_bounds(state, ctx, from_arg, to_arg, sid_arg, 24).await;
            let mut req = Map::new();
            req.insert("from".to_string(), json!(from));
            req.insert("to".to_string(), json!(to));
            req.insert(
                "limit".to_string(),
                json!(args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50)
                    .clamp(1, 100)),
            );
            let span_types: Vec<String> = match args.get("span_types") {
                Some(Value::String(s)) => s
                    .split(',')
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
                    .collect(),
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
                    .collect(),
                _ => args
                    .get("span_type")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(|t| vec![t.to_string()])
                    .unwrap_or_default(),
            };
            if !span_types.is_empty() {
                req.insert("span_types".to_string(), json!(span_types));
            }
            for k in ["session_id", "trace_id", "model_name", "user_id", "cursor"] {
                if let Some(v) = args
                    .get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    req.insert(k.to_string(), json!(v));
                }
            }
            for k in ["name", "service", "status"] {
                if let Some(v) = args.get(k).and_then(Value::as_str) {
                    req.insert(k.to_string(), json!(v));
                }
            }
            let (ok, _, mut body) = thelake_query_call(
                state,
                ctx,
                Method::POST,
                "/v1/spans/search",
                Some(Value::Object(req)),
            )
            .await;
            if ok {
                let raw = body
                    .get("items")
                    .or_else(|| body.get("spans"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let processed = normalize_span_identities_and_titles(coalesce_http_body_spans(raw));
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("spans".to_string(), Value::Array(processed.clone()));
                    obj.insert("items".to_string(), Value::Array(processed));
                }
            }
            (ok, body)
        }
        "get_span" => {
            let Some(span_id) = args.get("span_id").and_then(Value::as_str) else {
                return invalid_arg("span_id is required");
            };
            if !is_valid_safe_telemetry_id(span_id) {
                return invalid_arg("Invalid span_id");
            }
            let trace_id = args.get("trace_id").and_then(Value::as_str);
            let session_id = args.get("session_id").and_then(Value::as_str);
            if let Some(tid) = trace_id {
                if !is_valid_safe_telemetry_id(tid) {
                    return invalid_arg("Invalid trace_id");
                }
                let (ok, _, tr) = thelake_query_call(
                    state,
                    ctx,
                    Method::GET,
                    &format!("/v1/traces/{}", enc(tid)),
                    None,
                )
                .await;
                if ok {
                    let raw = tr
                        .get("spans")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let coalesced =
                        normalize_span_identities_and_titles(coalesce_http_body_spans(raw));
                    if let Some(found) = coalesced.into_iter().find(|s| {
                        s.get("span_id")
                            .or_else(|| s.get("spanId"))
                            .and_then(Value::as_str)
                            == Some(span_id)
                    }) {
                        return (true, json!({ "span": found }));
                    }
                }
            }
            let (from, to) = resolve_bounds(
                state,
                ctx,
                args.get("from").and_then(Value::as_str),
                args.get("to").and_then(Value::as_str),
                session_id,
                24 * 7,
            )
            .await;
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::GET,
                &format!(
                    "/v1/spans/{}?from={}&to={}",
                    enc(span_id),
                    enc(&from),
                    enc(&to)
                ),
                None,
            )
            .await;
            (ok, body)
        }
        "search_traces" => {
            let (start_sec, end_sec) = resolve_tempo_epoch_bounds(args);
            let raw_query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("{}");
            let include_replay = args.get("include_replay").and_then(Value::as_bool) == Some(true);
            let recorded_query = (!include_replay)
                .then(|| recorded_trace_query(raw_query))
                .flatten();
            let query = recorded_query.as_deref().unwrap_or(raw_query);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 100);
            let mut qs = format!(
                "q={}&start={start_sec}&end={end_sec}&limit={limit}",
                enc(query)
            );
            if let Some(min_dur) = args
                .get("min_duration")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                qs.push_str(&format!("&minDuration={}", enc(min_dur)));
            }
            if let Some(max_dur) = args
                .get("max_duration")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                qs.push_str(&format!("&maxDuration={}", enc(max_dur)));
            }
            let (ok, _, mut body) =
                thelake_query_call(state, ctx, Method::GET, &format!("/api/search?{qs}"), None)
                    .await;
            if ok && recorded_query.is_some() {
                exclude_replay_trace_summaries(&mut body);
            }
            (ok, body)
        }
        "list_trace_tags" => {
            let (start_sec, end_sec) = resolve_tempo_epoch_bounds(args);
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::GET,
                &format!("/api/search/tags?start={start_sec}&end={end_sec}"),
                None,
            )
            .await;
            (ok, body)
        }
        "list_trace_tag_values" => {
            let Some(tag) = args
                .get("tag")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return invalid_arg("'tag' is required and must be a non-empty string");
            };
            if !is_valid_safe_telemetry_id(tag) {
                return invalid_arg("Invalid tag name");
            }
            let (start_sec, end_sec) = resolve_tempo_epoch_bounds(args);
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::GET,
                &format!(
                    "/api/search/tag/{}/values?start={start_sec}&end={end_sec}",
                    enc(tag)
                ),
                None,
            )
            .await;
            (ok, body)
        }
        "get_trace" => {
            let Some(tid) = args.get("trace_id").and_then(Value::as_str) else {
                return invalid_arg("trace_id is required");
            };
            if !is_valid_safe_telemetry_id(tid) {
                return invalid_arg("Invalid trace_id");
            }
            let session_id = args
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty());
            if session_id.is_some_and(|id| !is_valid_safe_telemetry_id(id)) {
                return invalid_arg("Invalid session_id");
            }
            let mut path = format!("/v1/traces/{}", enc(tid));
            let query = {
                let mut serializer = form_urlencoded::Serializer::new(String::new());
                for key in ["from", "to", "cursor"] {
                    if let Some(value) = args
                        .get(key)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        serializer.append_pair(key, value);
                    }
                }
                if let Some(session_id) = session_id {
                    serializer.append_pair("session_id", session_id);
                }
                if let Some(limit) = args.get("limit").and_then(Value::as_u64) {
                    serializer.append_pair("limit", &limit.to_string());
                }
                serializer.finish()
            };
            if !query.is_empty() {
                path.push('?');
                path.push_str(&query);
            }
            let (ok, _, mut body) = thelake_query_call(state, ctx, Method::GET, &path, None).await;
            if ok {
                let raw = body
                    .get("spans")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let processed = normalize_span_identities_and_titles(coalesce_http_body_spans(raw));
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("spans".to_string(), Value::Array(processed));
                }
            }
            (ok, body)
        }
        "logs_by_session" => {
            let Some(sid) = args.get("session_id").and_then(Value::as_str) else {
                return invalid_arg("session_id is required");
            };
            if !is_valid_safe_telemetry_id(sid) {
                return invalid_arg("Invalid session_id");
            }
            let (from, to) = resolve_bounds(
                state,
                ctx,
                args.get("from").and_then(Value::as_str),
                args.get("to").and_then(Value::as_str),
                Some(sid),
                24 * 7,
            )
            .await;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(1, 500);
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::POST,
                "/v1/sessions/details",
                Some(json!({
                    "sessionId": sid,
                    "timeRange": { "from": from, "to": to },
                    "limit": limit,
                })),
            )
            .await;
            if !ok {
                return (false, body);
            }
            let logs = body
                .get("logs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let count = logs.len();
            (
                true,
                json!({
                    "session_id": sid,
                    "timeRange": body.get("timeRange").cloned().unwrap_or_else(|| json!({ "from": from, "to": to })),
                    "logs": logs,
                    "rows": logs,
                    "row_count": count,
                }),
            )
        }
        "logs_by_trace" => {
            let Some(tid) = args.get("trace_id").and_then(Value::as_str) else {
                return invalid_arg("trace_id is required");
            };
            if !is_valid_safe_telemetry_id(tid) {
                return invalid_arg("Invalid trace_id");
            }
            let (from, to) = resolve_bounds(
                state,
                ctx,
                args.get("from").and_then(Value::as_str),
                args.get("to").and_then(Value::as_str),
                None,
                24 * 7,
            )
            .await;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(1, 500);
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::POST,
                "/v1/traces/details",
                Some(json!({
                    "traceId": tid,
                    "timeRange": { "from": from, "to": to },
                    "limit": limit,
                })),
            )
            .await;
            if !ok {
                return (false, body);
            }
            let logs = body
                .get("logs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let count = logs.len();
            (
                true,
                json!({
                    "trace_id": tid,
                    "timeRange": body.get("timeRange").cloned().unwrap_or_else(|| json!({ "from": from, "to": to })),
                    "logs": logs,
                    "rows": logs,
                    "row_count": count,
                }),
            )
        }
        "list_services" => {
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::GET,
                "/api/search/tag/service.name/values",
                None,
            )
            .await;
            if !ok {
                return (false, body);
            }
            (true, json!({ "services": parse_tempo_tag_values(&body) }))
        }
        "list_agents" => {
            let (ok, _, body) = thelake_query_call(
                state,
                ctx,
                Method::GET,
                "/api/search/tag/agent.name/values",
                None,
            )
            .await;
            if !ok {
                return (false, body);
            }
            let agents: Vec<Value> = parse_tempo_tag_values(&body)
                .into_iter()
                .map(|name| json!({ "name": name, "source": "telemetry" }))
                .collect();
            (true, json!({ "agents": agents }))
        }
        "list_ingestion_keys" => {
            let ws = match pick_active_workspace_id(
                state,
                ctx,
                args.get("workspace_id").and_then(Value::as_str),
            )
            .await
            {
                Ok(w) => w,
                Err(e) => return (false, e),
            };
            let (ok, _, body) = gateway_call(
                state,
                ctx,
                Method::GET,
                &format!("/api/workspaces/{}/ingestion-keys", enc(&ws)),
                None,
            )
            .await;
            (ok, body)
        }
        "create_ingestion_key" => {
            let ws = match pick_active_workspace_id(
                state,
                ctx,
                args.get("workspace_id").and_then(Value::as_str),
            )
            .await
            {
                Ok(w) => w,
                Err(e) => return (false, e),
            };
            let key_name = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("API Key");
            let (ok, _, body) = gateway_call(
                state,
                ctx,
                Method::POST,
                &format!("/api/workspaces/{}/ingestion-keys", enc(&ws)),
                Some(json!({ "name": key_name })),
            )
            .await;
            (ok, body)
        }
        "get_ingestion_key" => {
            let ws = match pick_active_workspace_id(
                state,
                ctx,
                args.get("workspace_id").and_then(Value::as_str),
            )
            .await
            {
                Ok(w) => w,
                Err(e) => return (false, e),
            };
            if let Some(kid) = args.get("key_id").and_then(Value::as_str) {
                if !is_valid_workspace_uuid(kid) {
                    return invalid_arg("key_id must be a valid UUID");
                }
                let (ok, _, body) = gateway_call(
                    state,
                    ctx,
                    Method::POST,
                    &format!(
                        "/api/workspaces/{}/ingestion-keys/{}/reveal",
                        enc(&ws),
                        enc(kid)
                    ),
                    None,
                )
                .await;
                return (ok, body);
            }
            let (ok, _, list_body) = gateway_call(
                state,
                ctx,
                Method::GET,
                &format!("/api/workspaces/{}/ingestion-keys", enc(&ws)),
                None,
            )
            .await;
            if !ok {
                return (false, list_body);
            }
            let keys = list_body
                .get("keys")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let chosen = keys
                .iter()
                .find(|k| k.get("isDefault").and_then(Value::as_bool) == Some(true))
                .or_else(|| keys.first());
            let Some(kid) = chosen
                .and_then(|k| k.get("keyId").or_else(|| k.get("id")))
                .and_then(Value::as_str)
            else {
                return (
                    false,
                    json!({ "code": "not_found", "message": "No Ingestion Key found in workspace" }),
                );
            };
            let (rok, _, rbody) = gateway_call(
                state,
                ctx,
                Method::POST,
                &format!(
                    "/api/workspaces/{}/ingestion-keys/{}/reveal",
                    enc(&ws),
                    enc(kid)
                ),
                None,
            )
            .await;
            (rok, rbody)
        }
        "rotate_ingestion_key" => {
            let Some(kid) = args.get("key_id").and_then(Value::as_str) else {
                return invalid_arg("key_id is required");
            };
            if !is_valid_workspace_uuid(kid) {
                return invalid_arg("key_id must be a valid UUID");
            }
            let ws = match pick_active_workspace_id(
                state,
                ctx,
                args.get("workspace_id").and_then(Value::as_str),
            )
            .await
            {
                Ok(w) => w,
                Err(e) => return (false, e),
            };
            let (ok, _, body) = gateway_call(
                state,
                ctx,
                Method::POST,
                &format!(
                    "/api/workspaces/{}/ingestion-keys/{}/rotate",
                    enc(&ws),
                    enc(kid)
                ),
                None,
            )
            .await;
            (ok, body)
        }
        "bootstrap_project" => {
            let explicit = args
                .get("workspace_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| workspace_id_from_input_responses(ctx.input_responses.as_ref()));
            if args.get("workspace_id").is_none()
                && ctx.input_responses.is_some()
                && explicit.is_none()
            {
                return (
                    false,
                    json!({
                        "code": "invalid_argument",
                        "message": "Workspace selection was declined or missing workspace_id",
                    }),
                );
            }
            let (ws_id, ws_name) = match ensure_workspace_selected_for_bootstrap(
                state,
                ctx,
                explicit.as_deref(),
            )
            .await
            {
                Ok(BootstrapWorkspace::Ready { id, name }) => (id, name),
                Ok(BootstrapWorkspace::InputRequired(payload)) => return (true, payload),
                Err(e) => return (false, e),
            };
            let (lok, _, list_body) = gateway_call(
                state,
                ctx,
                Method::GET,
                &format!("/api/workspaces/{}/ingestion-keys", enc(&ws_id)),
                None,
            )
            .await;
            if !lok {
                return (false, list_body);
            }
            let keys = list_body
                .get("keys")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let default_entry = keys
                .iter()
                .find(|k| k.get("isDefault").and_then(Value::as_bool) == Some(true))
                .or_else(|| keys.first());
            let Some(key_id) = list_body
                .get("defaultKeyId")
                .and_then(Value::as_str)
                .or_else(|| {
                    default_entry.and_then(|k| {
                        k.get("keyId")
                            .or_else(|| k.get("id"))
                            .and_then(Value::as_str)
                    })
                })
                .map(str::to_string)
            else {
                return (
                    false,
                    json!({ "message": "No active Workspace Ingestion Key found" }),
                );
            };
            let (rok, _, rbody) = gateway_call(
                state,
                ctx,
                Method::POST,
                &format!(
                    "/api/workspaces/{}/ingestion-keys/{}/reveal",
                    enc(&ws_id),
                    enc(&key_id)
                ),
                Some(json!({})),
            )
            .await;
            if !rok {
                return (false, rbody);
            }
            let Some(ingestion_key) = rbody.get("ingestionKey").and_then(Value::as_str) else {
                return (
                    false,
                    json!({ "message": "Could not validate the Workspace Ingestion Key response" }),
                );
            };
            let origin = ctx.origin.trim_end_matches('/');
            let project_name = args
                .get("project_name")
                .or_else(|| args.get("agent_name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut out = Map::new();
            out.insert("workspaceId".to_string(), json!(ws_id));
            if let Some(name) = ws_name {
                out.insert("workspaceName".to_string(), json!(name));
            }
            out.insert("keyId".to_string(), json!(key_id));
            if let Some(pname) = project_name {
                out.insert("agentName".to_string(), json!(pname));
            }
            out.insert("ingestionKey".to_string(), json!(ingestion_key));
            out.insert("envVar".to_string(), json!("INGESTION_KEY"));
            out.insert(
                "otlpEndpoint".to_string(),
                json!(format!("{origin}/v1/traces")),
            );
            out.insert(
                "explorerUrl".to_string(),
                json!(format!("{origin}{}", explorer_path_for_origin(origin))),
            );
            (true, Value::Object(out))
        }
        "get_session_semantic_actions" => {
            let Some(sid) = args.get("session_id").and_then(Value::as_str) else {
                return invalid_arg("session_id is required");
            };
            if !is_valid_safe_telemetry_id(sid) {
                return invalid_arg("Invalid session_id");
            }
            let explicit_from = args
                .get("from")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_to = args
                .get("to")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let (ok, sp_body) = fetch_session_detail_with_bounds_fallback(
                state,
                ctx,
                sid,
                explicit_from,
                explicit_to,
                None,
            )
            .await;
            if !ok {
                return (false, sp_body);
            }
            let raw_spans = sp_body
                .get("spans")
                .or_else(|| sp_body.get("items"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let max_actions = args
                .get("max_actions")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200) as usize;
            let include_passive = args
                .get("include_passive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let actions =
                infer_semantic_actions_from_spans(&raw_spans, max_actions, include_passive);
            let has_mobile_actions = actions
                .iter()
                .any(|action| mobile_platform(action).is_some());

            let mut trace_ids = HashSet::new();
            for act in &actions {
                if let Some(arr) = act.get("causedTraceIds").and_then(Value::as_array) {
                    for tid in arr.iter().filter_map(Value::as_str) {
                        trace_ids.insert(tid.to_string());
                    }
                }
            }
            let lookups: Vec<(String, Option<Value>)> = stream::iter(trace_ids)
                .map(|tid| async move {
                    let (tok, _, tbody) = thelake_query_call(
                        state,
                        ctx,
                        Method::GET,
                        &format!("/v1/traces/{}", enc(&tid)),
                        None,
                    )
                    .await;
                    if tok {
                        let spans = tbody
                            .get("spans")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                            .unwrap_or_default();
                        let root_name = spans
                            .first()
                            .and_then(|s| s.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("trace");
                        let mut summary = json!({ "rootName": root_name });
                        if has_mobile_actions {
                            summary["downstream"] = json!(downstream_http_labels(spans));
                        }
                        (tid, Some(summary))
                    } else {
                        (tid, None)
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await;
            let mut trace_summaries = HashMap::new();
            for (tid, summary) in lookups {
                if let Some(s) = summary {
                    trace_summaries.insert(tid, s);
                }
            }

            let format_mode = args.get("format").and_then(Value::as_str).unwrap_or("text");
            if format_mode == "json" {
                (
                    true,
                    json!({
                        "session_id": sid,
                        "actions": actions,
                        "causedTraces": trace_summaries,
                    }),
                )
            } else {
                let text = format_semantic_actions_timeline(sid, &actions, &trace_summaries);
                (true, Value::String(text))
            }
        }
        "list_lisa_instances" => {
            let (ok, _, body) =
                gateway_call(state, ctx, Method::GET, "/api/lisa/instances", None).await;
            (ok, body)
        }
        "provision_lisa_instance" => {
            let Some(inst_name) = args.get("name").and_then(Value::as_str) else {
                return invalid_arg("name is required");
            };
            if inst_name.trim().is_empty() {
                return invalid_arg("name must not be empty");
            }
            let (ok, _, body) = gateway_call(
                state,
                ctx,
                Method::POST,
                "/api/lisa/instances",
                Some(args.clone()),
            )
            .await;
            (ok, body)
        }
        "manage_lisa_instance" => {
            let Some(id) = args.get("instance_id").and_then(Value::as_str) else {
                return invalid_arg("instance_id is required");
            };
            let Some(action) = args.get("action").and_then(Value::as_str) else {
                return invalid_arg("action is required");
            };
            let path = format!("/api/lisa/instances/{}", enc(id));
            match action {
                "wake" | "sleep" => {
                    let (ok, _, body) = gateway_call(
                        state,
                        ctx,
                        Method::POST,
                        &format!("{path}/{action}"),
                        Some(json!({})),
                    )
                    .await;
                    (ok, body)
                }
                "update_schedule" => {
                    let mut patch = Map::new();
                    if let Some(idle) = args.get("idle_timeout_sec") {
                        patch.insert("idle_timeout_sec".to_string(), idle.clone());
                    }
                    if let Some(scheds) = args.get("schedules") {
                        patch.insert("schedules".to_string(), scheds.clone());
                    }
                    if patch.is_empty() {
                        return invalid_arg(
                            "update_schedule requires idle_timeout_sec or schedules",
                        );
                    }
                    let (ok, _, body) =
                        gateway_call(state, ctx, Method::PATCH, &path, Some(Value::Object(patch)))
                            .await;
                    (ok, body)
                }
                "delete" => {
                    let (ok, st, body) =
                        gateway_call(state, ctx, Method::DELETE, &path, None).await;
                    if st == StatusCode::NO_CONTENT || ok {
                        (true, json!({ "deleted": true, "instance_id": id }))
                    } else {
                        (false, body)
                    }
                }
                _ => invalid_arg(format!("Unknown manage_lisa_instance action: {action}")),
            }
        }
        _ => (false, json!(format!("Unknown tool: {name}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUERY_TOOLS_WITH_OPTIONAL_WORKSPACE: &[&str] = &[
        "search_sessions",
        "get_session",
        "get_session_spans",
        "get_session_ui_recording",
        "search_spans",
        "get_span",
        "search_traces",
        "list_trace_tags",
        "list_trace_tag_values",
        "get_trace",
        "logs_by_session",
        "logs_by_trace",
        "list_services",
        "list_agents",
        "get_session_semantic_actions",
        "list_lisa_instances",
    ];

    #[test]
    fn trace_search_preserves_explicit_replay_and_filters_mixed_summaries() {
        assert_eq!(
            recorded_trace_query("{}"),
            Some(format!("{{ {EXCLUDE_REPLAY} }}"))
        );
        assert!(recorded_trace_query(r#"{ .url = "/docs/sp.replay.id" }"#).is_some());
        assert!(recorded_trace_query(r#"{ span.sp.replay.id = "abc" }"#).is_none());

        let mut result = json!({"traces": [
            {"traceID":"recorded", "spanSet":{"spans":[{"attributes":[]}]}},
            {"traceID":"replay", "spanSet":{"spans":[
                {"attributes":[]},
                {"attributes":[{"key":"sp.mode","value":{"stringValue":"full-replay"}}]}
            ]}}
        ]});
        exclude_replay_trace_summaries(&mut result);
        assert_eq!(result["traces"].as_array().unwrap().len(), 1);
        assert_eq!(result["traces"][0]["traceID"], "recorded");
    }

    #[test]
    fn mcp_tools_list_exposes_blackbox_tools_without_arex_federation() {
        let list = mcp_tools_list();
        let tools = list
            .get("tools")
            .and_then(Value::as_array)
            .expect("tools array");
        assert_eq!(tools.len(), 26);
        for t in tools {
            let name = t.get("name").and_then(Value::as_str).unwrap_or("");
            assert!(
                !name.starts_with("arex") && name != "verify_ui_behavior",
                "unexpected federated tool {name}"
            );
            assert!(t.get("inputSchema").is_some());
            assert!(t.get("annotations").is_some());
        }
    }

    #[test]
    fn query_tools_accept_optional_workspace_id_without_requiring_it() {
        let list = mcp_tools_list();
        let tools = list
            .get("tools")
            .and_then(Value::as_array)
            .expect("tools array");
        for name in QUERY_TOOLS_WITH_OPTIONAL_WORKSPACE {
            let tool = tools
                .iter()
                .find(|t| t.get("name").and_then(Value::as_str) == Some(name))
                .unwrap_or_else(|| panic!("missing tool {name}"));
            let props = tool
                .pointer("/inputSchema/properties")
                .and_then(Value::as_object)
                .unwrap_or_else(|| panic!("{name} properties"));
            assert!(
                props.contains_key("workspace_id"),
                "{name} should expose optional workspace_id"
            );
            let required = tool
                .pointer("/inputSchema/required")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            assert!(
                !required.iter().any(|v| v.as_str() == Some("workspace_id")),
                "{name} must keep workspace_id optional"
            );
        }
    }

    #[test]
    fn form_elicitation_capability_detection_matches_mcp_spec() {
        assert!(!client_supports_form_elicitation(None));
        assert!(!client_supports_form_elicitation(Some(&json!({}))));
        assert!(!client_supports_form_elicitation(Some(
            &json!({ "elicitation": { "url": {} } })
        )));
        assert!(client_supports_form_elicitation(Some(
            &json!({ "elicitation": {} })
        )));
        assert!(client_supports_form_elicitation(Some(
            &json!({ "elicitation": { "form": {} } })
        )));
        assert!(client_supports_form_elicitation(Some(
            &json!({ "elicitation": { "form": {}, "url": {} } })
        )));
    }

    #[test]
    fn modern_multi_workspace_bootstrap_returns_input_required_with_choices() {
        let workspaces = vec![
            json!({ "id": "11111111-1111-4111-8111-111111111111", "name": "Alpha" }),
            json!({ "id": "22222222-2222-4222-8222-222222222222", "name": "Beta" }),
        ];
        let payload = workspace_picker_input_required(&workspaces);
        assert_eq!(payload["resultType"], "input_required");
        let choice = &payload["inputRequests"][WORKSPACE_CHOICE_INPUT_KEY];
        assert_eq!(choice["method"], "elicitation/create");
        assert_eq!(choice["params"]["mode"], "form");
        let one_of = choice["params"]["requestedSchema"]["properties"]["workspace_id"]["oneOf"]
            .as_array()
            .expect("workspace oneOf");
        assert_eq!(one_of.len(), 2);
        assert_eq!(one_of[0]["const"], "11111111-1111-4111-8111-111111111111");
        assert_eq!(one_of[0]["title"], "Alpha");
        assert_eq!(one_of[1]["const"], "22222222-2222-4222-8222-222222222222");
        assert_eq!(one_of[1]["title"], "Beta");
    }

    #[test]
    fn legacy_multi_workspace_bootstrap_keeps_picker_required_error() {
        let workspaces = vec![
            json!({ "id": "11111111-1111-4111-8111-111111111111", "name": "Alpha" }),
            json!({ "id": "22222222-2222-4222-8222-222222222222", "name": "Beta" }),
        ];
        let err = legacy_workspace_picker_error(workspaces.clone());
        assert_eq!(err["code"], "workspace_picker_required");
        assert!(err["message"]
            .as_str()
            .unwrap_or("")
            .contains("select_workspace"));
        assert_eq!(err["workspaces"], Value::Array(workspaces));
        assert!(err.get("resultType").is_none());
    }

    #[test]
    fn input_responses_provide_workspace_id_for_bootstrap_retry() {
        let accepted = json!({
            "workspace_choice": {
                "action": "accept",
                "content": { "workspace_id": "22222222-2222-4222-8222-222222222222" }
            }
        });
        assert_eq!(
            workspace_id_from_input_responses(Some(&accepted)).as_deref(),
            Some("22222222-2222-4222-8222-222222222222")
        );
        let declined = json!({
            "workspace_choice": {
                "action": "decline",
                "content": {}
            }
        });
        assert_eq!(workspace_id_from_input_responses(Some(&declined)), None);
    }

    #[test]
    fn optional_workspace_id_arg_becomes_per_call_override() {
        assert_eq!(parse_optional_workspace_override(&json!({})).unwrap(), None);
        assert_eq!(
            parse_optional_workspace_override(&json!({
                "workspace_id": "22222222-2222-4222-8222-222222222222"
            }))
            .unwrap()
            .as_deref(),
            Some("22222222-2222-4222-8222-222222222222")
        );
        let err = parse_optional_workspace_override(&json!({ "workspace_id": "not-a-uuid" }))
            .expect_err("invalid uuid");
        assert_eq!(err["code"], "invalid_argument");
    }

    #[test]
    fn local_mode_omits_cloud_only_account_tools_and_keeps_observe_tools() {
        let local_list = mcp_tools_list_filtered(true, ArexAuthMode::Local, &[]);
        let names: Vec<&str> = local_list["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(names.len(), 16);
        for omitted in [
            "list_workspaces",
            "select_workspace",
            "list_ingestion_keys",
            "create_ingestion_key",
            "get_ingestion_key",
            "rotate_ingestion_key",
            "bootstrap_project",
            "list_lisa_instances",
            "provision_lisa_instance",
            "manage_lisa_instance",
        ] {
            assert!(!names.contains(&omitted), "unexpected cloud tool {omitted}");
        }
        for retained in [
            "whoami",
            "search_sessions",
            "get_trace",
            "get_session_ui_recording",
            "logs_by_session",
        ] {
            assert!(names.contains(&retained), "missing local tool {retained}");
        }
    }
}
