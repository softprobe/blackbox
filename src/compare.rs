//! Structural JSON, XML, and HTTP response diff engine with `ReplayPolicy` ignore rules
//! and time tolerances.

use crate::domain::{
    DiffKind, DiffStatus, FieldDiff, PolicyKind, ReplayPolicy, UnrecordedDependencyDetail,
};
use chrono::DateTime;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{json, Map, Value};

pub struct CompareInput<'a> {
    pub operation_name: Option<&'a str>,
    pub expected_status: u16,
    pub actual_status: u16,
    pub expected_body: Option<&'a str>,
    pub actual_body: Option<&'a str>,
    pub unrecorded_dependencies: &'a [String],
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompareOutcome {
    pub status: DiffStatus,
    pub diffs: Vec<FieldDiff>,
}

#[derive(Debug, Clone, Default)]
struct CompiledPolicies {
    ignore_patterns: Vec<String>,
    time_tolerances: Vec<TimeToleranceRule>,
}

#[derive(Debug, Clone)]
struct TimeToleranceRule {
    tolerance_ms: i64,
    patterns: Vec<String>,
}

pub fn compare_exchange(input: &CompareInput<'_>, policies: &[ReplayPolicy]) -> CompareOutcome {
    compare_exchange_with_details(input, &[], policies)
}

pub fn compare_exchange_with_details(
    input: &CompareInput<'_>,
    unrecorded_details: &[UnrecordedDependencyDetail],
    policies: &[ReplayPolicy],
) -> CompareOutcome {
    let compiled = CompiledPolicies::from_policies(policies, input.operation_name);
    let mut diffs = Vec::new();

    if input.expected_status != input.actual_status && !compiled.is_ignored("$.http.status") {
        diffs.push(FieldDiff {
            path: "$.http.status".to_string(),
            kind: DiffKind::StatusMismatch,
            expected: json!(input.expected_status),
            actual: json!(input.actual_status),
        });
    }

    if !unrecorded_details.is_empty() {
        for detail in unrecorded_details {
            let key = detail.key();
            diffs.push(FieldDiff {
                path: format!("$.dependencies.{key}"),
                kind: DiffKind::UnrecordedDependency,
                expected: Value::Null,
                actual: json!({
                    "category": detail.category,
                    "operationName": detail.operation_name,
                    "sequence": detail.sequence,
                    "targetRequest": detail.target_request,
                    "stubTemplate": detail.to_stub_template(),
                }),
            });
        }
    } else {
        for dep in input.unrecorded_dependencies {
            diffs.push(FieldDiff {
                path: format!("$.dependencies.{dep}"),
                kind: DiffKind::UnrecordedDependency,
                expected: Value::Null,
                actual: json!(dep),
            });
        }
    }

    let body_diffs = diff_body_pair(input.expected_body, input.actual_body, &compiled);
    diffs.extend(body_diffs);

    let status = if diffs.is_empty() {
        DiffStatus::Match
    } else {
        DiffStatus::Mismatch
    };
    CompareOutcome { status, diffs }
}

pub fn compare_bodies(
    expected: Option<&str>,
    actual: Option<&str>,
    policies: &[ReplayPolicy],
    operation_name: Option<&str>,
) -> CompareOutcome {
    let compiled = CompiledPolicies::from_policies(policies, operation_name);
    let diffs = diff_body_pair(expected, actual, &compiled);
    let status = if diffs.is_empty() {
        DiffStatus::Match
    } else {
        DiffStatus::Mismatch
    };
    CompareOutcome { status, diffs }
}

fn diff_body_pair(
    expected: Option<&str>,
    actual: Option<&str>,
    policies: &CompiledPolicies,
) -> Vec<FieldDiff> {
    let exp_trim = expected.map(str::trim).filter(|s| !s.is_empty());
    let act_trim = actual.map(str::trim).filter(|s| !s.is_empty());

    match (exp_trim, act_trim) {
        (None, None) => Vec::new(),
        (Some(exp), None) => {
            if policies.is_ignored("$") {
                Vec::new()
            } else {
                vec![FieldDiff {
                    path: "$".to_string(),
                    kind: DiffKind::MissingField,
                    expected: json!(exp),
                    actual: Value::Null,
                }]
            }
        }
        (None, Some(act)) => {
            if policies.is_ignored("$") {
                Vec::new()
            } else {
                vec![FieldDiff {
                    path: "$".to_string(),
                    kind: DiffKind::ExtraField,
                    expected: Value::Null,
                    actual: json!(act),
                }]
            }
        }
        (Some(exp), Some(act)) => {
            if let (Ok(raw_exp_json), Ok(raw_act_json)) = (
                serde_json::from_str::<Value>(exp),
                serde_json::from_str::<Value>(act),
            ) {
                let exp_had_jackson = has_jackson_class_tag(&raw_exp_json);
                let act_had_jackson = has_jackson_class_tag(&raw_act_json);
                let exp_json = if exp_had_jackson {
                    unwrap_jackson_typed_value(raw_exp_json)
                } else {
                    raw_exp_json
                };
                let act_json = if act_had_jackson {
                    unwrap_jackson_typed_value(raw_act_json)
                } else {
                    raw_act_json
                };
                let mut diffs = Vec::new();
                diff_values(
                    "$",
                    &exp_json,
                    &act_json,
                    policies,
                    false,
                    exp_had_jackson != act_had_jackson,
                    &mut diffs,
                );
                return diffs;
            }
            if exp.starts_with('<') && act.starts_with('<') {
                if let (Ok((exp_root, exp_xml)), Ok((act_root, act_xml))) =
                    (parse_xml_tree(exp), parse_xml_tree(act))
                {
                    let mut diffs = Vec::new();
                    if exp_root != act_root {
                        diffs.push(FieldDiff {
                            path: "/".to_string(),
                            kind: DiffKind::ValueMismatch,
                            expected: json!(exp_root),
                            actual: json!(act_root),
                        });
                        return diffs;
                    }
                    let root_path = format!("/{exp_root}");
                    diff_values(
                        &root_path, &exp_xml, &act_xml, policies, true, false, &mut diffs,
                    );
                    return diffs;
                }
            }
            if exp == act
                || same_timestamp_instant(exp, act)
                || policies.is_ignored("$")
                || policies.within_time_tolerance("$", &json!(exp), &json!(act))
            {
                Vec::new()
            } else {
                vec![FieldDiff {
                    path: "$".to_string(),
                    kind: DiffKind::ValueMismatch,
                    expected: json!(exp),
                    actual: json!(act),
                }]
            }
        }
    }
}

