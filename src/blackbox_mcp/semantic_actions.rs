use crate::payload_resolver::{parse_json_attr_map, resolve_span_payloads};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const UI_ACTION_SPAN_NAME: &str = "softprobe.ui.action";
pub const NAVIGATION_SETTLE_WINDOW_MS: i64 = 15_000;
const NAV_ACTIONS: &[&str] = &["navigate", "load", "route_change"];
const PASSIVE_ACTIONS: &[&str] = &["scroll", "resize", "viewport", "focus", "blur"];
const SENSITIVE_KEYS: &[&str] = &[
    "password",
    "passcode",
    "pin",
    "secret",
    "token",
    "authorization",
    "cookie",
    "creditcard",
    "cardnumber",
    "cvv",
    "cvc",
    "ssn",
];

/// Legacy helper for non-canonical structured UI action attributes only.
/// Canonical telemetry payloads are strictly opaque (§2) and MUST use [`crate::payload_resolver`].
pub fn strip_sp_json_prefix(raw: &str) -> &str {
    let t = raw.trim();
    t.strip_prefix("sp-json:")
        .or_else(|| t.strip_prefix("sp.json:"))
        .unwrap_or(t)
}

pub fn parse_attr_map(span: &Value) -> HashMap<String, Value> {
    parse_json_attr_map(span.get("attributes"))
}

fn attr_str(attrs: &HashMap<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = attrs.get(*k) {
            if let Some(s) = v.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            } else if let Some(n) = v.as_i64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

fn span_start_ms(span: &Value) -> i64 {
    if let Some(ms) = span.get("startTimeMs").and_then(Value::as_i64) {
        return ms;
    }
    if let Some(ns) = span
        .get("startTimeUnixNano")
        .or_else(|| span.get("start_time_unix_nano"))
    {
        if let Some(n) = ns.as_i64() {
            return n / 1_000_000;
        }
        if let Some(s) = ns.as_str().and_then(|s| s.parse::<i64>().ok()) {
            return s / 1_000_000;
        }
    }
    if let Some(s) = span
        .get("start_time")
        .or_else(|| span.get("timestamp"))
        .and_then(Value::as_str)
    {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis();
        }
    }
    0
}

fn span_end_ms(span: &Value, start_ms: i64) -> i64 {
    if let Some(ms) = span.get("endTimeMs").and_then(Value::as_i64) {
        return ms;
    }
    if let Some(ns) = span
        .get("endTimeUnixNano")
        .or_else(|| span.get("end_time_unix_nano"))
    {
        if let Some(n) = ns.as_i64() {
            return n / 1_000_000;
        }
        if let Some(s) = ns.as_str().and_then(|s| s.parse::<i64>().ok()) {
            return s / 1_000_000;
        }
    }
    if let Some(s) = span.get("end_time").and_then(Value::as_str) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis();
        }
    }
    if let Some(dur) = span.get("duration_ms").and_then(Value::as_i64) {
        return start_ms + dur.max(0);
    }
    start_ms
}

fn parse_action_json(raw: &str) -> Option<Value> {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
        return Some(parsed);
    }
    let trimmed = strip_sp_json_prefix(raw);
    serde_json::from_str::<Value>(trimmed).ok()
}

fn redact_sensitive_json(v: Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, val) in map {
                let lower = k.to_ascii_lowercase().replace(['_', '-'], "");
                if SENSITIVE_KEYS.iter().any(|s| lower.contains(*s)) {
                    out.insert(k, Value::String("[REDACTED]".to_string()));
                } else {
                    out.insert(k, redact_sensitive_json(val));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.into_iter().map(redact_sensitive_json).collect()),
        other => other,
    }
}

fn ms_to_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339()
}

pub(super) fn mobile_platform(action: &Value) -> Option<&str> {
    action
        .get("platform")
        .and_then(Value::as_str)
        .filter(|platform| matches!(*platform, "android" | "ios"))
}

fn http_path(raw: &str) -> String {
    url::Url::parse(raw).map_or_else(
        |_| raw.split(['?', '#']).next().unwrap_or_default().to_owned(),
        |url| url.path().to_owned(),
    )
}

