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
use serde_json::Value;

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

use softprobe_runtime::payload_policy::PayloadPolicy;

/// Recording-only marker for a synthetic Event whose raw bytes are an Arex Target.
pub(crate) const TARGET_SOURCE: &str = "__softprobe.arex_target_source";

struct SpanTargetSideSpec<'a> {
    attr_key: &'a str,
    event_name: &'a str,
    body_attr_key: &'a str,
    body_aliases: &'a [&'static str],
    span_start_ns: u64,
}

pub fn sync_target_attributes_and_events(
    attrs: &[KeyValue],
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
            body_aliases: PayloadPolicy::HTTP_REQUEST_BODY_ALIASES,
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
            body_aliases: PayloadPolicy::HTTP_RESPONSE_BODY_ALIASES,
            span_start_ns,
        },
    );
    (req_json, resp_json)
}

fn sync_one_side(
    attrs: &[KeyValue],
    events: &mut Vec<OtlpSpanEvent>,
    spec: SpanTargetSideSpec<'_>,
) -> String {
    let existing_attr = find_kv_str(attrs, spec.attr_key).filter(|s| !s.trim().is_empty());

    // §1.2, §1.4.3, §4.1.B, §5.3.2, G15:
    // Inspect ALL matching same-side Events across ALL 4 supported HTTP body aliases before
    // synthesizing a body. Treat ANY existing body alias (including explicit empty `""`) on ANY
    // matching Event as authoritative so we NEVER overwrite `""`, NEVER re-wrap/transcode raw
    // encoded Target bytes, and NEVER insert a competing Target body into a headers-only sibling
    // Event (which would create an ambiguous multi-body Event representation in thelake).
    let mut first_ev_idx: Option<usize> = None;
    for (idx, ev) in events.iter().enumerate() {
        if ev.name != spec.event_name {
            continue;
        }
        if first_ev_idx.is_none() {
            first_ev_idx = Some(idx);
        }
        for &alias in spec.body_aliases {
            if let Some(raw_ev_body) = find_kv_str(&ev.attributes, alias) {
                return raw_ev_body;
            }
        }
    }

    if let Some(target_str) = existing_attr {
        let idx = first_ev_idx.unwrap_or_else(|| {
            events.push(OtlpSpanEvent {
                time_unix_nano: spec.span_start_ns,
                name: spec.event_name.to_string(),
                attributes: Vec::new(),
                dropped_attributes_count: 0,
            });
            events.len() - 1
        });
        // Keep the typed wire bytes for replay. Promotion needs to distinguish this
        // synthetic body from an ordinary user payload with a JSON "body" property.
        upsert_kv_str(&mut events[idx].attributes, spec.body_attr_key, &target_str);
        upsert_kv_str(&mut events[idx].attributes, TARGET_SOURCE, spec.attr_key);
        return target_str;
    }

    // Legacy event with only headers/metadata and NO raw body: leave absent so Backend's
    // 4-state `ABSENT` classification never receives a fabricated Target wrapper (§1.4.3).
    String::new()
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

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
    use opentelemetry_proto::tonic::trace::v1::span::Event as OtlpEvent;

    fn str_kv(k: &str, v: &str) -> KeyValue {
        KeyValue {
            key: k.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(v.to_string())),
            }),
        }
    }

    fn get_kv<'a>(kvs: &'a [KeyValue], key: &str) -> Option<&'a str> {
        kvs.iter().find(|kv| kv.key == key).and_then(|kv| {
            kv.value.as_ref().and_then(|v| match &v.value {
                Some(any_value::Value::StringValue(s)) => Some(s.as_str()),
                _ => None,
            })
        })
    }

    #[test]
    fn sync_one_side_preserves_second_event_body_without_injecting_into_headers_only_first_event() {
        let span_attrs = vec![
            str_kv(
                "sp_target_request_json",
                r#"{"body":"ATTR_REQ_MUST_NOT_INJECT"}"#,
            ),
            str_kv(
                "sp_target_response_json",
                r#"{"body":"ATTR_RESP_MUST_NOT_INJECT"}"#,
            ),
        ];
        let mut events = vec![
            OtlpEvent {
                time_unix_nano: 1,
                name: "http.request".to_string(),
                attributes: vec![str_kv(
                    "http.request.headers",
                    r#"{"content-type":"application/json"}"#,
                )],
                dropped_attributes_count: 0,
            },
            OtlpEvent {
                time_unix_nano: 2,
                name: "http.request".to_string(),
                attributes: vec![str_kv("http.request.body", "AUTHORITATIVE_REQ_EVENT_2")],
                dropped_attributes_count: 0,
            },
            OtlpEvent {
                time_unix_nano: 3,
                name: "http.response".to_string(),
                attributes: vec![str_kv("http.response.headers", r#"{"x-resp":"1"}"#)],
                dropped_attributes_count: 0,
            },
            OtlpEvent {
                time_unix_nano: 4,
                name: "http.response".to_string(),
                attributes: vec![str_kv("http.response.body", "AUTHORITATIVE_RESP_EVENT_2")],
                dropped_attributes_count: 0,
            },
        ];

        sync_target_attributes_and_events(&span_attrs, &mut events, 10);

        assert_eq!(events.len(), 4);
        assert_eq!(
            get_kv(&events[0].attributes, "http.request.body"),
            None,
            "headers-only first http.request Event must NOT receive a competing body from sp_target_request_json"
        );
        assert_eq!(
            get_kv(&events[1].attributes, "http.request.body"),
            Some("AUTHORITATIVE_REQ_EVENT_2")
        );
        assert_eq!(
            get_kv(&events[2].attributes, "http.response.body"),
            None,
            "headers-only first http.response Event must NOT receive a competing body from sp_target_response_json"
        );
        assert_eq!(
            get_kv(&events[3].attributes, "http.response.body"),
            Some("AUTHORITATIVE_RESP_EVENT_2")
        );
    }

    #[test]
    fn sync_one_side_preserves_explicit_empty_string_event_body() {
        let span_attrs = vec![
            str_kv("sp_target_request_json", r#"{"body":"NON_EMPTY_ATTR_REQ"}"#),
            str_kv("sp_target_resp", "NON_EMPTY_ATTR_RESP"),
        ];
        let mut events = vec![
            OtlpEvent {
                time_unix_nano: 1,
                name: "http.request".to_string(),
                attributes: vec![str_kv("http.request.body", "")],
                dropped_attributes_count: 0,
            },
            OtlpEvent {
                time_unix_nano: 2,
                name: "http.response".to_string(),
                attributes: vec![str_kv("http.response.body", "")],
                dropped_attributes_count: 0,
            },
        ];

        sync_target_attributes_and_events(&span_attrs, &mut events, 10);

        assert_eq!(get_kv(&events[0].attributes, "http.request.body"), Some(""));
        assert_eq!(
            get_kv(&events[1].attributes, "http.response.body"),
            Some("")
        );
    }

    #[test]
    fn sync_one_side_recognizes_all_four_body_aliases_across_partial_events_and_empty_values() {
        let span_attrs = vec![
            str_kv(
                "sp_target_request_json",
                r#"{"body":"ATTR_REQ_MUST_NOT_INJECT"}"#,
            ),
            str_kv(
                "sp_target_response_json",
                r#"{"body":"ATTR_RESP_MUST_NOT_INJECT"}"#,
            ),
        ];

        for (req_alias, resp_alias) in PayloadPolicy::HTTP_REQUEST_BODY_ALIASES
            .iter()
            .zip(PayloadPolicy::HTTP_RESPONSE_BODY_ALIASES.iter())
        {
            for val in ["AUTHORITATIVE_ALIAS_BODY", ""] {
                let mut events = vec![
                    OtlpEvent {
                        time_unix_nano: 1,
                        name: "http.request".to_string(),
                        attributes: vec![str_kv("http.request.headers", r#"{"x-a":"1"}"#)],
                        dropped_attributes_count: 0,
                    },
                    OtlpEvent {
                        time_unix_nano: 2,
                        name: "http.request".to_string(),
                        attributes: vec![str_kv(req_alias, val)],
                        dropped_attributes_count: 0,
                    },
                    OtlpEvent {
                        time_unix_nano: 3,
                        name: "http.response".to_string(),
                        attributes: vec![str_kv("http.response.headers", r#"{"x-b":"2"}"#)],
                        dropped_attributes_count: 0,
                    },
                    OtlpEvent {
                        time_unix_nano: 4,
                        name: "http.response".to_string(),
                        attributes: vec![str_kv(resp_alias, val)],
                        dropped_attributes_count: 0,
                    },
                ];

                let (req_out, resp_out) =
                    sync_target_attributes_and_events(&span_attrs, &mut events, 10);
                assert_eq!(req_out, val, "request alias `{req_alias}` with val `{val}`");
                assert_eq!(
                    resp_out, val,
                    "response alias `{resp_alias}` with val `{val}`"
                );
                assert_eq!(
                    get_kv(&events[0].attributes, "http.request.body"),
                    None,
                    "headers-only first http.request Event must NOT receive competing body when sibling carries `{req_alias}`=`{val}`"
                );
                assert_eq!(get_kv(&events[1].attributes, req_alias), Some(val));
                assert_eq!(
                    get_kv(&events[2].attributes, "http.response.body"),
                    None,
                    "headers-only first http.response Event must NOT receive competing body when sibling carries `{resp_alias}`=`{val}`"
                );
                assert_eq!(get_kv(&events[3].attributes, resp_alias), Some(val));
            }
        }
    }
}
