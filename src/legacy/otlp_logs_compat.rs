//! Legacy agent flat-JSON log ingestion compatibility shim.
//!
//! Scheduled for removal in Wave 1 (`PR-CLEANUP-1`, Spec B §7.1) once all active
//! agents emit standard OTLP `LogRecord` batches over `http/protobuf`.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use softprobe_runtime::models::Log as LogData;
use std::collections::HashMap;

/// Convert legacy SoftProbe agent flat JSON log payload (object or array) into `LogData` rows.
/// Returns `(accepted_logs, rejected_count)`.
pub fn convert_agent_flat_logs_json(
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

/// Build the legacy `X-Sp-Log-Batch` HTTP response for flat JSON agent log batches.
pub fn agent_flat_logs_response(ingested_count: usize, rejected_count: usize) -> Response {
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