pub fn has_jackson_class_tag(val: &Value) -> bool {
    match val {
        Value::Object(map) => map.contains_key("@class") || map.values().any(has_jackson_class_tag),
        Value::Array(items) => items.iter().any(has_jackson_class_tag),
        _ => false,
    }
}

/// Normalize `sp-agent-java` `jackson-with-type` serialized payloads into plain HTTP JSON:
/// unwraps `org.springframework.http.ResponseEntity.body`, strips `@class` metadata, unwraps
/// 2-element Jackson typed arrays, and normalizes Java field-visibility `isXxx` boolean keys
/// (`isRecommended` -> `recommended`) onto JavaBean getter property names.
pub fn unwrap_jackson_typed_value(val: Value) -> Value {
    let root = match val {
        Value::Object(mut map) => {
            let is_response_entity = map.get("@class").and_then(Value::as_str).is_some_and(|c| {
                c == "org.springframework.http.ResponseEntity" || c.ends_with(".ResponseEntity")
            });
            if is_response_entity {
                if let Some(inner_body) = map.remove("body") {
                    inner_body
                } else {
                    Value::Object(map)
                }
            } else {
                Value::Object(map)
            }
        }
        other => other,
    };
    strip_jackson_markers(root)
}

fn strip_jackson_markers(val: Value) -> Value {
    match val {
        Value::Object(mut map) => {
            let had_class = map.remove("@class").is_some();
            let entries: Vec<(String, Value)> = map.into_iter().collect();
            let mut clean = Map::with_capacity(entries.len());
            for (k, v) in entries {
                let norm_v = strip_jackson_markers(v);
                let out_key = if had_class && norm_v.is_boolean() {
                    javabean_bool_property_name(&k).unwrap_or(k)
                } else {
                    k
                };
                clean.entry(out_key).or_insert(norm_v);
            }
            Value::Object(clean)
        }
        Value::Array(mut items) => {
            if items.len() == 2 {
                let is_type_tuple = items[0].as_str().is_some_and(|s| {
                    s.contains('.')
                        && s.chars().next().is_some_and(|c| c.is_ascii_lowercase())
                        && !s.contains(' ')
                });
                if is_type_tuple {
                    return strip_jackson_markers(items.pop().unwrap_or(Value::Null));
                }
            }
            Value::Array(items.into_iter().map(strip_jackson_markers).collect())
        }
        other => other,
    }
}

fn javabean_bool_property_name(field_name: &str) -> Option<String> {
    let rest = field_name.strip_prefix("is")?;
    let mut chars = rest.chars();
    let first = chars.next()?;
    if !first.is_ascii_uppercase() {
        return None;
    }
    let mut out = String::with_capacity(rest.len());
    out.push(first.to_ascii_lowercase());
    out.push_str(chars.as_str());
    Some(out)
}

fn same_timestamp_instant(a: &str, b: &str) -> bool {
    match (parse_timestamp_nanos(a), parse_timestamp_nanos(b)) {
        (Some(na), Some(nb)) => na == nb,
        _ => false,
    }
}

fn parse_timestamp_nanos(raw: &str) -> Option<i128> {
    let s = raw.trim();
    if s.len() < 19 || s.as_bytes().get(4).is_none_or(|&b| b != b'-') {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return dt.timestamp_nanos_opt().map(i128::from);
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, fmt) {
            return naive.and_utc().timestamp_nanos_opt().map(i128::from);
        }
    }
    None
}

