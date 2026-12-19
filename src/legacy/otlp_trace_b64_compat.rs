//! Legacy OTLP trace Base64 body decoding and mocker attribute normalization shim.
//!
//! Scheduled for removal in Wave 2 (`PR-CLEANUP-2`, Spec B §7.2) once all recording
//! agents have migrated to `sp.rec.v1` and legacy rolling partitions have drained.

use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine as _,
};
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::trace::v1::span::Event as OtlpSpanEvent;
use serde_json::{json, Value};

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

pub fn is_dotted_mocker_attr(key: &str) -> bool {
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

pub fn normalize_dotted_mocker_attrs(attrs: &mut [KeyValue]) {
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

pub fn sync_target_attributes_and_events(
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
