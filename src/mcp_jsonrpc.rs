//! Shared JSON-RPC 2.0 envelope parsing, validation, and response builders
//! for the Blackbox and Arex Streamable HTTP MCP endpoints.

use crate::blackbox_mcp::oauth::apply_mcp_cors;
use axum::body::Body;
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};

pub const CODE_PARSE_ERROR: i32 = -32700;
pub const CODE_INVALID_REQUEST: i32 = -32600;
pub const CODE_METHOD_NOT_FOUND: i32 = -32601;
pub const CODE_INVALID_PARAMS: i32 = -32602;

#[derive(Debug, Clone, Copy)]
pub struct RpcOptions {
    pub invalid_request_status: StatusCode,
    pub missing_id_is_notification: bool,
}

#[derive(Debug)]
pub struct JsonRpcRequest {
    pub id: Option<Value>,
    pub method: String,
    pub params: Value,
}

pub enum ParsedRpc {
    Request(JsonRpcRequest),
    Response(Response),
}

#[derive(Debug, Deserialize)]
struct RawJsonRpcRequest {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    params: Value,
}

fn apply_cors(res: &mut Response, cors: Option<&HeaderMap>) {
    if let Some(headers) = cors {
        apply_mcp_cors(res.headers_mut(), headers);
    }
}

pub fn parse_rpc_request(body: &[u8], options: RpcOptions, cors: Option<&HeaderMap>) -> ParsedRpc {
    let raw: RawJsonRpcRequest = match serde_json::from_slice(body) {
        Ok(parsed) => parsed,
        Err(e) => {
            return ParsedRpc::Response(rpc_err(
                None,
                CODE_PARSE_ERROR,
                format!("Parse error: {e}"),
                StatusCode::BAD_REQUEST,
                cors,
            ));
        }
    };

    if options.missing_id_is_notification && raw.id.as_ref().is_none_or(Value::is_null) {
        return ParsedRpc::Response(notification_accepted(cors));
    }

    if raw.jsonrpc.as_deref() != Some("2.0") {
        return ParsedRpc::Response(rpc_err(
            raw.id,
            CODE_INVALID_REQUEST,
            "Invalid Request: jsonrpc must be \"2.0\"",
            options.invalid_request_status,
            cors,
        ));
    }

    let Some(method) = raw
        .method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return ParsedRpc::Response(rpc_err(
            raw.id,
            CODE_INVALID_REQUEST,
            "Invalid Request: method is required",
            options.invalid_request_status,
            cors,
        ));
    };

    if !options.missing_id_is_notification && method.starts_with("notifications/") {
        return ParsedRpc::Response(notification_accepted(cors));
    }

    ParsedRpc::Request(JsonRpcRequest {
        id: raw.id,
        method,
        params: raw.params,
    })
}

pub fn notification_accepted(cors: Option<&HeaderMap>) -> Response {
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::ACCEPTED;
    if cors.is_some() {
        res.headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }
    apply_cors(&mut res, cors);
    res
}

pub fn rpc_ok(id: Option<Value>, result: Value, cors: Option<&HeaderMap>) -> Response {
    let mut res = (
        StatusCode::OK,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "result": result,
        })),
    )
        .into_response();
    apply_cors(&mut res, cors);
    res
}

pub fn rpc_err(
    id: Option<Value>,
    code: i32,
    message: impl Into<String>,
    status: StatusCode,
    cors: Option<&HeaderMap>,
) -> Response {
    rpc_err_with_data(id, code, message, status, None, cors)
}

pub fn rpc_err_with_data(
    id: Option<Value>,
    code: i32,
    message: impl Into<String>,
    status: StatusCode,
    data: Option<Value>,
    cors: Option<&HeaderMap>,
) -> Response {
    let mut error = json!({
        "code": code,
        "message": message.into(),
    });
    if let Some(data) = data {
        error["data"] = data;
    }
    let mut res = (
        status,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "error": error,
        })),
    )
        .into_response();
    apply_cors(&mut res, cors);
    res
}