fn diff_values(
    path: &str,
    expected: &Value,
    actual: &Value,
    policies: &CompiledPolicies,
    xpath_mode: bool,
    null_omitted_compat: bool,
    out: &mut Vec<FieldDiff>,
) {
    if policies.is_ignored(path) {
        return;
    }
    if policies.within_time_tolerance(path, expected, actual) {
        return;
    }

    match (expected, actual) {
        (Value::Object(exp_map), Value::Object(act_map)) => {
            for (key, exp_val) in exp_map {
                let child_path = join_path(path, key, xpath_mode);
                if policies.is_ignored(&child_path) {
                    continue;
                }
                match act_map.get(key) {
                    Some(act_val) => diff_values(
                        &child_path,
                        exp_val,
                        act_val,
                        policies,
                        xpath_mode,
                        null_omitted_compat,
                        out,
                    ),
                    None if null_omitted_compat && exp_val.is_null() => {}
                    None => out.push(FieldDiff {
                        path: child_path,
                        kind: DiffKind::MissingField,
                        expected: exp_val.clone(),
                        actual: Value::Null,
                    }),
                }
            }
            for (key, act_val) in act_map {
                if !exp_map.contains_key(key) {
                    if null_omitted_compat && act_val.is_null() {
                        continue;
                    }
                    let child_path = join_path(path, key, xpath_mode);
                    if !policies.is_ignored(&child_path) {
                        out.push(FieldDiff {
                            path: child_path,
                            kind: DiffKind::ExtraField,
                            expected: Value::Null,
                            actual: act_val.clone(),
                        });
                    }
                }
            }
        }
        (Value::Array(exp_arr), Value::Array(act_arr)) => {
            let common = exp_arr.len().min(act_arr.len());
            for idx in 0..common {
                let item_path = format!("{path}[{idx}]");
                diff_values(
                    &item_path,
                    &exp_arr[idx],
                    &act_arr[idx],
                    policies,
                    xpath_mode,
                    null_omitted_compat,
                    out,
                );
            }
            for (idx, item) in exp_arr.iter().enumerate().skip(common) {
                let item_path = format!("{path}[{idx}]");
                if !policies.is_ignored(&item_path) {
                    out.push(FieldDiff {
                        path: item_path,
                        kind: DiffKind::MissingField,
                        expected: item.clone(),
                        actual: Value::Null,
                    });
                }
            }
            for (idx, item) in act_arr.iter().enumerate().skip(common) {
                let item_path = format!("{path}[{idx}]");
                if !policies.is_ignored(&item_path) {
                    out.push(FieldDiff {
                        path: item_path,
                        kind: DiffKind::ExtraField,
                        expected: Value::Null,
                        actual: item.clone(),
                    });
                }
            }
        }
        _ => {
            if expected == actual {
                return;
            }
            if let (Some(sa), Some(sb)) = (expected.as_str(), actual.as_str()) {
                if same_timestamp_instant(sa, sb) {
                    return;
                }
            }
            if let (Some(a), Some(b)) = (expected.as_f64(), actual.as_f64()) {
                if (a - b).abs() < f64::EPSILON {
                    return;
                }
            }
            let same_variant = std::mem::discriminant(expected) == std::mem::discriminant(actual);
            out.push(FieldDiff {
                path: path.to_string(),
                kind: if same_variant {
                    DiffKind::ValueMismatch
                } else {
                    DiffKind::TypeMismatch
                },
                expected: expected.clone(),
                actual: actual.clone(),
            });
        }
    }
}

fn join_path(parent: &str, key: &str, xpath_mode: bool) -> String {
    if xpath_mode {
        if key == "#text" {
            parent.to_string()
        } else {
            format!("{parent}/{key}")
        }
    } else {
        format!("{parent}.{key}")
    }
}

#[derive(Debug, Clone)]
struct XmlFrame {
    name: String,
    attrs: Map<String, Value>,
    children: Vec<(String, Value)>,
    text: String,
}

fn parse_xml_tree(xml: &str) -> Result<(String, Value), String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<XmlFrame> = Vec::new();
    let mut root: Option<(String, Value)> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut attrs = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@{}", String::from_utf8_lossy(attr.key.as_ref()));
                    let v = attr
                        .unescape_value()
                        .map(|cow| cow.into_owned())
                        .unwrap_or_default();
                    attrs.insert(k, Value::String(v));
                }
                stack.push(XmlFrame {
                    name,
                    attrs,
                    children: Vec::new(),
                    text: String::new(),
                });
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut attrs = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@{}", String::from_utf8_lossy(attr.key.as_ref()));
                    let v = attr
                        .unescape_value()
                        .map(|cow| cow.into_owned())
                        .unwrap_or_default();
                    attrs.insert(k, Value::String(v));
                }
                let node_val = finalize_xml_frame(XmlFrame {
                    name: name.clone(),
                    attrs,
                    children: Vec::new(),
                    text: String::new(),
                });
                if let Some(parent) = stack.last_mut() {
                    parent.children.push((name, node_val));
                } else {
                    root = Some((name, node_val));
                }
            }
            Ok(Event::Text(t)) => {
                if let Some(top) = stack.last_mut() {
                    let txt = t.unescape().map_err(|err| err.to_string())?;
                    if !txt.is_empty() {
                        if !top.text.is_empty() {
                            top.text.push(' ');
                        }
                        top.text.push_str(&txt);
                    }
                }
            }
            Ok(Event::End(_)) => {
                let Some(frame) = stack.pop() else {
                    return Err("unbalanced XML closing tag".to_string());
                };
                let name = frame.name.clone();
                let node_val = finalize_xml_frame(frame);
                if let Some(parent) = stack.last_mut() {
                    parent.children.push((name, node_val));
                } else {
                    root = Some((name, node_val));
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(err.to_string()),
        }
    }

    if !stack.is_empty() {
        return Err("unclosed XML element".to_string());
    }
    root.ok_or_else(|| "empty XML document".to_string())
}

