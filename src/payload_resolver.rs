//! Centralized `softprobe.telemetry.v1` payload resolver for Blackbox Rust consumers
//! (`blackbox_mcp/tools.rs`, `mocker.rs`, `routes.rs`, `blackbox_mcp/semantic_actions.rs`).
//!
//! Enforces:
//! - 4-way independent field-level suppression & omission precedence across
//!   `(request_body, request_headers, response_body, response_headers)` plus DB/RPC/MQ Events;
//! - Opaque canonical plaintext strings (never strips `sp.json:`/`sp-json:`, never trims,
//!   never heuristically base64-decodes, preserves explicit `""` as `Some("")`);
//! - Duplicate and partial Event merging with stringified boolean/number compatibility;
//! - Safe OBI `http_body` helper coalescing that NEVER overrides suppressed, omitted, or
//!   already-present (including `""`) parent fields;
//! - Structured `PayloadFieldState` & `HttpPayloadCaptureMeta` flags so test-case promotion
//!   never impersonates truncated/redacted/omitted/suppressed captures as lossless.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use softprobe_runtime::payload_policy::{
    canonical_events, status_keys, visibility, PayloadPolicy, SESSION_ID_ASCII_MAX,
    SESSION_ID_ASCII_MIN, SESSION_ID_MAX_BYTES, SESSION_ID_MIN_BYTES,
};
use std::collections::{BTreeMap, HashMap};

/// Strict `session.id` raw grammar shared across all 5 repos (§2):
/// printable non-whitespace ASCII `0x21..=0x7E`, `1..=128` bytes, NO trimming.
pub fn is_valid_session_id(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (SESSION_ID_MIN_BYTES..=SESSION_ID_MAX_BYTES).contains(&bytes.len())
        && bytes
            .iter()
            .all(|&b| (SESSION_ID_ASCII_MIN..=SESSION_ID_ASCII_MAX).contains(&b))
}

/// Validate a raw `session.id` without trimming or normalization, returning `Some(raw)` iff valid.
pub fn validate_raw_session_id(raw: &str) -> Option<&str> {
    if is_valid_session_id(raw) {
        Some(raw)
    } else {
        None
    }
}

/// Structured capture state for a single telemetry payload field (§3.2, §5.3.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum PayloadFieldState {
    #[default]
    Absent,
    Present,
    Truncated,
    Redacted,
    TruncatedAndRedacted,
    Omitted {
        reason: String,
    },
    Disabled,
    PolicySuppressed,
}

impl PayloadFieldState {
    pub fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }

    pub fn is_suppressed_or_omitted(&self) -> bool {
        matches!(
            self,
            Self::Omitted { .. } | Self::Disabled | Self::PolicySuppressed
        )
    }

    pub fn is_lossless(&self) -> bool {
        matches!(self, Self::Absent | Self::Present)
    }

    pub fn from_present_flags(truncated: bool, redacted: bool) -> Self {
        match (truncated, redacted) {
            (true, true) => Self::TruncatedAndRedacted,
            (true, false) => Self::Truncated,
            (false, true) => Self::Redacted,
            (false, false) => Self::Present,
        }
    }
}

/// Provenance of a resolved payload value, used to keep legacy transformations strictly
/// confined to `LegacyMockerTarget` / `LegacyAttribute` and never touch canonical plaintext (§2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PayloadSourceKind {
    #[default]
    None,
    CanonicalEvent,
    PhysicalColumn,
    LegacyAttribute,
    LegacyMockerTarget,
}

/// Resolved single payload field with exact preserved string value and capture state.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ResolvedPayloadField {
    pub value: Option<String>,
    pub state: PayloadFieldState,
    pub source: PayloadSourceKind,
}

impl ResolvedPayloadField {
    pub fn absent() -> Self {
        Self {
            value: None,
            state: PayloadFieldState::Absent,
            source: PayloadSourceKind::None,
        }
    }

    pub fn disabled() -> Self {
        Self {
            value: None,
            state: PayloadFieldState::Disabled,
            source: PayloadSourceKind::None,
        }
    }

    pub fn policy_suppressed() -> Self {
        Self {
            value: None,
            state: PayloadFieldState::PolicySuppressed,
            source: PayloadSourceKind::None,
        }
    }

    pub fn omitted(reason: String) -> Self {
        Self {
            value: None,
            state: PayloadFieldState::Omitted { reason },
            source: PayloadSourceKind::CanonicalEvent,
        }
    }

    /// True iff an OBI `http_body` helper span is permitted to supply a value for this field.
    pub fn can_fill_from_helper(&self) -> bool {
        self.value.is_none() && self.state.is_absent()
    }
}

/// Serializable HTTP 4-field capture completeness metadata attached to promoted test cases & stubs
/// so omitted/suppressed/truncated/redacted captures never impersonate lossless replay fixtures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpPayloadCaptureMeta {
    pub lossless: bool,
    pub request_body: PayloadFieldState,
    pub request_headers: PayloadFieldState,
    pub response_body: PayloadFieldState,
    pub response_headers: PayloadFieldState,
}

impl HttpPayloadCaptureMeta {
    pub fn from_resolved(resolved: &ResolvedSpanPayloads) -> Self {
        let lossless = resolved.request_body.state.is_lossless()
            && resolved.request_headers.state.is_lossless()
            && resolved.response_body.state.is_lossless()
            && resolved.response_headers.state.is_lossless();
        Self {
            lossless,
            request_body: resolved.request_body.state.clone(),
            request_headers: resolved.request_headers.state.clone(),
            response_body: resolved.response_body.state.clone(),
            response_headers: resolved.response_headers.state.clone(),
        }
    }
}

/// Complete resolved telemetry payloads for one span across HTTP, DB, RPC, and MQ.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ResolvedSpanPayloads {
    pub request_body: ResolvedPayloadField,
    pub request_headers: ResolvedPayloadField,
    pub request_headers_map: BTreeMap<String, String>,
    pub response_body: ResolvedPayloadField,
    pub response_headers: ResolvedPayloadField,
    pub response_headers_map: BTreeMap<String, String>,
    pub db_query: ResolvedPayloadField,
    pub rpc_request_body: ResolvedPayloadField,
    pub rpc_response_body: ResolvedPayloadField,
    pub mq_messages: Vec<ResolvedPayloadField>,
    pub span_capture_disabled: bool,
    pub span_policy_suppressed: bool,
    pub headers_capture_disabled: bool,
}

impl ResolvedSpanPayloads {
    pub fn http_capture_meta(&self) -> HttpPayloadCaptureMeta {
        HttpPayloadCaptureMeta::from_resolved(self)
    }

    pub fn is_http_lossless(&self) -> bool {
        self.request_body.state.is_lossless()
            && self.request_headers.state.is_lossless()
            && self.response_body.state.is_lossless()
            && self.response_headers.state.is_lossless()
    }
}