pub(super) fn downstream_http_labels(spans: &[Value]) -> Vec<String> {
    let servers: HashSet<_> = spans
        .iter()
        .filter(|span| span["span_kind"] == "SERVER")
        .filter_map(|span| span["span_id"].as_str())
        .collect();
    spans
        .iter()
        .filter_map(|span| {
            if span["span_kind"] != "CLIENT" || !servers.contains(span["parent_span_id"].as_str()?)
            {
                return None;
            }
            let attrs = parse_attr_map(span);
            let method = attr_str(&attrs, &["http.request.method", "http.method"])?;
            let path = attr_str(&attrs, &["http.route", "url.path", "url.full", "http.url"])?;
            let status = attr_str(&attrs, &["http.response.status_code", "http.status_code"])?;
            Some(format!("{method} {} [{status}]", http_path(&path)))
        })
        .collect()
}

fn mobile_trace_label(action: &Value, trace_id: &str) -> Option<String> {
    mobile_platform(action)?;
    let detail = action["causedTraces"]
        .as_array()?
        .iter()
        .find(|entry| entry["traceId"] == trace_id)?;
    let method = detail["method"].as_str()?;
    let path = http_path(detail["url"].as_str()?);
    let status = detail["status"].as_u64()?;
    Some(format!("{method} {path} [{status}]"))
}