fn finalize_xml_frame(frame: XmlFrame) -> Value {
    if frame.attrs.is_empty() && frame.children.is_empty() {
        return Value::String(frame.text);
    }
    let mut obj = frame.attrs;
    for (child_name, child_val) in frame.children {
        match obj.remove(&child_name) {
            None => {
                obj.insert(child_name, child_val);
            }
            Some(Value::Array(mut existing)) => {
                existing.push(child_val);
                obj.insert(child_name, Value::Array(existing));
            }
            Some(first) => {
                obj.insert(child_name, Value::Array(vec![first, child_val]));
            }
        }
    }
    if !frame.text.is_empty() {
        obj.insert("#text".to_string(), Value::String(frame.text));
    }
    Value::Object(obj)
}

impl CompiledPolicies {
    fn from_policies(policies: &[ReplayPolicy], operation_name: Option<&str>) -> Self {
        let mut compiled = Self::default();
        for policy in policies {
            if let Some(pol_op) = policy.operation_name.as_deref() {
                if Some(pol_op) != operation_name {
                    continue;
                }
            }
            match policy.kind {
                PolicyKind::IgnoreRule => {
                    for pat in extract_string_list(&policy.payload, "paths") {
                        compiled.ignore_patterns.push(pat);
                    }
                    if let Some(single) = policy.payload.get("path").and_then(Value::as_str) {
                        compiled.ignore_patterns.push(single.to_string());
                    }
                }
                PolicyKind::TimeTolerance => {
                    let tolerance_ms = policy
                        .payload
                        .get("toleranceMs")
                        .or_else(|| policy.payload.get("tolerance_ms"))
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    if tolerance_ms > 0 {
                        let patterns = extract_string_list(&policy.payload, "paths");
                        compiled.time_tolerances.push(TimeToleranceRule {
                            tolerance_ms,
                            patterns,
                        });
                    }
                }
                PolicyKind::MockRule | PolicyKind::RecordingFallback => {}
            }
        }
        compiled
    }

    fn is_ignored(&self, path: &str) -> bool {
        let normalized_path = strip_array_indices(path);
        let leaf = path
            .rsplit(['.', '/'])
            .next()
            .map(strip_array_indices)
            .unwrap_or_default();

        self.ignore_patterns.iter().any(|raw| {
            let pat = raw.trim();
            if pat.is_empty() {
                return false;
            }
            let norm_pat = pat.replace("[*]", "");
            if norm_pat == path || norm_pat == normalized_path {
                return true;
            }
            if let Some(suffix) = norm_pat.strip_prefix("**.") {
                return leaf == suffix || normalized_path.ends_with(&format!(".{suffix}"));
            }
            if let Some(suffix) = norm_pat.strip_prefix("//") {
                return leaf == suffix || normalized_path.ends_with(&format!("/{suffix}"));
            }
            if !norm_pat.starts_with('$') && !norm_pat.starts_with('/') {
                return leaf == norm_pat;
            }
            if let Some(prefix) = norm_pat.strip_suffix(".*") {
                return normalized_path.starts_with(&format!("{prefix}."));
            }
            if let Some(prefix) = norm_pat.strip_suffix("/*") {
                return normalized_path.starts_with(&format!("{prefix}/"));
            }
            false
        })
    }

    fn within_time_tolerance(&self, path: &str, expected: &Value, actual: &Value) -> bool {
        if self.time_tolerances.is_empty() {
            return false;
        }
        let normalized_path = strip_array_indices(path);
        let leaf = path
            .rsplit(['.', '/'])
            .next()
            .map(strip_array_indices)
            .unwrap_or_default();

        for rule in &self.time_tolerances {
            let path_matches = rule.patterns.is_empty()
                || rule.patterns.iter().any(|p| {
                    let norm = p.trim().replace("[*]", "");
                    norm == path
                        || norm == normalized_path
                        || norm == leaf
                        || norm.strip_prefix("**.").is_some_and(|s| {
                            s == leaf || normalized_path.ends_with(&format!(".{s}"))
                        })
                });
            if !path_matches {
                continue;
            }
            let allow_numeric_epoch = !rule.patterns.is_empty();
            if let (Some(exp_ms), Some(act_ms)) = (
                parse_epoch_millis(expected, allow_numeric_epoch),
                parse_epoch_millis(actual, allow_numeric_epoch),
            ) {
                if (exp_ms - act_ms).abs() <= rule.tolerance_ms {
                    return true;
                }
            }
        }
        false
    }
}