/// Parse an OTLP JSON boolean value supporting native bool, integer (`0`/`1`), and stringified
/// `"true"`/`"false"`/`"1"`/`"0"` (TheLake persists Event attributes as string maps; §2).
pub fn parse_otlp_bool(val: &Value) -> Option<bool> {
    match val {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n.as_i64().and_then(|i| match i {
            1 => Some(true),
            0 => Some(false),
            _ => None,
        }),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// Extract an exact raw string from an attribute/event value WITHOUT trimming or stripping prefixes.
fn exact_string_value(val: &Value) -> Option<String> {
    match val {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

/// Parse an attribute container (either flat JSON object map or OTLP KeyValue array) preserving
/// exact string values byte-for-byte.
pub fn parse_json_attr_map(raw: Option<&Value>) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    let Some(attrs) = raw else {
        return map;
    };
    if let Some(obj) = attrs.as_object() {
        for (k, v) in obj {
            map.insert(k.clone(), v.clone());
        }
        return map;
    }
    if let Some(arr) = attrs.as_array() {
        for entry in arr {
            let Some(k) = entry.get("key").and_then(Value::as_str) else {
                continue;
            };
            let val = entry.get("value").unwrap_or(&Value::Null);
            let normalized =
                if let Some(s) = val.get("stringValue").or_else(|| val.get("string_value")) {
                    s.clone()
                } else if let Some(b) = val.get("boolValue").or_else(|| val.get("bool_value")) {
                    b.clone()
                } else if let Some(i) = val.get("intValue").or_else(|| val.get("int_value")) {
                    i.clone()
                } else if let Some(d) = val.get("doubleValue").or_else(|| val.get("double_value")) {
                    d.clone()
                } else {
                    val.clone()
                };
            map.insert(k.to_string(), normalized);
        }
    }
    map
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<String> {
    let s = val.and_then(Value::as_str)?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn first_exact_attr_string(
    attrs: &HashMap<String, Value>,
    keys: &[&'static str],
) -> Option<(String, &'static str)> {
    for &key in keys {
        if let Some(val) = attrs.get(key) {
            if let Some(s) = exact_string_value(val) {
                return Some((s, key));
            }
        }
    }
    None
}

/// Normalize HTTP headers from either a JSON object/string map or `http.<side>.header.*` attributes.
/// Lowercases header names and converts string/array/scalar values consistently.
pub fn parse_normalized_headers_json(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return out;
    };
    let Some(obj) = parsed.as_object() else {
        return out;
    };
    insert_headers_from_json_object(obj, &mut out);
    out
}

fn insert_headers_from_json_object(obj: &Map<String, Value>, out: &mut BTreeMap<String, String>) {
    for (k, v) in obj {
        let lower = k.trim().to_ascii_lowercase();
        if lower.is_empty() {
            continue;
        }
        let val_str = match v {
            Value::String(s) => Some(s.clone()),
            Value::Array(arr) => {
                let joined: Vec<String> = arr
                    .iter()
                    .filter_map(|item| match item {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        Value::Bool(b) => Some(b.to_string()),
                        _ => None,
                    })
                    .collect();
                if joined.is_empty() {
                    None
                } else {
                    Some(joined.join(", "))
                }
            }
            Value::Number(n) => Some(n.to_string()),
            Value::Bool(b) => Some(b.to_string()),
            _ => None,
        };
        if let Some(sv) = val_str {
            out.insert(lower, sv);
        }
    }
}

fn extract_prefixed_headers_from_attrs(
    attrs: &HashMap<String, Value>,
    prefix: &str,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in attrs {
        if let Some(rest) = k.strip_prefix(prefix) {
            let lower = rest.trim().to_ascii_lowercase();
            if lower.is_empty() {
                continue;
            }
            if let Some(sv) = exact_string_value(v) {
                out.insert(lower, sv);
            }
        }
    }
    out
}

/// Strip hop-by-hop headers not suitable for portable replay entry capture (`host`, `content-length`,
/// `traceparent`, `tracestate`).
pub fn filter_headers_for_replay_entry(
    headers: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    headers
        .iter()
        .filter(|(k, _)| {
            !matches!(
                k.as_str(),
                "host" | "content-length" | "traceparent" | "tracestate"
            )
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[derive(Default)]
struct MergedCanonicalEventSide {
    target_source: Option<String>,
    body: Option<String>,
    headers_raw: Option<String>,
    body_omitted_reason: Option<String>,
    headers_omitted_reason: Option<String>,
    truncated: bool,
    redacted: bool,
}

fn collect_canonical_event_side(
    events: &[Value],
    event_name: &str,
    body_keys: &[&'static str],
    headers_key: Option<&str>,
) -> MergedCanonicalEventSide {
    let mut acc = MergedCanonicalEventSide::default();
    for ev in events {
        let Some(ev_obj) = ev.as_object() else {
            continue;
        };
        if ev_obj.get("name").and_then(Value::as_str) != Some(event_name) {
            continue;
        }
        let ev_attrs = parse_json_attr_map(ev_obj.get("attributes"));

        if acc.body_omitted_reason.is_none() {
            acc.body_omitted_reason =
                non_empty_trimmed_str(ev_attrs.get(status_keys::PAYLOAD_OMITTED_REASON));
        }
        if acc.headers_omitted_reason.is_none() {
            acc.headers_omitted_reason =
                non_empty_trimmed_str(ev_attrs.get(status_keys::PAYLOAD_HEADERS_OMITTED_REASON));
        }
        if ev_attrs
            .get(status_keys::PAYLOAD_TRUNCATED)
            .and_then(parse_otlp_bool)
            == Some(true)
        {
            acc.truncated = true;
        }
        if ev_attrs
            .get(status_keys::PAYLOAD_REDACTED)
            .and_then(parse_otlp_bool)
            == Some(true)
        {
            acc.redacted = true;
        }
        if acc.body.is_none() {
            if let Some((val, _)) = first_exact_attr_string(&ev_attrs, body_keys) {
                acc.body = Some(val);
                acc.target_source = ev_attrs
                    .get(crate::legacy::otlp_trace_b64_compat::TARGET_SOURCE)
                    .and_then(exact_string_value);
            }
        }
        if let Some(hk) = headers_key {
            if acc.headers_raw.is_none() {
                if let Some(v) = ev_attrs.get(hk).and_then(exact_string_value) {
                    acc.headers_raw = Some(v);
                }
            }
        }
    }
    acc
}

fn is_span_http_like(span: &Value, attrs: &HashMap<String, Value>, events: &[Value]) -> bool {
    if attrs.contains_key("http.request.method")
        || attrs.contains_key("http.method")
        || attrs.contains_key("http.response.status_code")
        || attrs.contains_key("http.status_code")
        || attrs.contains_key("url.path")
        || attrs.contains_key("url.full")
        || attrs.contains_key("http.route")
        || span.get("http_request_body").is_some()
        || span.get("http_response_body").is_some()
        || span.get("http_request_method").is_some()
    {
        return true;
    }
    events.iter().any(|ev| {
        matches!(
            ev.get("name").and_then(Value::as_str),
            Some(canonical_events::HTTP_REQUEST | canonical_events::HTTP_RESPONSE)
        )
    })
}

fn is_legacy_mocker_fallback_allowed(span: &Value, attrs: &HashMap<String, Value>) -> bool {
    // Never allow sp_target_* fallback on explicit OBSERVATION rows (§1.2, §4.1.A).
    if span
        .get("ingest_provenance")
        .and_then(Value::as_str)
        .is_some_and(|p| p == "OBSERVATION")
    {
        return false;
    }
    // Only allow sp_target_* fallback when the span explicitly looks like a legacy mocker
    // recording row (carrying sp_category_type / record_category).
    attrs.contains_key("sp_category_type")
        || attrs.contains_key("record_category")
        || span
            .get("record_category")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
}

fn extract_legacy_target_body(attrs: &HashMap<String, Value>, key: &str) -> Option<String> {
    let raw = attrs.get(key).and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    parsed.get("body").and_then(Value::as_str).map(String::from)
}

fn extract_legacy_target_headers(
    attrs: &HashMap<String, Value>,
    key: &str,
) -> Option<(String, BTreeMap<String, String>)> {
    let raw = attrs.get(key).and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let hdr_val = parsed.get("attributes")?.get("Headers")?;
    let mut map = BTreeMap::new();
    match hdr_val {
        Value::Object(obj) => {
            insert_headers_from_json_object(obj, &mut map);
            if map.is_empty() {
                return None;
            }
            let raw_json = serde_json::to_string(&map).ok()?;
            Some((raw_json, map))
        }
        Value::String(s) => {
            let parsed_map = parse_normalized_headers_json(s);
            if parsed_map.is_empty() {
                return None;
            }
            Some((s.clone(), parsed_map))
        }
        _ => None,
    }
}

/// Resolve all telemetry payloads (HTTP 4-way, DB, RPC, MQ) on a single span JSON object
/// obeying v3.1 §2, §3.2, §4.1.A, and §5.3.4 precedence & opacity rules.
pub fn resolve_span_payloads(span: &Value) -> ResolvedSpanPayloads {
    let attrs = parse_json_attr_map(span.get("attributes"));
    let events = span
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let capture_raw = non_empty_trimmed_str(attrs.get(status_keys::PAYLOAD_CAPTURE));
    let span_policy_suppressed =
        capture_raw.as_deref() == Some(status_keys::CAPTURE_POLICY_SUPPRESSED);
    let span_capture_disabled = capture_raw.as_deref() == Some(status_keys::CAPTURE_DISABLED);
    let global_suppressed = capture_raw
        .as_deref()
        .is_some_and(PayloadPolicy::is_global_payload_suppressed_value);

    let headers_capture_disabled =
        non_empty_trimmed_str(attrs.get(status_keys::PAYLOAD_HEADERS_CAPTURE))
            .as_deref()
            .is_some_and(PayloadPolicy::is_headers_capture_disabled_value);

    // Persisted internal omission flags (from summary/windowed rows if present)
    let internal_omitted =
        |key: &str| -> bool { attrs.get(key).and_then(parse_otlp_bool).unwrap_or(false) };

    let req_ev = collect_canonical_event_side(
        &events,
        canonical_events::HTTP_REQUEST,
        PayloadPolicy::HTTP_REQUEST_BODY_ALIASES,
        Some(canonical_events::HTTP_REQUEST_HEADERS),
    );
    let resp_ev = collect_canonical_event_side(
        &events,
        canonical_events::HTTP_RESPONSE,
        PayloadPolicy::HTTP_RESPONSE_BODY_ALIASES,
        Some(canonical_events::HTTP_RESPONSE_HEADERS),
    );
    let db_ev = collect_canonical_event_side(
        &events,
        canonical_events::DB_QUERY,
        &[canonical_events::DB_QUERY_TEXT, "db.statement"],
        None,
    );
    let rpc_req_ev = collect_canonical_event_side(
        &events,
        canonical_events::RPC_REQUEST,
        &[canonical_events::RPC_REQUEST_BODY],
        None,
    );
    let rpc_resp_ev = collect_canonical_event_side(
        &events,
        canonical_events::RPC_RESPONSE,
        &[canonical_events::RPC_RESPONSE_BODY],
        None,
    );

    let http_like = is_span_http_like(span, &attrs, &events);
    let legacy_mocker_ok = is_legacy_mocker_fallback_allowed(span, &attrs);

    // Only a body synthesized from a recording Target has this provenance. A real
    // Event wins even when it is valid Target-shaped JSON. Never replace a partial
    // capture with the full contents of a legacy attribute.
    let event_body = |body: String, state, source: Option<&str>, key: &str| {
        if legacy_mocker_ok
            && state == PayloadFieldState::Present
            && source == Some(key)
            && attrs.get(key).and_then(Value::as_str) == Some(&body)
        {
            if let Some(value) = extract_legacy_target_body(&attrs, key) {
                return ResolvedPayloadField {
                    value: Some(value),
                    state,
                    source: PayloadSourceKind::LegacyMockerTarget,
                };
            }
        }
        ResolvedPayloadField {
            value: Some(body),
            state,
            source: PayloadSourceKind::CanonicalEvent,
        }
    };

    // 1. HTTP Request Body
    let request_body = if global_suppressed {
        if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        }
    } else if let Some(reason) = req_ev.body_omitted_reason.clone() {
        ResolvedPayloadField::omitted(reason)
    } else if internal_omitted("__softprobe.omitted.http.request.body") {
        ResolvedPayloadField::omitted("omitted".to_string())
    } else if let Some(body) = req_ev.body {
        event_body(
            body,
            PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
            req_ev.target_source.as_deref(),
            "sp_target_request_json",
        )
    } else if let Some(col_val) = span
        .get("http_request_body")
        .and_then(exact_string_value)
        .or_else(|| {
            if http_like {
                span.get("input").and_then(exact_string_value)
            } else {
                None
            }
        })
    {
        ResolvedPayloadField {
            value: Some(col_val),
            state: PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
            source: PayloadSourceKind::PhysicalColumn,
        }
    } else if let Some((attr_val, _)) =
        first_exact_attr_string(&attrs, PayloadPolicy::HTTP_REQUEST_BODY_ALIASES)
    {
        ResolvedPayloadField {
            value: Some(attr_val),
            state: PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
            source: PayloadSourceKind::LegacyAttribute,
        }
    } else if legacy_mocker_ok {
        if let Some(mocker_body) = extract_legacy_target_body(&attrs, "sp_target_request_json") {
            ResolvedPayloadField {
                value: Some(mocker_body),
                state: PayloadFieldState::Present,
                source: PayloadSourceKind::LegacyMockerTarget,
            }
        } else {
            ResolvedPayloadField::absent()
        }
    } else {
        ResolvedPayloadField::absent()
    };

    // 2. HTTP Request Headers (independent of request_body!)
    let (request_headers, request_headers_map) = if global_suppressed {
        (
            if span_policy_suppressed {
                ResolvedPayloadField::policy_suppressed()
            } else {
                ResolvedPayloadField::disabled()
            },
            BTreeMap::new(),
        )
    } else if headers_capture_disabled {
        (ResolvedPayloadField::disabled(), BTreeMap::new())
    } else if let Some(reason) = req_ev.headers_omitted_reason.clone() {
        (ResolvedPayloadField::omitted(reason), BTreeMap::new())
    } else if internal_omitted("__softprobe.omitted.http.request.headers") {
        (
            ResolvedPayloadField::omitted("omitted".to_string()),
            BTreeMap::new(),
        )
    } else if let Some(raw_h) = req_ev.headers_raw {
        let map = parse_normalized_headers_json(&raw_h);
        (
            ResolvedPayloadField {
                value: Some(raw_h),
                state: PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
                source: PayloadSourceKind::CanonicalEvent,
            },
            map,
        )
    } else if let Some(col_h) = span
        .get("http_request_headers")
        .and_then(exact_string_value)
    {
        let map = parse_normalized_headers_json(&col_h);
        (
            ResolvedPayloadField {
                value: Some(col_h),
                state: PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
                source: PayloadSourceKind::PhysicalColumn,
            },
            map,
        )
    } else if let Some(attr_h) = attrs
        .get(canonical_events::HTTP_REQUEST_HEADERS)
        .and_then(exact_string_value)
    {
        let map = parse_normalized_headers_json(&attr_h);
        (
            ResolvedPayloadField {
                value: Some(attr_h),
                state: PayloadFieldState::from_present_flags(req_ev.truncated, req_ev.redacted),
                source: PayloadSourceKind::LegacyAttribute,
            },
            map,
        )
    } else {
        let prefixed = extract_prefixed_headers_from_attrs(&attrs, "http.request.header.");
        if !prefixed.is_empty() {
            let raw_json = serde_json::to_string(&prefixed).unwrap_or_else(|_| "{}".to_string());
            (
                ResolvedPayloadField {
                    value: Some(raw_json),
                    state: PayloadFieldState::Present,
                    source: PayloadSourceKind::LegacyAttribute,
                },
                prefixed,
            )
        } else if legacy_mocker_ok {
            if let Some((raw_json, map)) =
                extract_legacy_target_headers(&attrs, "sp_target_request_json")
            {
                (
                    ResolvedPayloadField {
                        value: Some(raw_json),
                        state: PayloadFieldState::Present,
                        source: PayloadSourceKind::LegacyMockerTarget,
                    },
                    map,
                )
            } else {
                (ResolvedPayloadField::absent(), BTreeMap::new())
            }
        } else {
            (ResolvedPayloadField::absent(), BTreeMap::new())
        }
    };

    // 3. HTTP Response Body
    let response_body = if global_suppressed {
        if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        }
    } else if let Some(reason) = resp_ev.body_omitted_reason.clone() {
        ResolvedPayloadField::omitted(reason)
    } else if internal_omitted("__softprobe.omitted.http.response.body") {
        ResolvedPayloadField::omitted("omitted".to_string())
    } else if let Some(body) = resp_ev.body {
        event_body(
            body,
            PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
            resp_ev.target_source.as_deref(),
            "sp_target_response_json",
        )
    } else if let Some(col_val) = span
        .get("http_response_body")
        .and_then(exact_string_value)
        .or_else(|| {
            if http_like {
                span.get("output").and_then(exact_string_value)
            } else {
                None
            }
        })
    {
        ResolvedPayloadField {
            value: Some(col_val),
            state: PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
            source: PayloadSourceKind::PhysicalColumn,
        }
    } else if let Some((attr_val, _)) =
        first_exact_attr_string(&attrs, PayloadPolicy::HTTP_RESPONSE_BODY_ALIASES)
    {
        ResolvedPayloadField {
            value: Some(attr_val),
            state: PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
            source: PayloadSourceKind::LegacyAttribute,
        }
    } else if legacy_mocker_ok {
        if let Some(mocker_body) = extract_legacy_target_body(&attrs, "sp_target_response_json") {
            ResolvedPayloadField {
                value: Some(mocker_body),
                state: PayloadFieldState::Present,
                source: PayloadSourceKind::LegacyMockerTarget,
            }
        } else {
            ResolvedPayloadField::absent()
        }
    } else {
        ResolvedPayloadField::absent()
    };

    // 4. HTTP Response Headers (independent of response_body!)
    let (response_headers, response_headers_map) = if global_suppressed {
        (
            if span_policy_suppressed {
                ResolvedPayloadField::policy_suppressed()
            } else {
                ResolvedPayloadField::disabled()
            },
            BTreeMap::new(),
        )
    } else if headers_capture_disabled {
        (ResolvedPayloadField::disabled(), BTreeMap::new())
    } else if let Some(reason) = resp_ev.headers_omitted_reason.clone() {
        (ResolvedPayloadField::omitted(reason), BTreeMap::new())
    } else if internal_omitted("__softprobe.omitted.http.response.headers") {
        (
            ResolvedPayloadField::omitted("omitted".to_string()),
            BTreeMap::new(),
        )
    } else if let Some(raw_h) = resp_ev.headers_raw {
        let map = parse_normalized_headers_json(&raw_h);
        (
            ResolvedPayloadField {
                value: Some(raw_h),
                state: PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
                source: PayloadSourceKind::CanonicalEvent,
            },
            map,
        )
    } else if let Some(col_h) = span
        .get("http_response_headers")
        .and_then(exact_string_value)
    {
        let map = parse_normalized_headers_json(&col_h);
        (
            ResolvedPayloadField {
                value: Some(col_h),
                state: PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
                source: PayloadSourceKind::PhysicalColumn,
            },
            map,
        )
    } else if let Some(attr_h) = attrs
        .get(canonical_events::HTTP_RESPONSE_HEADERS)
        .and_then(exact_string_value)
    {
        let map = parse_normalized_headers_json(&attr_h);
        (
            ResolvedPayloadField {
                value: Some(attr_h),
                state: PayloadFieldState::from_present_flags(resp_ev.truncated, resp_ev.redacted),
                source: PayloadSourceKind::LegacyAttribute,
            },
            map,
        )
    } else {
        let prefixed = extract_prefixed_headers_from_attrs(&attrs, "http.response.header.");
        if !prefixed.is_empty() {
            let raw_json = serde_json::to_string(&prefixed).unwrap_or_else(|_| "{}".to_string());
            (
                ResolvedPayloadField {
                    value: Some(raw_json),
                    state: PayloadFieldState::Present,
                    source: PayloadSourceKind::LegacyAttribute,
                },
                prefixed,
            )
        } else if legacy_mocker_ok {
            if let Some((raw_json, map)) =
                extract_legacy_target_headers(&attrs, "sp_target_response_json")
            {
                (
                    ResolvedPayloadField {
                        value: Some(raw_json),
                        state: PayloadFieldState::Present,
                        source: PayloadSourceKind::LegacyMockerTarget,
                    },
                    map,
                )
            } else {
                (ResolvedPayloadField::absent(), BTreeMap::new())
            }
        } else {
            (ResolvedPayloadField::absent(), BTreeMap::new())
        }
    };

    // 5. DB Query
    let db_query = if global_suppressed {
        if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        }
    } else if let Some(reason) = db_ev.body_omitted_reason {
        ResolvedPayloadField::omitted(reason)
    } else if internal_omitted("__softprobe.omitted.db.query") {
        ResolvedPayloadField::omitted("omitted".to_string())
    } else if let Some(q) = db_ev.body {
        ResolvedPayloadField {
            value: Some(q),
            state: PayloadFieldState::from_present_flags(db_ev.truncated, db_ev.redacted),
            source: PayloadSourceKind::CanonicalEvent,
        }
    } else if let Some((q, _)) =
        first_exact_attr_string(&attrs, &[canonical_events::DB_QUERY_TEXT, "db.statement"])
    {
        ResolvedPayloadField {
            value: Some(q),
            state: PayloadFieldState::from_present_flags(db_ev.truncated, db_ev.redacted),
            source: PayloadSourceKind::LegacyAttribute,
        }
    } else {
        ResolvedPayloadField::absent()
    };

    // 6. RPC Request & Response
    let rpc_request_body = if global_suppressed {
        if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        }
    } else if let Some(reason) = rpc_req_ev.body_omitted_reason {
        ResolvedPayloadField::omitted(reason)
    } else if internal_omitted("__softprobe.omitted.rpc.request") {
        ResolvedPayloadField::omitted("omitted".to_string())
    } else if let Some(body) = rpc_req_ev.body {
        ResolvedPayloadField {
            value: Some(body),
            state: PayloadFieldState::from_present_flags(rpc_req_ev.truncated, rpc_req_ev.redacted),
            source: PayloadSourceKind::CanonicalEvent,
        }
    } else if let Some((body, _)) =
        first_exact_attr_string(&attrs, &[canonical_events::RPC_REQUEST_BODY])
    {
        ResolvedPayloadField {
            value: Some(body),
            state: PayloadFieldState::from_present_flags(rpc_req_ev.truncated, rpc_req_ev.redacted),
            source: PayloadSourceKind::LegacyAttribute,
        }
    } else {
        ResolvedPayloadField::absent()
    };

    let rpc_response_body = if global_suppressed {
        if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        }
    } else if let Some(reason) = rpc_resp_ev.body_omitted_reason {
        ResolvedPayloadField::omitted(reason)
    } else if internal_omitted("__softprobe.omitted.rpc.response") {
        ResolvedPayloadField::omitted("omitted".to_string())
    } else if let Some(body) = rpc_resp_ev.body {
        ResolvedPayloadField {
            value: Some(body),
            state: PayloadFieldState::from_present_flags(
                rpc_resp_ev.truncated,
                rpc_resp_ev.redacted,
            ),
            source: PayloadSourceKind::CanonicalEvent,
        }
    } else if let Some((body, _)) =
        first_exact_attr_string(&attrs, &[canonical_events::RPC_RESPONSE_BODY])
    {
        ResolvedPayloadField {
            value: Some(body),
            state: PayloadFieldState::from_present_flags(
                rpc_resp_ev.truncated,
                rpc_resp_ev.redacted,
            ),
            source: PayloadSourceKind::LegacyAttribute,
        }
    } else {
        ResolvedPayloadField::absent()
    };

    // 7. MQ Messages
    let mut mq_messages = Vec::new();
    if global_suppressed {
        let suppressed_field = if span_policy_suppressed {
            ResolvedPayloadField::policy_suppressed()
        } else {
            ResolvedPayloadField::disabled()
        };
        let has_mq_context = attrs.contains_key("messaging.system")
            || events.iter().any(|ev| {
                ev.get("name").and_then(Value::as_str) == Some(canonical_events::MESSAGING_MESSAGE)
            });
        if has_mq_context {
            mq_messages.push(suppressed_field);
        }
    } else {
        for ev in &events {
            if ev.get("name").and_then(Value::as_str) != Some(canonical_events::MESSAGING_MESSAGE) {
                continue;
            }
            let ev_attrs = parse_json_attr_map(ev.get("attributes"));
            if let Some(reason) =
                non_empty_trimmed_str(ev_attrs.get(status_keys::PAYLOAD_OMITTED_REASON))
            {
                mq_messages.push(ResolvedPayloadField::omitted(reason));
                continue;
            }
            let truncated = ev_attrs
                .get(status_keys::PAYLOAD_TRUNCATED)
                .and_then(parse_otlp_bool)
                == Some(true);
            let redacted = ev_attrs
                .get(status_keys::PAYLOAD_REDACTED)
                .and_then(parse_otlp_bool)
                == Some(true);
            if let Some(body) = ev_attrs
                .get(canonical_events::MESSAGING_MESSAGE_BODY)
                .and_then(exact_string_value)
            {
                mq_messages.push(ResolvedPayloadField {
                    value: Some(body),
                    state: PayloadFieldState::from_present_flags(truncated, redacted),
                    source: PayloadSourceKind::CanonicalEvent,
                });
            } else {
                mq_messages.push(ResolvedPayloadField::absent());
            }
        }
        if mq_messages.is_empty() {
            if internal_omitted("__softprobe.omitted.messaging.message") {
                mq_messages.push(ResolvedPayloadField::omitted("omitted".to_string()));
            } else if let Some((body, _)) =
                first_exact_attr_string(&attrs, &[canonical_events::MESSAGING_MESSAGE_BODY])
            {
                mq_messages.push(ResolvedPayloadField {
                    value: Some(body),
                    state: PayloadFieldState::Present,
                    source: PayloadSourceKind::LegacyAttribute,
                });
            }
        }
    }

    ResolvedSpanPayloads {
        request_body,
        request_headers,
        request_headers_map,
        response_body,
        response_headers,
        response_headers_map,
        db_query,
        rpc_request_body,
        rpc_response_body,
        mq_messages,
        span_capture_disabled,
        span_policy_suppressed,
        headers_capture_disabled,
    }
}

fn is_replay_env_value(val: &Value) -> bool {
    if let Some(i) = val.as_i64() {
        return i == 2;
    }
    if let Some(u) = val.as_u64() {
        return u == 2;
    }
    if let Some(f) = val.as_f64() {
        return f == 2.0;
    }
    if let Some(s) = val.as_str() {
        return s.trim().parse::<i64>().ok() == Some(2);
    }
    false
}

/// Evaluate §1.2 `isObservationVisible` on a JSON span object (checking BOTH `sp.mode` and
/// `sp_mode`, all replay ID keys, all `env == 2` keys, and strict `sp.obs.mode` independently
/// across span & resource attributes, failing closed on any present non-`"legacy"` value).
pub fn is_span_observation_visible(span: &Value) -> bool {
    let attrs = parse_json_attr_map(
        span.get("attributes")
            .or_else(|| span.get("spanAttributes")),
    );
    let res_attrs = parse_json_attr_map(
        span.get("resource_attributes")
            .or_else(|| span.get("resourceAttributes")),
    );
    let sources = [&attrs, &res_attrs];

    // Top-level promoted replay columns (if present on a SpanRow JSON).
    if non_empty_trimmed_str(span.get("record_replay_id")).is_some() {
        return false;
    }
    if let Some(env_val) = span.get("record_environment") {
        if is_replay_env_value(env_val) {
            return false;
        }
    }

    // Check strict sp.obs.mode independently across every attribute source:
    // absent or exact string "legacy" only; ANY present non-string / null / empty / other value fails closed!
    for src in sources {
        if let Some(raw) = src.get(visibility::OBS_MODE_KEY) {
            if raw.as_str() != Some(visibility::OBS_MODE_ALLOWED_VISIBLE) {
                return false;
            }
        }
    }

    // Check replay ID keys
    for src in sources {
        for &k in visibility::REPLAY_ID_KEYS {
            if non_empty_trimmed_str(src.get(k)).is_some() {
                return false;
            }
        }
        // Also cover legacy Arex replay header/tag aliases
        for k in [
            "arex-replay-id",
            "sp.arex.replay.id",
            "arex_replay_id",
            "arex.replay.id",
        ] {
            if non_empty_trimmed_str(src.get(k)).is_some() {
                return false;
            }
        }
    }

    // Check replay environment == 2 (including numeric strings like "02", "+2", " 2 ")
    for src in sources {
        for &k in visibility::REPLAY_ENVIRONMENT_KEYS {
            if let Some(v) = src.get(k) {
                if is_replay_env_value(v) {
                    return false;
                }
            }
        }
        if let Some(v) = src.get("arex.record.environment") {
            if is_replay_env_value(v) {
                return false;
            }
        }
    }

    // Check BOTH sp.mode and sp_mode (case-insensitive trimmed IN ("replay", "full-replay"))
    for src in sources {
        for &k in visibility::REPLAY_MODE_KEYS {
            if let Some(v) = src.get(k).and_then(Value::as_str) {
                let norm = v.trim().to_ascii_lowercase();
                if visibility::REPLAY_MODE_VALUES.contains(&norm.as_str()) {
                    return false;
                }
            }
        }
    }

    true
}

fn is_http_body_helper_span(span: &Value, attrs: &HashMap<String, Value>) -> bool {
    if span.get("name").and_then(Value::as_str) == Some("softprobe.http.body.capture") {
        return true;
    }
    if span.get("span_type").and_then(Value::as_str) == Some("http_body") {
        return true;
    }
    for k in [
        "sp.span.type",
        "sp_span_type",
        "span_type",
        "observation_type",
        "sp.observation.type",
    ] {
        if attrs.get(k).and_then(Value::as_str) == Some("http_body") {
            return true;
        }
    }
    false
}

fn upsert_canonical_event_field(
    span_obj: &mut Map<String, Value>,
    event_name: &str,
    attr_key: &str,
    attr_val: &str,
    state: &PayloadFieldState,
) {
    let events_val = span_obj
        .entry("events".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !events_val.is_array() {
        *events_val = Value::Array(Vec::new());
    }
    let arr = events_val.as_array_mut().expect("array");
    let target = if let Some(existing) = arr
        .iter_mut()
        .find(|e| e.get("name").and_then(Value::as_str) == Some(event_name))
    {
        existing
    } else {
        arr.push(json!({
            "name": event_name,
            "attributes": {}
        }));
        arr.last_mut().expect("just pushed")
    };
    if let Some(ev_obj) = target.as_object_mut() {
        let ev_attrs = ev_obj
            .entry("attributes".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !ev_attrs.is_object() {
            let parsed = parse_json_attr_map(Some(ev_attrs));
            let mut converted = Map::new();
            for (k, v) in parsed {
                converted.insert(k, v);
            }
            *ev_attrs = Value::Object(converted);
        }
        if let Some(map) = ev_attrs.as_object_mut() {
            map.insert(attr_key.to_string(), Value::String(attr_val.to_string()));
            match state {
                PayloadFieldState::Truncated => {
                    map.insert(status_keys::PAYLOAD_TRUNCATED.to_string(), json!(true));
                }
                PayloadFieldState::Redacted => {
                    map.insert(status_keys::PAYLOAD_REDACTED.to_string(), json!(true));
                }
                PayloadFieldState::TruncatedAndRedacted => {
                    map.insert(status_keys::PAYLOAD_TRUNCATED.to_string(), json!(true));
                    map.insert(status_keys::PAYLOAD_REDACTED.to_string(), json!(true));
                }
                _ => {}
            }
        }
    }
}

/// Coalesce OBI `http_body` helper spans onto their parent spans using the centralized
/// 4-way independent suppression & omission precedence (§4.1.A, §5.3.4, G12).
///
/// Guarantees:
/// - Never lets an OBI `http_body` helper override a parent field that is `Disabled`,
///   `PolicySuppressed`, `Omitted`, or already `Present` (including explicit `""`).
/// - Never merges a non-observation-visible / replay helper onto a visible parent.
/// - Preserves canonical plaintext strings opaquely (no prefix stripping, no trimming, no base64 decode).
/// - Scrubs suppressed/omitted `input`/`output`/`http_request_*`/`http_response_*` fields on spans.
pub fn coalesce_http_body_spans(spans: Vec<Value>) -> Vec<Value> {
    let mut bodies_by_parent: HashMap<String, Vec<Value>> = HashMap::new();
    let mut regular = Vec::new();

    for sp in spans {
        let attrs = parse_json_attr_map(sp.get("attributes"));
        if is_http_body_helper_span(&sp, &attrs) {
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

        let parent_visible = is_span_observation_visible(sp);
        let mut resolved = resolve_span_payloads(sp);

        if let Some(body_spans) = bodies_by_parent.remove(&sid) {
            for bs in body_spans {
                // Never merge an invisible/replay helper onto a visible parent.
                if parent_visible && !is_span_observation_visible(&bs) {
                    continue;
                }
                let helper = resolve_span_payloads(&bs);

                if resolved.request_body.can_fill_from_helper()
                    && helper.request_body.value.is_some()
                    && !helper.request_body.state.is_suppressed_or_omitted()
                {
                    if let Some(obj) = sp.as_object_mut() {
                        if let Some(ref val) = helper.request_body.value {
                            upsert_canonical_event_field(
                                obj,
                                canonical_events::HTTP_REQUEST,
                                canonical_events::HTTP_REQUEST_BODY,
                                val,
                                &helper.request_body.state,
                            );
                        }
                    }
                    resolved.request_body = helper.request_body;
                }

                if resolved.request_headers.can_fill_from_helper()
                    && helper.request_headers.value.is_some()
                    && !helper.request_headers.state.is_suppressed_or_omitted()
                {
                    if let Some(obj) = sp.as_object_mut() {
                        if let Some(ref val) = helper.request_headers.value {
                            upsert_canonical_event_field(
                                obj,
                                canonical_events::HTTP_REQUEST,
                                canonical_events::HTTP_REQUEST_HEADERS,
                                val,
                                &helper.request_headers.state,
                            );
                        }
                    }
                    resolved.request_headers = helper.request_headers;
                    resolved.request_headers_map = helper.request_headers_map;
                }

                if resolved.response_body.can_fill_from_helper()
                    && helper.response_body.value.is_some()
                    && !helper.response_body.state.is_suppressed_or_omitted()
                {
                    if let Some(obj) = sp.as_object_mut() {
                        if let Some(ref val) = helper.response_body.value {
                            upsert_canonical_event_field(
                                obj,
                                canonical_events::HTTP_RESPONSE,
                                canonical_events::HTTP_RESPONSE_BODY,
                                val,
                                &helper.response_body.state,
                            );
                        }
                    }
                    resolved.response_body = helper.response_body;
                }

                if resolved.response_headers.can_fill_from_helper()
                    && helper.response_headers.value.is_some()
                    && !helper.response_headers.state.is_suppressed_or_omitted()
                {
                    if let Some(obj) = sp.as_object_mut() {
                        if let Some(ref val) = helper.response_headers.value {
                            upsert_canonical_event_field(
                                obj,
                                canonical_events::HTTP_RESPONSE,
                                canonical_events::HTTP_RESPONSE_HEADERS,
                                val,
                                &helper.response_headers.state,
                            );
                        }
                    }
                    resolved.response_headers = helper.response_headers;
                    resolved.response_headers_map = helper.response_headers_map;
                }
            }
        }

        // Surface opaque canonical HTTP bodies onto `http_request_body`/`http_response_body` and
        // `input`/`output`, while strictly scrubbing suppressed/omitted fields and preserving
        // `LegacyMockerTarget` provenance (never flattening legacy target payloads into
        // PhysicalColumn-shaped fields that mask their legacy provenance during mock promotion!).
        if let Some(obj) = sp.as_object_mut() {
            if resolved.request_body.state.is_suppressed_or_omitted() {
                obj.remove("http_request_body");
                obj.remove("input");
            } else if resolved.request_body.source != PayloadSourceKind::LegacyMockerTarget {
                if let Some(ref req) = resolved.request_body.value {
                    obj.insert("http_request_body".to_string(), Value::String(req.clone()));
                    obj.insert("input".to_string(), Value::String(req.clone()));
                }
            }

            if resolved.request_headers.state.is_suppressed_or_omitted() {
                obj.remove("http_request_headers");
            } else if resolved.request_headers.source != PayloadSourceKind::LegacyMockerTarget {
                if let Some(ref req_h) = resolved.request_headers.value {
                    obj.insert(
                        "http_request_headers".to_string(),
                        Value::String(req_h.clone()),
                    );
                }
            }

            if resolved.response_body.state.is_suppressed_or_omitted() {
                obj.remove("http_response_body");
                obj.remove("output");
            } else if resolved.response_body.source != PayloadSourceKind::LegacyMockerTarget {
                if let Some(ref resp) = resolved.response_body.value {
                    obj.insert(
                        "http_response_body".to_string(),
                        Value::String(resp.clone()),
                    );
                    obj.insert("output".to_string(), Value::String(resp.clone()));
                }
            }

            if resolved.response_headers.state.is_suppressed_or_omitted() {
                obj.remove("http_response_headers");
            } else if resolved.response_headers.source != PayloadSourceKind::LegacyMockerTarget {
                if let Some(ref resp_h) = resolved.response_headers.value {
                    obj.insert(
                        "http_response_headers".to_string(),
                        Value::String(resp_h.clone()),
                    );
                }
            }
        }
    }

    regular
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_opaque_canonical_literals_preserved_byte_for_byte() {
        let span = json!({
            "span_id": "s1",
            "name": "POST /echo",
            "attributes": {
                "http.request.method": "POST",
                "url.path": "/echo"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "sp.json:hello",
                        "http.request.headers": "{\"content-type\":\"text/plain\"}"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "http.response.body": "  hello  "
                    }
                }
            ]
        });
        let resolved = resolve_span_payloads(&span);
        assert_eq!(
            resolved.request_body.value.as_deref(),
            Some("sp.json:hello")
        );
        assert_eq!(resolved.request_body.state, PayloadFieldState::Present);
        assert_eq!(resolved.response_body.value.as_deref(), Some("  hello  "));
        assert_eq!(resolved.response_body.state, PayloadFieldState::Present);

        let span2 = json!({
            "span_id": "s2",
            "name": "POST /echo2",
            "attributes": { "http.request.method": "POST" },
            "events": [
                {
                    "name": "http.request",
                    "attributes": { "http.request.body": "SGVsbG8=" }
                },
                {
                    "name": "http.response",
                    "attributes": { "http.response.body": "" }
                }
            ]
        });
        let r2 = resolve_span_payloads(&span2);
        assert_eq!(r2.request_body.value.as_deref(), Some("SGVsbG8="));
        assert_eq!(r2.response_body.value.as_deref(), Some(""));
        assert_eq!(r2.response_body.state, PayloadFieldState::Present);

        let span3 = json!({
            "span_id": "s3",
            "name": "POST /echo3",
            "attributes": { "http.request.method": "POST" },
            "events": [
                {
                    "name": "http.request",
                    "attributes": { "http.request.body": "sp-json:hello" }
                }
            ]
        });
        let r3 = resolve_span_payloads(&span3);
        assert_eq!(r3.request_body.value.as_deref(), Some("sp-json:hello"));
    }

    #[test]
    fn four_way_independent_suppression_omission_and_obi_helper_blocking() {
        // Case A: req body binary-omitted, req headers preserved; resp headers budget-omitted, resp body preserved.
        // An OBI helper with bodies & headers MUST NOT override the omitted fields!
        let parent = json!({
            "span_id": "parent-1",
            "trace_id": "t1",
            "name": "POST /upload",
            "attributes": {
                "http.request.method": "POST",
                "http.request.body": "ATTR_LEAK_BLOCKED",
                "http.response.headers": "{\"leak\":\"blocked\"}"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "payload.omitted_reason": "binary",
                        "http.request.headers": "{\"content-type\":\"application/octet-stream\"}"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "http.response.body": "{\"ok\":true}",
                        "payload.headers.omitted_reason": "budget_exceeded"
                    }
                }
            ]
        });
        let helper = json!({
            "span_id": "helper-1",
            "parent_span_id": "parent-1",
            "trace_id": "t1",
            "name": "softprobe.http.body.capture",
            "span_type": "http_body",
            "attributes": {
                "sp.span.type": "http_body",
                "sp.parent.span_id": "parent-1"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "OBI_HELPER_MUST_NOT_OVERRIDE",
                        "http.request.headers": "{\"x-helper\":\"blocked\"}"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "http.response.body": "OBI_RESP_MUST_NOT_OVERRIDE",
                        "http.response.headers": "{\"x-helper-resp\":\"blocked\"}"
                    }
                }
            ]
        });

        let coalesced = coalesce_http_body_spans(vec![parent, helper]);
        assert_eq!(coalesced.len(), 1);
        let resolved = resolve_span_payloads(&coalesced[0]);
        assert_eq!(resolved.request_body.value, None);
        assert_eq!(
            resolved.request_body.state,
            PayloadFieldState::Omitted {
                reason: "binary".to_string()
            }
        );
        assert_eq!(
            resolved
                .request_headers_map
                .get("content-type")
                .map(String::as_str),
            Some("application/octet-stream")
        );
        assert_eq!(
            resolved.response_body.value.as_deref(),
            Some("{\"ok\":true}")
        );
        assert_eq!(resolved.response_headers.value, None);
        assert_eq!(
            resolved.response_headers.state,
            PayloadFieldState::Omitted {
                reason: "budget_exceeded".to_string()
            }
        );
        assert!(!resolved.is_http_lossless());
        assert!(coalesced[0].get("http_request_body").is_none());
        assert!(coalesced[0].get("input").is_none());
        assert!(coalesced[0].get("http_response_headers").is_none());
    }

    #[test]
    fn headers_capture_disabled_preserves_body_and_blocks_helper_headers() {
        let parent = json!({
            "span_id": "p-hdr",
            "name": "POST /no-headers",
            "attributes": {
                "http.request.method": "POST",
                "payload.headers.capture": "disabled",
                "http.request.headers": "{\"authorization\":\"blocked\"}"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "{\"keep\":\"me\"}"
                    }
                }
            ]
        });
        let helper = json!({
            "span_id": "h-hdr",
            "parent_span_id": "p-hdr",
            "name": "softprobe.http.body.capture",
            "attributes": { "sp.span.type": "http_body" },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.headers": "{\"x-helper\":\"blocked\"}"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "http.response.body": "{\"from-helper\":true}",
                        "http.response.headers": "{\"x-resp\":\"blocked\"}"
                    }
                }
            ]
        });
        let coalesced = coalesce_http_body_spans(vec![parent, helper]);
        let r = resolve_span_payloads(&coalesced[0]);
        assert_eq!(r.request_body.value.as_deref(), Some("{\"keep\":\"me\"}"));
        assert_eq!(r.request_headers.value, None);
        assert_eq!(r.request_headers.state, PayloadFieldState::Disabled);
        assert_eq!(
            r.response_body.value.as_deref(),
            Some("{\"from-helper\":true}")
        );
        assert_eq!(r.response_headers.value, None);
        assert_eq!(r.response_headers.state, PayloadFieldState::Disabled);
    }

    #[test]
    fn duplicate_and_partial_events_merge_and_omission_wins() {
        let span = json!({
            "span_id": "dup-1",
            "attributes": { "http.request.method": "POST" },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "{\"part\":1}",
                        "payload.truncated": "true"
                    }
                },
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.headers": "{\"x-trace\":\"ok\"}",
                        "payload.redacted": "true"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "http.response.body": "SHOULD_BE_SUPPRESSED"
                    }
                },
                {
                    "name": "http.response",
                    "attributes": {
                        "payload.omitted_reason": "redaction_error"
                    }
                }
            ]
        });
        let r = resolve_span_payloads(&span);
        assert_eq!(r.request_body.value.as_deref(), Some("{\"part\":1}"));
        assert_eq!(
            r.request_body.state,
            PayloadFieldState::TruncatedAndRedacted
        );
        assert_eq!(
            r.request_headers_map.get("x-trace").map(String::as_str),
            Some("ok")
        );
        assert_eq!(r.response_body.value, None);
        assert_eq!(
            r.response_body.state,
            PayloadFieldState::Omitted {
                reason: "redaction_error".to_string()
            }
        );
    }

    #[test]
    fn session_id_strict_raw_grammar_matches_contract() {
        assert!(is_valid_session_id("sess+abc=123"));
        assert_eq!(
            validate_raw_session_id("sess+abc=123"),
            Some("sess+abc=123")
        );
        assert!(is_valid_session_id("a"));
        assert!(is_valid_session_id(&"x".repeat(128)));
        assert!(!is_valid_session_id(""));
        assert!(!is_valid_session_id(" bad"));
        assert!(!is_valid_session_id("bad "));
        assert_eq!(validate_raw_session_id(" session+1 "), None);
        assert!(!is_valid_session_id("bad space"));
        assert!(!is_valid_session_id("bad\ttab"));
        assert!(!is_valid_session_id(&"x".repeat(129)));
    }

    #[test]
    fn is_span_observation_visible_matches_strict_cross_repo_matrix() {
        // Row 1: conflicting span sp.obs.mode="legacy" + resource sp.obs.mode="obs_disabled" -> hidden!
        let conflicting = json!({
            "attributes": { "sp.obs.mode": "legacy" },
            "resource_attributes": { "sp.obs.mode": "obs_disabled" }
        });
        assert!(!is_span_observation_visible(&conflicting));

        // Symmetric conflict: resource="legacy", span="direct_obs" -> hidden!
        let conflicting_rev = json!({
            "attributes": { "sp.obs.mode": "direct_obs" },
            "resource_attributes": { "sp.obs.mode": "legacy" }
        });
        assert!(!is_span_observation_visible(&conflicting_rev));

        // Row 2: numeric string replay environment values ("02", "+2", " 2 ", 2) -> hidden!
        for env_val in [json!("02"), json!("+2"), json!(" 2 "), json!(2)] {
            assert!(
                !is_span_observation_visible(&json!({
                    "attributes": { "record_environment": env_val }
                })),
                "expected hidden for record_environment={env_val}"
            );
            assert!(
                !is_span_observation_visible(&json!({
                    "resource_attributes": { "sp.record.environment": env_val }
                })),
                "expected hidden for resource sp.record.environment={env_val}"
            );
            assert!(
                !is_span_observation_visible(&json!({
                    "record_environment": env_val
                })),
                "expected hidden for top-level record_environment={env_val}"
            );
        }
        assert!(is_span_observation_visible(&json!({
            "attributes": { "record_environment": "0" }
        })));
        assert!(is_span_observation_visible(&json!({
            "attributes": { "record_environment": "1" }
        })));

        // Row 3: present non-string / null / empty / non-"legacy" sp.obs.mode fails closed!
        for bad_mode in [
            Value::Null,
            json!(""),
            json!("LEGACY"),
            json!(123),
            json!(true),
            json!("direct_obs"),
            json!("obs_disabled"),
        ] {
            assert!(
                !is_span_observation_visible(&json!({
                    "attributes": { "sp.obs.mode": bad_mode }
                })),
                "expected fail-closed hidden for sp.obs.mode={bad_mode}"
            );
            assert!(
                !is_span_observation_visible(&json!({
                    "resource_attributes": [{ "key": "sp.obs.mode", "value": bad_mode }]
                })),
                "expected fail-closed hidden for KV-array resource sp.obs.mode={bad_mode}"
            );
        }
        // KeyValue entry with omitted value field also fails closed
        assert!(!is_span_observation_visible(&json!({
            "attributes": [{ "key": "sp.obs.mode" }]
        })));

        // Absent or exact "legacy" is visible
        assert!(is_span_observation_visible(&json!({ "attributes": {} })));
        assert!(is_span_observation_visible(&json!({
            "attributes": { "sp.obs.mode": "legacy" },
            "resource_attributes": { "sp.obs.mode": "legacy" }
        })));
    }

    #[test]
    fn coalesce_preserves_keyvalue_array_event_attributes_when_merging_helper_headers() {
        let parent = json!({
            "span_id": "kv-parent",
            "name": "POST /upload-kv",
            "attributes": {
                "http.request.method": "POST",
                "sp_target_request_json": "{\"body\":\"LEGACY_LEAK_MUST_STAY_BLOCKED\"}"
            },
            "events": [
                {
                    "name": "http.request",
                    "attributes": [
                        { "key": "payload.omitted_reason", "value": { "stringValue": "binary" } }
                    ]
                }
            ]
        });
        let helper = json!({
            "span_id": "kv-helper",
            "parent_span_id": "kv-parent",
            "name": "softprobe.http.body.capture",
            "attributes": { "sp.span.type": "http_body" },
            "events": [
                {
                    "name": "http.request",
                    "attributes": {
                        "http.request.body": "HELPER_BODY_MUST_STAY_BLOCKED",
                        "http.request.headers": "{\"content-type\":\"application/octet-stream\"}"
                    }
                }
            ]
        });

        let coalesced = coalesce_http_body_spans(vec![parent, helper]);
        assert_eq!(coalesced.len(), 1);
        let resolved = resolve_span_payloads(&coalesced[0]);
        assert_eq!(resolved.request_body.value, None);
        assert_eq!(
            resolved.request_body.state,
            PayloadFieldState::Omitted {
                reason: "binary".to_string()
            },
            "merging helper headers into a KeyValue-array parent Event must preserve payload.omitted_reason"
        );
        assert_eq!(
            resolved
                .request_headers_map
                .get("content-type")
                .map(String::as_str),
            Some("application/octet-stream")
        );
        assert!(!resolved.is_http_lossless());
    }

    #[test]
    fn only_synthesized_recording_events_resolve_as_targets() {
        let wire = r#"{"body":"inside"}"#;
        let mut span = json!({
            "attributes": {"sp_category_type": "HttpClient", "sp_target_response_json": wire},
            "events": [{"name":"http.response", "attributes":{"http.response.body": wire}}]
        });
        let resolve = |span: &Value| resolve_span_payloads(span).response_body;
        assert_eq!(resolve(&span).value.as_deref(), Some(wire));
        let marker = crate::legacy::otlp_trace_b64_compat::TARGET_SOURCE;
        span["events"][0]["attributes"][marker] = json!("sp_target_response_json");
        assert_eq!(resolve(&span).value.as_deref(), Some("inside"));
        assert_eq!(resolve(&span).source, PayloadSourceKind::LegacyMockerTarget);
        span["ingest_provenance"] = json!("OBSERVATION");
        assert_eq!(resolve(&span).value.as_deref(), Some(wire));
        span["ingest_provenance"] = json!("RECORDING");
        span["events"][0]["attributes"]["http.response.body"] = json!("");
        assert_eq!(resolve(&span).value.as_deref(), Some(""));
        span["events"][0]["attributes"]["http.response.body"] = json!(wire);
        span["events"][0]["attributes"][status_keys::PAYLOAD_REDACTED] = json!(true);
        assert_eq!(resolve(&span).state, PayloadFieldState::Redacted);
        assert_eq!(resolve(&span).value.as_deref(), Some(wire));
        span["events"][0]["attributes"][status_keys::PAYLOAD_OMITTED_REASON] = json!("binary");
        assert_eq!(resolve(&span).value, None);
    }

    #[test]
    fn coalesce_preserves_legacy_mocker_target_provenance() {
        let legacy_span = json!({
            "span_id": "legacy-1",
            "name": "POST /legacy",
            "attributes": {
                "sp_category_type": "Servlet",
                "http.request.method": "POST",
                "sp_target_request_json": "{\"body\":\"SGVsbG8=\",\"attributes\":{\"HttpMethod\":\"POST\"},\"type\":\"java.lang.String\"}",
                "sp_target_response_json": "{\"body\":\"{\\\"ok\\\":true}\",\"attributes\":{\"httpStatus\":200},\"type\":\"com.example.Resp\"}"
            }
        });
        let coalesced = coalesce_http_body_spans(vec![legacy_span]);
        assert_eq!(coalesced.len(), 1);
        assert!(
            coalesced[0].get("http_request_body").is_none(),
            "coalescing must not flatten LegacyMockerTarget into PhysicalColumn http_request_body"
        );
        assert!(
            coalesced[0].get("http_response_body").is_none(),
            "coalescing must not flatten LegacyMockerTarget into PhysicalColumn http_response_body"
        );
        let resolved = resolve_span_payloads(&coalesced[0]);
        assert_eq!(
            resolved.request_body.source,
            PayloadSourceKind::LegacyMockerTarget
        );
        assert_eq!(
            resolved.response_body.source,
            PayloadSourceKind::LegacyMockerTarget
        );
    }
}
