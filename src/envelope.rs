//! Wire response envelopes (`ResponseStatusType`, `CommonResponse`) and JSONPath extraction
//! shared across Arex compatibility endpoints.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};

pub const RESPONSE_CODE_SUCCESS: i32 = 0;
pub const RESPONSE_CODE_PARAM_INVALID: i32 = 1;
pub const RESPONSE_CODE_EXCEPTION: i32 = 2;
pub const RESPONSE_CODE_NOT_FOUND: i32 = 3;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseStatusType {
    pub response_code: i32,
    pub response_desc: String,
    pub timestamp: i64,
}

impl ResponseStatusType {
    pub fn ok() -> Self {
        Self {
            response_code: RESPONSE_CODE_SUCCESS,
            response_desc: "success".to_string(),
            timestamp: Utc::now().timestamp_millis(),
        }
    }

    pub fn err(code: i32, desc: impl Into<String>) -> Self {
        Self {
            response_code: code,
            response_desc: desc.into(),
            timestamp: Utc::now().timestamp_millis(),
        }
    }
}

pub fn envelope_ok<T: Serialize>(body: T) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "responseStatusType": ResponseStatusType::ok(),
            "body": body,
        })),
    )
        .into_response()
}

pub fn envelope_err(code: i32, desc: impl Into<String>) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "responseStatusType": ResponseStatusType::err(code, desc),
            "body": Value::Null,
        })),
    )
        .into_response()
}

pub fn envelope_flat_ok(mut fields: serde_json::Map<String, Value>) -> Response {
    if !fields.contains_key("body") {
        let mirror = Value::Object(fields.clone());
        fields.insert("body".to_string(), mirror);
    }
    fields.insert(
        "responseStatusType".to_string(),
        serde_json::to_value(ResponseStatusType::ok()).expect("serialize status"),
    );
    (StatusCode::OK, Json(Value::Object(fields))).into_response()
}

pub fn common_ok<T: Serialize>(data: T) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "result": 1,
            "desc": "success",
            "data": data,
        })),
    )
        .into_response()
}

pub fn common_err(desc: impl Into<String>) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "result": 2,
            "desc": desc.into(),
            "data": Value::Null,
        })),
    )
        .into_response()
}

/// Evaluate simple JSONPath expressions (`$.order.id`, `$.items[0].sku`, `order.id`) against a JSON value.
pub fn extract_json_path<'a>(root: &'a Value, expr: &str) -> Option<&'a Value> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "$" {
        return Some(root);
    }
    let rel = trimmed
        .strip_prefix("$.")
        .or_else(|| trimmed.strip_prefix('$'))
        .unwrap_or(trimmed);
    let mut cursor = root;
    for segment in rel.split('.').filter(|s| !s.is_empty()) {
        if let Some((field, rest)) = segment.split_once('[') {
            if !field.is_empty() {
                cursor = cursor.get(field)?;
            }
            let idx_str = rest.strip_suffix(']')?;
            let idx: usize = idx_str.parse().ok()?;
            cursor = cursor.get(idx)?;
        } else {
            cursor = cursor.get(segment)?;
        }
    }
    Some(cursor)
}

pub fn scalar_or_json_string(val: &Value) -> Value {
    match val {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => val.clone(),
        other => Value::String(other.to_string()),
    }
}