fn extract_string_list(payload: &Value, key: &str) -> Vec<String> {
    payload
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn strip_array_indices(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_bracket = false;
    for ch in input.chars() {
        if ch == '[' {
            in_bracket = true;
            continue;
        }
        if ch == ']' && in_bracket {
            in_bracket = false;
            continue;
        }
        if !in_bracket {
            out.push(ch);
        }
    }
    out
}

fn parse_epoch_millis(val: &Value, allow_numeric: bool) -> Option<i64> {
    match val {
        Value::String(s) => parse_timestamp_nanos(s).map(|ns| (ns / 1_000_000) as i64),
        Value::Number(n) if allow_numeric => {
            let raw = n.as_i64()?;
            if (1_000_000_000..100_000_000_000).contains(&raw) {
                Some(raw * 1000)
            } else {
                Some(raw)
            }
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct AdvancedCompareRules {
    pub exclude_paths: Vec<String>,
    pub ignore_field_names: Vec<String>,
    pub array_keys: Vec<(String, Vec<String>)>,
    pub unordered_array_paths: Vec<String>,
    pub time_tolerances: Vec<(String, i64)>,
    pub drop_expressions: Vec<String>,
    pub default_time_tolerance_ms: i64,
    pub ignore_null_equals_empty: bool,
}

impl AdvancedCompareRules {
    pub fn from_policy_specs(specs: &[Value], operation_name: Option<&str>) -> Self {
        let mut out = Self {
            default_time_tolerance_ms: 60_000,
            ..Default::default()
        };
        for spec in specs {
            out.merge_spec(spec);
            if let (Some(op), Some(op_specs)) = (
                operation_name.map(str::trim).filter(|s| !s.is_empty()),
                spec.get("operationSpecs").and_then(Value::as_array),
            ) {
                for os in op_specs {
                    let matches_op = os
                        .get("operationName")
                        .and_then(Value::as_str)
                        .map(|o| o == op || o == "*")
                        .unwrap_or(false);
                    if matches_op {
                        out.merge_spec(os);
                    }
                }
            }
        }
        out
    }

    fn merge_spec(&mut self, spec: &Value) {
        if let Some(ex) = spec.get("excludePaths").and_then(Value::as_array) {
            for p in ex.iter().filter_map(Value::as_str) {
                self.exclude_paths.push(normalize_compare_path(p));
            }
        }
        if let Some(fn_arr) = spec.get("ignoreFieldNames").and_then(Value::as_array) {
            for f in fn_arr.iter().filter_map(Value::as_str) {
                self.ignore_field_names.push(f.trim().to_string());
            }
        }
        if let Some(ak_arr) = spec.get("arrayKeys").and_then(Value::as_array) {
            for ak in ak_arr {
                let p = ak
                    .get("path")
                    .or_else(|| ak.get("arrayPath"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let keys: Vec<String> = ak
                    .get("keys")
                    .or_else(|| ak.get("keyFields"))
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                if !p.trim().is_empty() && !keys.is_empty() {
                    self.array_keys.push((normalize_compare_path(p), keys));
                }
            }
        }
        if let Some(uo) = spec.get("unorderedArrayPaths").and_then(Value::as_array) {
            for p in uo.iter().filter_map(Value::as_str) {
                self.unordered_array_paths.push(normalize_compare_path(p));
            }
        }
        if let Some(tt_arr) = spec.get("timeTolerances").and_then(Value::as_array) {
            for tt in tt_arr {
                let ms = tt.get("toleranceMs").and_then(Value::as_i64).unwrap_or(0);
                if let Some(p) = tt.get("path").and_then(Value::as_str) {
                    self.time_tolerances.push((normalize_compare_path(p), ms));
                }
            }
        }
        if let Some(vals) = spec.get("validations").and_then(Value::as_array) {
            for v in vals {
                let enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let action = v.get("action").and_then(Value::as_str).unwrap_or("DROP");
                if enabled && action.eq_ignore_ascii_case("DROP") {
                    if let Some(expr) = v.get("expression").and_then(Value::as_str) {
                        if !expr.trim().is_empty() {
                            self.drop_expressions.push(expr.trim().to_string());
                        }
                    }
                }
            }
        }
        if let Some(switches) = spec.get("switches").and_then(Value::as_object) {
            if let Some(flag) = switches
                .get("ignoreNullEqualsEmpty")
                .and_then(Value::as_bool)
            {
                self.ignore_null_equals_empty = flag;
            }
        }
    }

    fn is_excluded(&self, path: &str) -> bool {
        let norm = normalize_compare_path(path);
        let field_name = norm.rsplit('.').next().unwrap_or(&norm);
        if self.ignore_field_names.iter().any(|f| f == field_name) {
            return true;
        }
        self.exclude_paths
            .iter()
            .any(|p| p == &norm || wildcard_path_match(p, &norm))
    }

    fn keys_for_array(&self, path: &str) -> Option<&[String]> {
        let norm = normalize_compare_path(path);
        self.array_keys
            .iter()
            .find(|(ap, _)| ap == &norm)
            .map(|(_, keys)| keys.as_slice())
    }

    fn is_unordered_array(&self, path: &str) -> bool {
        let norm = normalize_compare_path(path);
        self.unordered_array_paths.iter().any(|p| p == &norm)
    }

    fn within_tolerance(&self, path: &str, expected: &Value, actual: &Value) -> bool {
        let norm = normalize_compare_path(path);
        for (pat, ms) in &self.time_tolerances {
            if pat == &norm || wildcard_path_match(pat, &norm) {
                if let (Some(te), Some(ta)) = (
                    parse_epoch_millis(expected, true),
                    parse_epoch_millis(actual, true),
                ) {
                    if (te - ta).abs() <= *ms {
                        return true;
                    }
                }
            }
        }
        false
    }

    fn dropped_by_cel(&self, path: &str, expected: &Value, actual: &Value) -> bool {
        for expr in &self.drop_expressions {
            if crate::cel_eval::evaluate_diff_filter_with_tolerance(
                expr,
                expected,
                actual,
                path,
                self.default_time_tolerance_ms,
            ) == Ok(true)
            {
                return true;
            }
        }
        false
    }
}

fn normalize_compare_path(raw: &str) -> String {
    let stripped = strip_array_indices(raw.trim());
    stripped
        .strip_prefix("$.")
        .or_else(|| stripped.strip_prefix('$'))
        .or_else(|| stripped.strip_prefix('/'))
        .unwrap_or(&stripped)
        .replace('/', ".")
        .trim_matches('.')
        .to_string()
}

fn wildcard_path_match(pattern: &str, norm_path: &str) -> bool {
    if pattern == "*" || pattern == "**" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix(".*") {
        return norm_path.starts_with(prefix);
    }
    pattern == norm_path
}

pub fn filter_schedule_diffs_with_defaults(
    diffs: Vec<FieldDiff>,
    rules: &AdvancedCompareRules,
    record_time_ms: Option<i64>,
    replay_time_ms: Option<i64>,
) -> Vec<FieldDiff> {
    diffs
        .into_iter()
        .filter(|d| {
            if rules.is_excluded(&d.path)
                || rules.within_tolerance(&d.path, &d.expected, &d.actual)
                || rules.dropped_by_cel(&d.path, &d.expected, &d.actual)
            {
                return false;
            }
            if d.kind == DiffKind::ValueMismatch {
                if let (Some(sa), Some(sb)) = (d.expected.as_str(), d.actual.as_str()) {
                    let ta = sa.trim();
                    let tb = sb.trim();
                    if ta.len() == 36
                        && tb.len() == 36
                        && uuid::Uuid::parse_str(ta).is_ok()
                        && uuid::Uuid::parse_str(tb).is_ok()
                    {
                        return false;
                    }
                    if ta.parse::<std::net::Ipv4Addr>().is_ok()
                        && tb.parse::<std::net::Ipv4Addr>().is_ok()
                    {
                        return false;
                    }
                    let non_digits = !ta.chars().all(|c| c.is_ascii_digit())
                        && !tb.chars().all(|c| c.is_ascii_digit());
                    if non_digits {
                        if let (Some(na), Some(nb)) =
                            (parse_timestamp_nanos(ta), parse_timestamp_nanos(tb))
                        {
                            let ma = (na / 1_000_000) as i64;
                            let mb = (nb / 1_000_000) as i64;
                            if (ma - mb).abs() <= rules.default_time_tolerance_ms {
                                return false;
                            }
                            if let (Some(rec_ms), Some(rep_ms)) = (record_time_ms, replay_time_ms) {
                                let left_delta = ma - rec_ms;
                                let right_delta = mb - rep_ms;
                                if (left_delta - right_delta).abs()
                                    <= rules.default_time_tolerance_ms
                                    && left_delta.abs() <= 14 * 3_600_000
                                {
                                    return false;
                                }
                            }
                        }
                    }
                }
            }
            true
        })
        .collect()
}

pub fn compare_messages_with_rules(
    base_msg: &str,
    test_msg: &str,
    rules: &AdvancedCompareRules,
) -> Vec<FieldDiff> {
    let bt = base_msg.trim();
    let tt = test_msg.trim();
    if bt.is_empty() && tt.is_empty() {
        return Vec::new();
    }
    if let (Ok(bv), Ok(tv)) = (
        serde_json::from_str::<Value>(bt),
        serde_json::from_str::<Value>(tt),
    ) {
        let mut out = Vec::new();
        diff_json_with_advanced_rules("$", &bv, &tv, rules, &mut out);
        return out;
    }
    let outcome = compare_bodies(Some(bt), Some(tt), &[], None);
    outcome
        .diffs
        .into_iter()
        .filter(|d| {
            !rules.is_excluded(&d.path) && !rules.dropped_by_cel(&d.path, &d.expected, &d.actual)
        })
        .collect()
}

fn is_null_or_empty_val(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(m) => m.is_empty(),
        _ => false,
    }
}

fn diff_json_with_advanced_rules(
    path: &str,
    expected: &Value,
    actual: &Value,
    rules: &AdvancedCompareRules,
    out: &mut Vec<FieldDiff>,
) {
    if rules.is_excluded(path) {
        return;
    }
    if rules.ignore_null_equals_empty
        && is_null_or_empty_val(expected)
        && is_null_or_empty_val(actual)
    {
        return;
    }

    match (expected, actual) {
        (Value::Object(em), Value::Object(am)) => {
            for (k, ev) in em {
                let child = format!("{path}.{k}");
                if rules.is_excluded(&child) {
                    continue;
                }
                match am.get(k) {
                    Some(av) => diff_json_with_advanced_rules(&child, ev, av, rules, out),
                    None => {
                        if rules.ignore_null_equals_empty && is_null_or_empty_val(ev) {
                            continue;
                        }
                        if !rules.dropped_by_cel(&child, ev, &Value::Null) {
                            out.push(FieldDiff {
                                path: child,
                                kind: DiffKind::MissingField,
                                expected: ev.clone(),
                                actual: Value::Null,
                            });
                        }
                    }
                }
            }
            for (k, av) in am {
                if !em.contains_key(k) {
                    let child = format!("{path}.{k}");
                    if rules.is_excluded(&child) {
                        continue;
                    }
                    if rules.ignore_null_equals_empty && is_null_or_empty_val(av) {
                        continue;
                    }
                    if !rules.dropped_by_cel(&child, &Value::Null, av) {
                        out.push(FieldDiff {
                            path: child,
                            kind: DiffKind::ExtraField,
                            expected: Value::Null,
                            actual: av.clone(),
                        });
                    }
                }
            }
        }
        (Value::Array(ea), Value::Array(aa)) => {
            if let Some(keys) = rules.keys_for_array(path) {
                diff_keyed_object_array(path, ea, aa, keys, rules, out);
                return;
            }
            if rules.is_unordered_array(path) {
                let mut es: Vec<Value> = ea.clone();
                let mut as_sorted: Vec<Value> = aa.clone();
                es.sort_by_key(|v| v.to_string());
                as_sorted.sort_by_key(|v| v.to_string());
                let max_len = es.len().max(as_sorted.len());
                for i in 0..max_len {
                    let elem_path = format!("{path}[{i}]");
                    match (es.get(i), as_sorted.get(i)) {
                        (Some(ev), Some(av)) => {
                            diff_json_with_advanced_rules(&elem_path, ev, av, rules, out)
                        }
                        (Some(ev), None) => out.push(FieldDiff {
                            path: elem_path,
                            kind: DiffKind::MissingField,
                            expected: ev.clone(),
                            actual: Value::Null,
                        }),
                        (None, Some(av)) => out.push(FieldDiff {
                            path: elem_path,
                            kind: DiffKind::ExtraField,
                            expected: Value::Null,
                            actual: av.clone(),
                        }),
                        (None, None) => {}
                    }
                }
                return;
            }
            let max_len = ea.len().max(aa.len());
            for i in 0..max_len {
                let elem_path = format!("{path}[{i}]");
                match (ea.get(i), aa.get(i)) {
                    (Some(ev), Some(av)) => {
                        diff_json_with_advanced_rules(&elem_path, ev, av, rules, out)
                    }
                    (Some(ev), None) => out.push(FieldDiff {
                        path: elem_path,
                        kind: DiffKind::MissingField,
                        expected: ev.clone(),
                        actual: Value::Null,
                    }),
                    (None, Some(av)) => out.push(FieldDiff {
                        path: elem_path,
                        kind: DiffKind::ExtraField,
                        expected: Value::Null,
                        actual: av.clone(),
                    }),
                    (None, None) => {}
                }
            }
        }
        _ => {
            if expected == actual {
                return;
            }
            if rules.within_tolerance(path, expected, actual) {
                return;
            }
            if rules.dropped_by_cel(path, expected, actual) {
                return;
            }
            let same_kind = matches!(
                (expected, actual),
                (Value::Null, Value::Null)
                    | (Value::Bool(_), Value::Bool(_))
                    | (Value::Number(_), Value::Number(_))
                    | (Value::String(_), Value::String(_))
            );
            out.push(FieldDiff {
                path: path.to_string(),
                kind: if same_kind {
                    DiffKind::ValueMismatch
                } else {
                    DiffKind::TypeMismatch
                },
                expected: expected.clone(),
                actual: actual.clone(),
            });
        }
    }
}

fn composite_object_key(item: &Value, keys: &[String]) -> Option<String> {
    let obj = item.as_object()?;
    let mut parts = Vec::with_capacity(keys.len());
    for k in keys {
        let v = obj.get(k)?;
        parts.push(match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        });
    }
    Some(parts.join("|"))
}

fn diff_keyed_object_array(
    path: &str,
    expected: &[Value],
    actual: &[Value],
    keys: &[String],
    rules: &AdvancedCompareRules,
    out: &mut Vec<FieldDiff>,
) {
    let mut actual_by_key: std::collections::BTreeMap<String, &Value> =
        std::collections::BTreeMap::new();
    for item in actual {
        if let Some(k) = composite_object_key(item, keys) {
            actual_by_key.insert(k, item);
        }
    }

    let mut matched_keys = std::collections::BTreeSet::new();
    for (idx, ev) in expected.iter().enumerate() {
        if let Some(k) = composite_object_key(ev, keys) {
            let elem_path = format!("{path}[{k}]");
            if let Some(av) = actual_by_key.get(&k) {
                matched_keys.insert(k);
                diff_json_with_advanced_rules(&elem_path, ev, av, rules, out);
            } else if !rules.dropped_by_cel(&elem_path, ev, &Value::Null) {
                out.push(FieldDiff {
                    path: elem_path,
                    kind: DiffKind::MissingField,
                    expected: ev.clone(),
                    actual: Value::Null,
                });
            }
        } else {
            let elem_path = format!("{path}[{idx}]");
            if let Some(av) = actual.get(idx) {
                diff_json_with_advanced_rules(&elem_path, ev, av, rules, out);
            }
        }
    }

    for av in actual {
        if let Some(k) = composite_object_key(av, keys) {
            if !matched_keys.contains(&k) {
                let elem_path = format!("{path}[{k}]");
                if !rules.dropped_by_cel(&elem_path, &Value::Null, av) {
                    out.push(FieldDiff {
                        path: elem_path,
                        kind: DiffKind::ExtraField,
                        expected: Value::Null,
                        actual: av.clone(),
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{ServiceName, WorkspaceId};
    use chrono::Utc;
    use std::str::FromStr;

    fn sample_policy(
        kind: PolicyKind,
        operation_name: Option<&str>,
        payload: Value,
    ) -> ReplayPolicy {
        ReplayPolicy {
            workspace_id: WorkspaceId::from_str("11111111-1111-4111-8111-111111111111").unwrap(),
            id: "pol-1".to_string(),
            service_name: ServiceName::parse("travel-ota").unwrap(),
            kind,
            operation_name: operation_name.map(str::to_string),
            payload,
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn json_structural_diff_honors_ignore_rules_and_time_tolerances() {
        let expected = r#"{
            "orderId": "ORD-900",
            "issuedAt": "2026-11-29T06:00:00Z",
            "traceNonce": "aaa-111",
            "items": [
                {"flight": "MU5101", "price": 1280, "quoteTs": 1764396000000},
                {"flight": "MU5102", "price": 980, "quoteTs": 1764396000000}
            ]
        }"#;
        let actual = r#"{
            "orderId": "ORD-900",
            "issuedAt": "2026-11-29T06:00:03Z",
            "traceNonce": "bbb-222",
            "items": [
                {"flight": "MU5101", "price": 1280, "quoteTs": 1764396004000},
                {"flight": "MU5102", "price": 1050, "quoteTs": 1764396002000}
            ]
        }"#;

        let policies = vec![
            sample_policy(
                PolicyKind::IgnoreRule,
                None,
                json!({"paths": ["$.traceNonce"]}),
            ),
            sample_policy(
                PolicyKind::TimeTolerance,
                Some("POST /api/orders"),
                json!({"toleranceMs": 5000, "paths": ["$.issuedAt", "$.items[*].quoteTs"]}),
            ),
        ];

        let outcome = compare_bodies(
            Some(expected),
            Some(actual),
            &policies,
            Some("POST /api/orders"),
        );
        assert_eq!(outcome.status, DiffStatus::Mismatch);
        assert_eq!(outcome.diffs.len(), 1);
        assert_eq!(outcome.diffs[0].path, "$.items[1].price");
        assert_eq!(outcome.diffs[0].kind, DiffKind::ValueMismatch);
        assert_eq!(outcome.diffs[0].expected, json!(980));
        assert_eq!(outcome.diffs[0].actual, json!(1050));
    }

    #[test]
    fn xml_structural_diff_compares_elements_attributes_and_ignore_paths() {
        let expected = r#"<AirShoppingRS Version="21.3"><MessageID>msg-1</MessageID><Offers><Offer Code="A1"><Total>520</Total></Offer></Offers></AirShoppingRS>"#;
        let actual = r#"<AirShoppingRS Version="21.3"><MessageID>msg-2</MessageID><Offers><Offer Code="A1"><Total>520</Total></Offer></Offers></AirShoppingRS>"#;

        let policies = vec![sample_policy(
            PolicyKind::IgnoreRule,
            None,
            json!({"paths": ["/AirShoppingRS/MessageID"]}),
        )];

        let clean = compare_bodies(Some(expected), Some(actual), &policies, None);
        assert_eq!(clean.status, DiffStatus::Match);
        assert!(clean.diffs.is_empty());

        let broken = r#"<AirShoppingRS Version="21.3"><MessageID>msg-2</MessageID><Offers><Offer Code="A2"><Total>520</Total></Offer></Offers></AirShoppingRS>"#;
        let mismatch = compare_bodies(Some(expected), Some(broken), &policies, None);
        assert_eq!(mismatch.status, DiffStatus::Mismatch);
        assert_eq!(mismatch.diffs.len(), 1);
        assert_eq!(mismatch.diffs[0].path, "/AirShoppingRS/Offers/Offer/@Code");
    }
}