pub fn rpc_method_not_found(id: Option<Value>, method: &str, cors: Option<&HeaderMap>) -> Response {
    rpc_err(
        id,
        CODE_METHOD_NOT_FOUND,
        format!("Method not found: {method}"),
        StatusCode::OK,
        cors,
    )
}

pub fn rpc_tool_result(
    id: Option<Value>,
    ok: bool,
    payload: Value,
    cors: Option<&HeaderMap>,
) -> Response {
    let text = match payload {
        Value::String(s) => s,
        other => serde_json::to_string_pretty(&other).unwrap_or_else(|_| other.to_string()),
    };
    rpc_ok(
        id,
        json!({
            "content": [{ "type": "text", "text": text }],
            "isError": !ok,
        }),
        cors,
    )
}

/// Parsed W3C `traceparent` from MCP `params._meta` (SEP-414).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpTraceParent {
    pub version: String,
    pub trace_id: String,
    pub parent_span_id: String,
    pub flags: String,
}

/// Optional remote parent context carried on an MCP request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpTraceMeta {
    pub traceparent: McpTraceParent,
    pub tracestate: Option<String>,
}

fn is_lowercase_hex(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Parse a W3C `traceparent` header value. Invalid values return `None`.
pub fn parse_traceparent(value: &str) -> Option<McpTraceParent> {
    let value = value.trim();
    let mut parts = value.split('-');
    let version = parts.next()?;
    let trace_id = parts.next()?;
    let parent_span_id = parts.next()?;
    let flags = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !is_lowercase_hex(version, 2)
        || !is_lowercase_hex(trace_id, 32)
        || !is_lowercase_hex(parent_span_id, 16)
        || !is_lowercase_hex(flags, 2)
    {
        return None;
    }
    if trace_id.chars().all(|c| c == '0') || parent_span_id.chars().all(|c| c == '0') {
        return None;
    }
    Some(McpTraceParent {
        version: version.to_ascii_lowercase(),
        trace_id: trace_id.to_ascii_lowercase(),
        parent_span_id: parent_span_id.to_ascii_lowercase(),
        flags: flags.to_ascii_lowercase(),
    })
}

/// Read SEP-414 `_meta.traceparent` / `_meta.tracestate` from MCP params.
/// Missing or invalid `traceparent` yields `None` (call proceeds without parent).
pub fn extract_mcp_trace_meta(params: &Value) -> Option<McpTraceMeta> {
    let meta = params.get("_meta")?.as_object()?;
    let traceparent = parse_traceparent(meta.get("traceparent")?.as_str()?)?;
    let tracestate = meta
        .get("tracestate")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(McpTraceMeta {
        traceparent,
        tracestate,
    })
}

/// Build a `tracing` span for an MCP `tools/call`. When `_meta.traceparent` is
/// present, the span records that remote parent so the tool run is a child of
/// the caller trace. Absent or invalid meta leaves an unparented tool span.
///
/// Attach with `.instrument(span)` across `await` points (do not hold
/// `EnteredSpan` in an async handler; it is `!Send`).
pub fn mcp_tool_span(tool_name: &str, params: &Value) -> tracing::Span {
    match extract_mcp_trace_meta(params) {
        Some(meta) => tracing::info_span!(
            "mcp.tools/call",
            otel.kind = "server",
            tool = tool_name,
            trace_id = %meta.traceparent.trace_id,
            parent_span_id = %meta.traceparent.parent_span_id,
            tracestate = meta.tracestate.as_deref().unwrap_or(""),
        ),
        None => tracing::info_span!("mcp.tools/call", otel.kind = "server", tool = tool_name,),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tracing::field::{Field, Visit};
    use tracing::Subscriber;
    use tracing_subscriber::layer::{Context, Layer};
    use tracing_subscriber::registry::LookupSpan;
    use tracing_subscriber::{prelude::*, Registry};

    #[derive(Default, Clone)]
    struct CapturedSpan {
        name: String,
        fields: HashMap<String, String>,
    }

    #[derive(Default)]
    struct FieldVisitor {
        fields: HashMap<String, String>,
    }

    impl Visit for FieldVisitor {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            self.fields.insert(
                field.name().to_string(),
                format!("{value:?}").trim_matches('"').to_string(),
            );
        }

        fn record_str(&mut self, field: &Field, value: &str) {
            self.fields
                .insert(field.name().to_string(), value.to_string());
        }
    }

    #[derive(Clone, Default)]
    struct CaptureLayer {
        spans: Arc<Mutex<Vec<CapturedSpan>>>,
    }

    impl<S> Layer<S> for CaptureLayer
    where
        S: Subscriber + for<'a> LookupSpan<'a>,
    {
        fn on_new_span(
            &self,
            attrs: &tracing::span::Attributes<'_>,
            _id: &tracing::span::Id,
            _ctx: Context<'_, S>,
        ) {
            let mut visitor = FieldVisitor::default();
            attrs.record(&mut visitor);
            self.spans.lock().expect("capture lock").push(CapturedSpan {
                name: attrs.metadata().name().to_string(),
                fields: visitor.fields,
            });
        }
    }

    #[test]
    fn parse_traceparent_accepts_valid_w3c() {
        let parsed = parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
            .expect("valid");
        assert_eq!(parsed.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
        assert_eq!(parsed.parent_span_id, "00f067aa0ba902b7");
        assert_eq!(parsed.flags, "01");
    }

    #[test]
    fn parse_traceparent_rejects_all_zero_ids() {
        assert!(
            parse_traceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01").is_none()
        );
        assert!(
            parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01").is_none()
        );
    }

    #[test]
    fn extract_mcp_trace_meta_reads_sep414_keys() {
        let params = json!({
            "name": "search_spans",
            "arguments": {},
            "_meta": {
                "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                "tracestate": "congo=t61rcWkgMzE"
            }
        });
        let meta = extract_mcp_trace_meta(&params).expect("meta");
        assert_eq!(
            meta.traceparent.trace_id,
            "4bf92f3577b34da6a3ce929d0e0e4736"
        );
        assert_eq!(meta.tracestate.as_deref(), Some("congo=t61rcWkgMzE"));
    }

    #[test]
    fn extract_mcp_trace_meta_absent_or_invalid_is_none() {
        assert!(extract_mcp_trace_meta(&json!({"name": "search_spans"})).is_none());
        assert!(extract_mcp_trace_meta(&json!({
            "name": "search_spans",
            "_meta": { "traceparent": "not-a-traceparent" }
        }))
        .is_none());
    }

    #[test]
    fn tool_span_with_traceparent_is_child_of_caller_trace() {
        let layer = CaptureLayer::default();
        let spans = Arc::clone(&layer.spans);
        let subscriber = Registry::default().with(layer);
        tracing::subscriber::with_default(subscriber, || {
            let params = json!({
                "name": "search_spans",
                "_meta": {
                    "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                    "tracestate": "vendor=1"
                }
            });
            let _guard = mcp_tool_span("search_spans", &params).entered();
        });
        let captured = spans.lock().expect("capture lock");
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].name, "mcp.tools/call");
        assert_eq!(
            captured[0].fields.get("trace_id").map(String::as_str),
            Some("4bf92f3577b34da6a3ce929d0e0e4736")
        );
        assert_eq!(
            captured[0].fields.get("parent_span_id").map(String::as_str),
            Some("00f067aa0ba902b7")
        );
        assert_eq!(
            captured[0].fields.get("tracestate").map(String::as_str),
            Some("vendor=1")
        );
    }

    #[test]
    fn tool_span_without_traceparent_still_enters() {
        let layer = CaptureLayer::default();
        let spans = Arc::clone(&layer.spans);
        let subscriber = Registry::default().with(layer);
        tracing::subscriber::with_default(subscriber, || {
            let _guard = mcp_tool_span("search_spans", &json!({"name": "search_spans"})).entered();
        });
        let captured = spans.lock().expect("capture lock");
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].name, "mcp.tools/call");
        assert!(!captured[0].fields.contains_key("trace_id"));
        assert!(!captured[0].fields.contains_key("parent_span_id"));
    }
}