pub fn infer_semantic_actions_from_spans(
    spans: &[Value],
    max_actions: usize,
    include_passive: bool,
) -> Vec<Value> {
    let mut actions: Vec<Value> = Vec::new();
    let mut nav_markers: Vec<(String, i64, String)> = Vec::new();
    let mut covered_trace_ids: HashSet<String> = HashSet::new();

    for span in spans {
        let name = span.get("name").and_then(Value::as_str).unwrap_or("");
        let attrs = parse_attr_map(span);
        let st_ms = span_start_ms(span);
        let en_ms = span_end_ms(span, st_ms);

        let is_ui = name == UI_ACTION_SPAN_NAME
            || attrs.contains_key("sp.ui.action.kind")
            || attrs.contains_key("sp.ui.action.verb")
            || attrs.contains_key("sp.ui.action.payload")
            || attrs.contains_key("sp.ui.action")
            || attrs.contains_key("action.kind");
        if is_ui {
            let mut action_payload = attrs
                .get("sp.ui.action.payload")
                .or_else(|| attrs.get("sp.ui.action"))
                .and_then(Value::as_str)
                .and_then(parse_action_json)
                .filter(|v| v.is_object())
                .unwrap_or_else(|| json!({}));

            let plain_ui_action = attrs
                .get("sp.ui.action")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && !s.starts_with('{')
                        && !s.starts_with('[')
                        && !s.starts_with("sp-json:")
                        && !s.starts_with("sp.json:")
                })
                .map(str::to_string);

            let kind = attr_str(
                &attrs,
                &["sp.ui.action.kind", "sp.ui.action.verb", "action.kind"],
            )
            .or_else(|| {
                action_payload
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .or_else(|| {
                action_payload.get("verb").and_then(|v| {
                    v.as_str()
                        .or_else(|| v.get("name").and_then(Value::as_str))
                        .map(str::to_string)
                })
            })
            .or(plain_ui_action)
            .unwrap_or_else(|| "interaction".to_string());
            let page_url = attr_str(&attrs, &["sp.ui.page.url", "page.url"])
                .or_else(|| {
                    action_payload
                        .get("page")
                        .and_then(|p| p.get("url"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            let caused_attr_val = attrs.get("sp.ui.caused_trace_ids").and_then(|v| match v {
                Value::Array(arr) => Some(arr.clone()),
                Value::String(raw) => {
                    parse_action_json(raw).and_then(|parsed| parsed.as_array().cloned())
                }
                _ => None,
            });
            let caused: Vec<String> = caused_attr_val
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .or_else(|| {
                    action_payload
                        .get("causedTraces")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| {
                                    v.as_str()
                                        .or_else(|| v.get("traceId").and_then(Value::as_str))
                                        .map(str::to_string)
                                })
                                .collect()
                        })
                })
                .unwrap_or_default();
            for tid in &caused {
                covered_trace_ids.insert(tid.clone());
            }

            let normalized_kind = kind.to_ascii_lowercase();
            if !include_passive && PASSIVE_ACTIONS.contains(&normalized_kind.as_str()) {
                continue;
            }
            if NAV_ACTIONS.contains(&kind.as_str()) && !page_url.is_empty() {
                nav_markers.push((page_url.clone(), st_ms, kind.clone()));
            }
            let platform = mobile_platform(&action_payload)
                .map(str::to_owned)
                .or_else(|| {
                    attr_str(&attrs, &["sp.ui.action.platform", "sp.platform"])
                        .filter(|platform| matches!(platform.as_str(), "android" | "ios"))
                });
            if let Some(obj) = action_payload.as_object_mut() {
                obj.entry("kind".to_string()).or_insert_with(|| json!(kind));
                obj.insert("source".to_string(), json!("explicit_ui_action"));
                obj.insert("startedAt".to_string(), json!(ms_to_iso(st_ms)));
                obj.insert("endedAt".to_string(), json!(ms_to_iso(en_ms)));
                if !caused.is_empty() {
                    obj.insert("causedTraceIds".to_string(), json!(caused));
                }
                if let Some(platform) = platform {
                    obj.insert("platform".to_string(), json!(platform));
                    if let Some(source) = attr_str(
                        &attrs,
                        &["sp.ui.action.capture_source", "sp.capture.source"],
                    ) {
                        obj.entry("captureSource").or_insert(json!(source));
                    }
                    if let Some(bundle) = attr_str(
                        &attrs,
                        &[
                            "app.bundle_id",
                            "sp.app.bundle_id",
                            "ios.app.bundle_id",
                            "android.app.package",
                            "device.app.identifier",
                        ],
                    )
                    .or_else(|| {
                        ["service_name", "app_id"]
                            .iter()
                            .filter_map(|key| span.get(*key)?.as_str())
                            .find(|name| name.contains('.'))
                            .map(str::to_owned)
                    }) {
                        obj.entry("bundleId").or_insert(json!(bundle));
                    }
                }
            }
            actions.push(redact_sensitive_json(action_payload));
        }
    }

    let mut unmatched: Vec<(i64, Value)> = Vec::new();
    for span in spans {
        let tid = span
            .get("trace_id")
            .or_else(|| span.get("traceId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if tid.is_empty() || covered_trace_ids.contains(&tid) {
            continue;
        }
        let attrs = parse_attr_map(span);
        let method = attr_str(&attrs, &["http.request.method", "http.method"]);
        let url_val = attr_str(&attrs, &["url.full", "http.url", "url.path"]);
        let (Some(method), Some(url_str)) = (method, url_val) else {
            continue;
        };
        let st_ms = span_start_ms(span);
        let en_ms = span_end_ms(span, st_ms);

        let attached_to_nav = nav_markers.iter().any(|(_, nav_ms, _)| {
            let dt = st_ms - *nav_ms;
            (0..=NAVIGATION_SETTLE_WINDOW_MS).contains(&dt)
        });
        if attached_to_nav {
            for act in actions.iter_mut().rev() {
                let kind = act.get("kind").and_then(Value::as_str).unwrap_or("");
                if NAV_ACTIONS.contains(&kind) {
                    if let Some(obj) = act.as_object_mut() {
                        let list = obj
                            .entry("causedTraceIds".to_string())
                            .or_insert_with(|| json!([]));
                        if let Some(arr) = list.as_array_mut() {
                            if !arr.iter().any(|x| x.as_str() == Some(tid.as_str())) {
                                arr.push(json!(tid));
                            }
                        }
                    }
                    break;
                }
            }
            covered_trace_ids.insert(tid);
            continue;
        }

        let resolved = resolve_span_payloads(span);
        let mut http_obj = json!({ "method": method, "url": url_str });
        if let Some(obj) = http_obj.as_object_mut() {
            if !resolved.is_http_lossless() {
                obj.insert(
                    "payloadCapture".to_string(),
                    serde_json::to_value(resolved.http_capture_meta()).unwrap_or(Value::Null),
                );
            }
        }
        unmatched.push((
            st_ms,
            json!({
                "kind": "network_call",
                "source": "inferred_browser_http",
                "startedAt": ms_to_iso(st_ms),
                "endedAt": ms_to_iso(en_ms),
                "http": http_obj,
                "causedTraceIds": [tid],
            }),
        ));
    }

    for (_, act) in unmatched {
        actions.push(redact_sensitive_json(act));
    }
    actions.sort_by(|a, b| {
        let sa = a.get("startedAt").and_then(Value::as_str).unwrap_or("");
        let sb = b.get("startedAt").and_then(Value::as_str).unwrap_or("");
        sa.cmp(sb)
    });
    if actions.len() > max_actions {
        actions.truncate(max_actions);
    }
    actions
}

pub fn format_semantic_actions_timeline(
    session_id: &str,
    actions: &[Value],
    trace_summaries: &HashMap<String, Value>,
) -> String {
    let mut header = format!("Session: {session_id}");
    if let Some(mobile) = actions
        .iter()
        .find(|action| mobile_platform(action).is_some())
    {
        if let Some(platform) = mobile_platform(mobile) {
            header.push_str(&format!(" | Platform: {platform}"));
        }
        for (key, label) in [("captureSource", "Capture"), ("bundleId", "Bundle")] {
            if let Some(value) = mobile.get(key).and_then(Value::as_str) {
                header.push_str(&format!(" | {label}: {value}"));
            }
        }
    }
    header.push_str(&format!(" | Actions: {}", actions.len()));
    let mut lines = vec![header];
    let mut flow = 1;
    let mut starts_flow = true;
    for (i, act) in actions.iter().enumerate() {
        if starts_flow {
            lines.push(String::new());
            lines.push(format!("[FLOW {flow}]"));
            flow += 1;
        }
        let kind = act.get("kind").and_then(Value::as_str).unwrap_or("action");
        let ts = act.get("startedAt").and_then(Value::as_str).unwrap_or("");
        let target = act
            .get("target")
            .or_else(|| act.pointer("/verb/target"))
            .and_then(|t| {
                t.get("accessibleName")
                    .or_else(|| t.get("text"))
                    .or_else(|| t.get("selector"))
                    .and_then(Value::as_str)
            })
            .or_else(|| {
                act.get("http")
                    .and_then(|h| h.get("url"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("");
        let mut line = format!("{}. [{ts}] {kind}", i + 1);
        if !target.is_empty() {
            line.push_str(&format!(" -> {target}"));
        }
        if mobile_platform(act).is_some() {
            if let Some(id) = act.pointer("/verb/target/testId").and_then(Value::as_str) {
                line.push_str(&format!(" [testId={}]", json!(id)));
            }
            if act.pointer("/verb/value/kind").and_then(Value::as_str) == Some("secret") {
                if let Some(slot) = act.pointer("/verb/value/slot").and_then(Value::as_str) {
                    line.push_str(&format!(" = <secret:{slot}>"));
                }
            }
        }
        lines.push(line);
        if let Some(ids) = act.get("causedTraceIds").and_then(Value::as_array) {
            for trace_id in ids.iter().filter_map(Value::as_str) {
                if let Some(detail) = mobile_trace_label(act, trace_id) {
                    lines.push(format!("     -> trace {trace_id} {detail}"));
                    if let Some(entries) = trace_summaries
                        .get(trace_id)
                        .and_then(|trace| trace["downstream"].as_array())
                    {
                        let labels = entries.iter().filter_map(Value::as_str).collect::<Vec<_>>();
                        if !labels.is_empty() {
                            lines.push(format!("        downstream: {}", labels.join(", ")));
                        }
                    }
                    continue;
                }
                let trace = match trace_summaries
                    .get(trace_id)
                    .and_then(|s| s["rootName"].as_str())
                {
                    Some(root) => format!("     -> trace {trace_id} ({root})"),
                    None => format!("     -> trace {trace_id}"),
                };
                lines.push(trace);
            }
        }
        starts_flow =
            act["endPath"] == "/" && act["startPath"].as_str().is_some_and(|path| path != "/");
    }
    lines.push(String::new());
    lines.push("Hint: Call get_trace(trace_id) to inspect full request/response payloads.".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_bundle_survives_both_session_query_shapes() {
        for field in ["service_name", "app_id"] {
            let span = json!({
                (field): "com.example.invite",
                "attributes": {
                    "sp.ui.action.platform": "android",
                    "sp.ui.action.kind": "tap"
                }
            });
            let actions = infer_semantic_actions_from_spans(&[span], 50, false);
            assert_eq!(actions[0]["bundleId"], "com.example.invite", "{field}");
            let text = format_semantic_actions_timeline("mobile", &actions, &HashMap::new());
            assert!(text.contains("Bundle: com.example.invite"), "{field}");
        }
    }

    #[test]
    fn mobile_bundle_prefers_explicit_attributes_and_ignores_plain_names() {
        let mut span = json!({
            "service_name": "client",
            "app_id": "com.example.invite",
            "attributes": {
                "sp.ui.action.platform": "android",
                "sp.ui.action.kind": "tap",
                "android.app.package": "com.example.override"
            }
        });
        let bundle = |span: Value| {
            infer_semantic_actions_from_spans(&[span], 50, false)[0]
                .get("bundleId")
                .cloned()
        };
        assert_eq!(bundle(span.clone()), Some(json!("com.example.override")));
        span["attributes"]["android.app.package"] = Value::Null;
        assert_eq!(bundle(span.clone()), Some(json!("com.example.invite")));
        span["app_id"] = json!("client");
        assert_eq!(bundle(span), None);
    }

    #[test]
    fn extracts_ui_actions_and_folds_browser_http_calls() {
        let spans = vec![
            json!({
                "span_id": "s-click",
                "trace_id": "t-ui",
                "name": "ui.click",
                "span_type": "ui",
                "start_time": "2026-10-01T10:00:00.000Z",
                "end_time": "2026-10-01T10:00:00.100Z",
                "attributes": {
                    "sp.ui.action": "click",
                    "sp.ui.target": "Search Hotels",
                    "sp.ui.caused_trace_ids": "[\"t-api\"]",
                    "sp.ui.token": "Bearer secret-jwt"
                }
            }),
            json!({
                "span_id": "s-http",
                "trace_id": "t-orphan",
                "name": "POST /api/search",
                "span_type": "http",
                "start_time": "2026-10-01T10:00:01.000Z",
                "end_time": "2026-10-01T10:00:01.200Z",
                "attributes": {
                    "http.request.method": "POST",
                    "url.full": "http://127.0.0.1:8080/api/search"
                }
            }),
            json!({
                "span_id": "s-scroll",
                "trace_id": "t-scroll",
                "name": "softprobe.ui.action",
                "span_type": "ui",
                "start_time": "2026-10-01T10:00:02.000Z",
                "end_time": "2026-10-01T10:00:02.050Z",
                "attributes": {
                    "sp.ui.action.kind": "scroll"
                }
            }),
        ];
        let actions = infer_semantic_actions_from_spans(&spans, 50, false);
        assert_eq!(actions.len(), 2);
        let with_passive = infer_semantic_actions_from_spans(&spans, 50, true);
        assert_eq!(with_passive.len(), 3);
        assert_eq!(actions[0]["kind"], "click");
        assert_eq!(actions[0]["causedTraceIds"], json!(["t-api"]));
        assert_eq!(actions[1]["kind"], "network_call");
        assert_eq!(actions[1]["causedTraceIds"], json!(["t-orphan"]));

        let mut summaries = HashMap::new();
        summaries.insert("t-api".to_string(), json!({ "rootName": "GET /hotels" }));
        let timeline = format_semantic_actions_timeline("sess-1", &actions, &summaries);
        assert!(timeline.starts_with("Session: sess-1"));
        assert!(timeline.contains("[FLOW 1]"));
        assert!(timeline.contains("-> trace t-api (GET /hotels)"));
        assert!(timeline.contains("get_trace(trace_id)"));
        assert!(timeline.contains("http://127.0.0.1:8080/api/search"));
    }
}
