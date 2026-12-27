use crate::auth::BoundWorkspace;
use crate::domain::{
    validate_record_id, validate_target_endpoint, CompareResult, DiffKind, DiffStatus,
    EntryCapture, MockStub, PolicyKind, ReplayItemStatus, ReplayPlan, ReplayPlanConfig,
    ReplayPlanItem, ReplayPolicy, ServiceName, TestCase, TestCaseFilter, TestCasePayload,
    TestCaseSource, UnrecordedDependencyDetail,
};
use crate::mocker::{
    prepare_trace_spans_for_promotion, promote_trace_spans_to_test_case, PromoteTraceInput,
};
use crate::replay::{execute_replay_plan_for_context, ReplayExecutionReport};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::Json;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use softprobe_runtime::api::traces::{get_trace, DetailQuery};
use std::collections::BTreeMap;
use std::str::FromStr;
use uuid::Uuid;

pub fn is_arex_tool(name: &str) -> bool {
    matches!(
        name,
        "create_test_case"
            | "update_test_case"
            | "search_test_cases"
            | "export_test_case"
            | "run_replay"
            | "get_replay_verdict"
            | "get_compare_diff"
            | "set_replay_policy"
    )
}

pub async fn execute_arex_tool(
    state: &ArexState,
    bound: &BoundWorkspace,
    tool_name: &str,
    args: Value,
) -> Result<(bool, Value), String> {
    match tool_name {
        "create_test_case" => Ok(tool_create_test_case(state, bound, args).await),
        "update_test_case" => Ok(tool_update_test_case(state, bound, args).await),
        "search_test_cases" => Ok(tool_search_test_cases(state, bound, args).await),
        "export_test_case" => Ok(tool_export_test_case(state, bound, args).await),
        "run_replay" => Ok(tool_run_replay(state, bound, args).await),
        "get_replay_verdict" => Ok(tool_get_replay_verdict(state, bound, args).await),
        "get_compare_diff" => Ok(tool_get_compare_diff(state, bound, args).await),
        "set_replay_policy" => Ok(tool_set_replay_policy(state, bound, args).await),
        other => Err(format!("Unknown tool: {other}")),
    }
}

pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "create_test_case",
            "description": "Create a curated Arex test case by promoting a Blackbox trace_id or synthesizing a semantic HTTP payload with mock stubs, scoped by service_name.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Optional stable test case ID (generated when omitted)." },
                    "trace_id": { "type": "string", "description": "Blackbox trace ID to promote into a pinned test case. Omit when creating a synthetic test case." },
                    "service_name": { "type": "string", "description": "OpenTelemetry service.name (required for synthetic cases; optional override when promoting from trace_id)." },
                    "operation_name": { "type": "string", "description": "Optional HTTP operation label such as 'POST /api/orders'." },
                    "title": { "type": "string", "description": "Short human-readable test case title." },
                    "description": { "type": "string", "description": "Optional behavior description or verification goal." },
                    "labels": { "type": "array", "items": { "type": "string" }, "description": "Semantic labels such as ['checkout', 'smoke']." },
                    "suite_name": { "type": "string", "description": "Optional suite grouping name." },
                    "environment": { "type": "integer", "description": "Optional environment code." },
                    "version": { "type": "string", "description": "Optional service version tag." },
                    "from": { "type": "string", "description": "Optional ISO-8601 UTC start timestamp when resolving trace_id." },
                    "to": { "type": "string", "description": "Optional ISO-8601 UTC end timestamp when resolving trace_id." },
                    "payload": {
                        "type": "object",
                        "description": "Entry HTTP exchange and dependency mock stubs (required when trace_id is omitted).",
                        "properties": {
                            "entry": {
                                "type": "object",
                                "properties": {
                                    "method": { "type": "string" },
                                    "path": { "type": "string" },
                                    "headers": { "type": "object", "additionalProperties": { "type": "string" } },
                                    "requestBody": { "type": "string" },
                                    "recordedStatus": { "type": "integer" },
                                    "recordedHeaders": { "type": "object", "additionalProperties": { "type": "string" } },
                                    "recordedBody": { "type": "string" },
                                    "segmentId": { "type": "string" }
                                },
                                "required": ["method", "path"]
                            },
                            "mocks": {
                                "type": "array",
                                "items": { "type": "object" }
                            }
                        },
                        "required": ["entry"]
                    }
                }
            },
            "annotations": {
                "title": "Create test case",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "update_test_case",
            "description": "Update an existing Arex test case metadata, entry payload, or dependency mock stubs (supports full replacement or appending missing-mock stubs).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "case_id": { "type": "string", "description": "Existing test case ID in the workspace." },
                    "service_name": { "type": "string", "description": "Optional updated OpenTelemetry service.name." },
                    "operation_name": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "suite_name": { "type": "string" },
                    "environment": { "type": "integer" },
                    "version": { "type": "string" },
                    "payload": { "type": "object", "description": "Full replacement payload ({ entry, mocks })." },
                    "entry": { "type": "object", "description": "Updated entry capture while preserving existing mocks." },
                    "mocks": { "type": "array", "items": { "type": "object" }, "description": "Replace payload.mocks while preserving payload.entry." },
                    "append_mocks": { "type": "array", "items": { "type": "object" }, "description": "Upsert/append mock stubs by stub id without dropping existing mocks." }
                },
                "required": ["case_id"]
            },
            "annotations": {
                "title": "Update test case",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "search_test_cases",
            "description": "Search workspace Arex test cases by service_name, labels, suite_name, operation_name, source, trace_id, or text query.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service_name": { "type": "string" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "suite_name": { "type": "string" },
                    "operation_name": { "type": "string" },
                    "source": { "type": "string", "enum": ["pinned", "synthetic"] },
                    "source_trace_id": { "type": "string" },
                    "query": { "type": "string", "description": "Case-insensitive substring match against id, title, description, or operation_name." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000 }
                }
            },
            "annotations": {
                "title": "Search test cases",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "export_test_case",
            "description": "Export a SensitivePolicy-redacted Arex test case from a persisted case_id or preview one from a Blackbox trace_id without saving.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "case_id": { "type": "string", "description": "Existing test case ID to export." },
                    "trace_id": { "type": "string", "description": "Blackbox trace ID to convert and redact without persisting." },
                    "service_name": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "suite_name": { "type": "string" },
                    "from": { "type": "string" },
                    "to": { "type": "string" }
                }
            },
            "annotations": {
                "title": "Export test case",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "run_replay",
            "description": "Execute Arex replay for a single case_id, case_ids, suite_name/labels, or an existing plan_id against target_endpoint and return structured verdicts with missing-mock diagnostics.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service_name": { "type": "string", "description": "OpenTelemetry service.name under test (required when creating a new plan)." },
                    "target_endpoint": { "type": "string", "description": "Target HTTP base URL under test (e.g. http://127.0.0.1:8081)." },
                    "plan_id": { "type": "string", "description": "Optional existing replay plan ID to execute or create." },
                    "plan_name": { "type": "string" },
                    "case_id": { "type": "string", "description": "Single test case ID to replay." },
                    "case_ids": { "type": "array", "items": { "type": "string" } },
                    "suite_name": { "type": "string" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "concurrency": { "type": "integer", "minimum": 1, "maximum": 64 },
                    "ignore_dependencies": { "type": "boolean" }
                }
            },
            "annotations": {
                "title": "Run replay",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "get_replay_verdict",
            "description": "Fetch structured pass/fail replay verdicts for a replay plan_id, including missing-mock diagnostics naming unstubbed dependency operations and stub templates.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "plan_id": { "type": "string" },
                    "case_id": { "type": "string", "description": "Optional filter to a single test case within the plan." }
                },
                "required": ["plan_id"]
            },
            "annotations": {
                "title": "Get replay verdict",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "get_compare_diff",
            "description": "Inspect structured field-level comparison diffs (expected vs actual, diff kinds, and active ignore rules) for a replay plan_id or case_id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "plan_id": { "type": "string" },
                    "case_id": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000 }
                }
            },
            "annotations": {
                "title": "Get compare diff",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "set_replay_policy",
            "description": "Create or update a workspace-scoped ReplayPolicy (ignore_rule, time_tolerance, mock_rule, recording_fallback) for a service_name.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Optional stable policy ID (generated when omitted)." },
                    "service_name": { "type": "string" },
                    "kind": { "type": "string", "enum": ["ignore_rule", "time_tolerance", "mock_rule", "recording_fallback"] },
                    "operation_name": { "type": "string" },
                    "payload": { "type": "object", "description": "Policy rule body (for example {\"paths\": [\"$.timestamp\"]} or {\"toleranceMs\": 5000, \"paths\": [\"$.issuedAt\"]})." }
                },
                "required": ["service_name", "kind"]
            },
            "annotations": {
                "title": "Set replay policy",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": true
            }
        }),
    ]
}

fn tool_err(code: &str, message: impl Into<String>) -> (bool, Value) {
    (
        false,
        json!({
            "error": {
                "code": code,
                "message": message.into(),
            }
        }),
    )
}

#[derive(Debug, Deserialize)]
struct CreateTestCaseArgs {
    #[serde(default)]
    id: Option<String>,
    #[serde(default, alias = "traceId")]
    trace_id: Option<String>,
    #[serde(default, alias = "serviceName")]
    service_name: Option<String>,
    #[serde(default, alias = "operationName")]
    operation_name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default, alias = "suiteName")]
    suite_name: Option<String>,
    #[serde(default)]
    environment: Option<i32>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    from: Option<DateTime<Utc>>,
    #[serde(default)]
    to: Option<DateTime<Utc>>,
    #[serde(default)]
    payload: Option<TestCasePayload>,
}

async fn load_promoted_trace_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    trace_id: &str,
    params: PromoteTraceInput,
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
) -> Result<TestCase, (bool, Value)> {
    let to_dt = to.unwrap_or_else(|| Utc::now() + ChronoDuration::minutes(5));
    let from_dt = from.unwrap_or_else(|| to_dt - ChronoDuration::days(30));

    let trace_detail = match get_trace(
        State(state.thelake.clone()),
        Some(axum::Extension(bound.workspace_auth.clone())),
        Path(trace_id.to_string()),
        Query(DetailQuery {
            from: Some(from_dt),
            to: Some(to_dt),
            limit: Some(1000),
            cursor: None,
            session_id: None,
        }),
    )
    .await
    {
        Ok(Json(detail)) => detail,
        Err(_) => {
            return Err(tool_err(
                "not_found",
                format!("trace not found in workspace: {trace_id}"),
            ))
        }
    };

    let spans: Vec<Value> = trace_detail
        .spans
        .iter()
        .filter_map(|span| serde_json::to_value(span).ok())
        .collect();
    if spans.is_empty() {
        return Err(tool_err(
            "not_found",
            format!("trace not found in workspace: {trace_id}"),
        ));
    }
    let spans = prepare_trace_spans_for_promotion(spans);

    let promoted = promote_trace_spans_to_test_case(params, &spans)
        .map_err(|e| tool_err("invalid_argument", e.to_string()))?;
    Ok(promoted)
}

fn clean_labels(raw: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for label in raw {
        let trimmed = label.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

async fn tool_create_test_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: CreateTestCaseArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid create_test_case arguments: {err}"),
            )
        }
    };

    let case_id = match parsed
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match validate_record_id("id", raw, 255) {
            Ok(valid) => valid,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        },
        None => format!("tc-{}", Uuid::new_v4().simple()),
    };
    let labels = clean_labels(parsed.labels);
    let suite_name = parsed
        .suite_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let description = parsed.description.unwrap_or_default();

    if let Some(raw_trace_id) = parsed
        .trace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let trace_id = match validate_record_id("trace_id", raw_trace_id, 255) {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        };
        let service_override = match parsed
            .service_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ServiceName::parse)
            .transpose()
        {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        };
        let title_raw = parsed
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("Captured {trace_id}"));
        let title = match validate_record_id("title", &title_raw, 512) {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        };
        let mut promoted = match load_promoted_trace_case(
            state,
            bound,
            &trace_id,
            PromoteTraceInput {
                workspace_id: bound.workspace_id,
                case_id,
                trace_id: trace_id.clone(),
                title,
                description,
                labels,
                suite_name,
                service_override,
            },
            parsed.from,
            parsed.to,
        )
        .await
        {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        if let Some(op) = parsed
            .operation_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            promoted.operation_name = Some(op.to_string());
        }
        if let Some(env) = parsed.environment {
            promoted.environment = Some(env);
        }
        if let Some(ver) = parsed.version {
            promoted.version = Some(ver);
        }
        if let Some(payload) = parsed.payload {
            promoted.payload = payload;
        }
        return match store.upsert_test_case(&promoted).await {
            Ok(saved) => (true, json!({ "testCase": saved })),
            Err(err) => tool_err("internal_error", err.to_string()),
        };
    }

    let raw_service = parsed.service_name.unwrap_or_default();
    let service_name = match ServiceName::parse(&raw_service) {
        Ok(s) => s,
        Err(err) => return tool_err("invalid_argument", err.to_string()),
    };
    let Some(payload) = parsed.payload else {
        return tool_err(
            "invalid_argument",
            "either trace_id or payload (with entry) is required",
        );
    };
    let default_title = format!("{} {}", payload.entry.method, payload.entry.path);
    let title_raw = parsed
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_title);
    let title = match validate_record_id("title", title_raw, 512) {
        Ok(v) => v,
        Err(err) => return tool_err("invalid_argument", err.to_string()),
    };
    let operation_name = parsed
        .operation_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| Some(default_title.clone()));

    let now = Utc::now();
    let candidate = TestCase {
        workspace_id: bound.workspace_id,
        id: case_id,
        service_name,
        operation_name,
        title,
        description,
        labels,
        suite_name,
        source: TestCaseSource::Synthetic,
        source_trace_id: None,
        source_session_id: None,
        environment: parsed.environment,
        version: parsed.version,
        payload,
        created_at: now,
        updated_at: now,
    };
    match store.upsert_test_case(&candidate).await {
        Ok(saved) => (true, json!({ "testCase": saved })),
        Err(err) => tool_err("internal_error", err.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct UpdateTestCaseArgs {
    #[serde(default, alias = "caseId", alias = "id")]
    case_id: String,
    #[serde(default, alias = "serviceName")]
    service_name: Option<String>,
    #[serde(default, alias = "operationName")]
    operation_name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    labels: Option<Vec<String>>,
    #[serde(default, alias = "suiteName")]
    suite_name: Option<String>,
    #[serde(default)]
    environment: Option<i32>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    payload: Option<TestCasePayload>,
    #[serde(default)]
    entry: Option<EntryCapture>,
    #[serde(default)]
    mocks: Option<Vec<MockStub>>,
    #[serde(
        default,
        alias = "appendMocks",
        alias = "addMocks",
        alias = "add_mocks"
    )]
    append_mocks: Option<Vec<MockStub>>,
}

async fn tool_update_test_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: UpdateTestCaseArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid update_test_case arguments: {err}"),
            )
        }
    };
    let case_id = parsed.case_id.trim();
    if case_id.is_empty() {
        return tool_err("invalid_argument", "case_id is required");
    }

    let mut existing = match store.get_test_case(bound.workspace_id, case_id).await {
        Ok(Some(tc)) => tc,
        Ok(None) => return tool_err("not_found", format!("test_case not found: {case_id}")),
        Err(err) => return tool_err("internal_error", err.to_string()),
    };

    if let Some(svc) = parsed.service_name {
        match ServiceName::parse(&svc) {
            Ok(s) => existing.service_name = s,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        }
    }
    if let Some(op) = parsed.operation_name {
        let trimmed = op.trim();
        existing.operation_name = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(title) = parsed.title {
        match validate_record_id("title", &title, 512) {
            Ok(t) => existing.title = t,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        }
    }
    if let Some(desc) = parsed.description {
        existing.description = desc;
    }
    if let Some(labels) = parsed.labels {
        existing.labels = clean_labels(labels);
    }
    if let Some(suite) = parsed.suite_name {
        let trimmed = suite.trim();
        existing.suite_name = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(env) = parsed.environment {
        existing.environment = Some(env);
    }
    if let Some(ver) = parsed.version {
        existing.version = Some(ver);
    }
    if let Some(payload) = parsed.payload {
        existing.payload = payload;
    } else {
        if let Some(entry) = parsed.entry {
            existing.payload.entry = entry;
        }
        if let Some(mocks) = parsed.mocks {
            existing.payload.mocks = mocks;
        }
    }
    if let Some(extra_mocks) = parsed.append_mocks {
        for stub in extra_mocks {
            if let Some(slot) = existing.payload.mocks.iter_mut().find(|m| m.id == stub.id) {
                *slot = stub;
            } else {
                existing.payload.mocks.push(stub);
            }
        }
    }
    existing.updated_at = Utc::now();

    match store.upsert_test_case(&existing).await {
        Ok(saved) => (true, json!({ "testCase": saved })),
        Err(err) => tool_err("internal_error", err.to_string()),
    }
}

#[derive(Debug, Deserialize, Default)]
struct SearchTestCasesArgs {
    #[serde(default, alias = "serviceName")]
    service_name: Option<String>,
    #[serde(default)]
    labels: Option<Value>,
    #[serde(default, alias = "suiteName")]
    suite_name: Option<String>,
    #[serde(default, alias = "operationName")]
    operation_name: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default, alias = "sourceTraceId")]
    source_trace_id: Option<String>,
    #[serde(default, alias = "q")]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn tool_search_test_cases(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: SearchTestCasesArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid search_test_cases arguments: {err}"),
            )
        }
    };
    let service_name = match parsed
        .service_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ServiceName::parse)
        .transpose()
    {
        Ok(s) => s,
        Err(err) => return tool_err("invalid_argument", err.to_string()),
    };
    let source = match parsed
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(TestCaseSource::from_str)
        .transpose()
    {
        Ok(s) => s,
        Err(err) => return tool_err("invalid_argument", err.to_string()),
    };
    let labels = match parsed.labels {
        Some(Value::Array(items)) => clean_labels(
            items
                .into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
        ),
        Some(Value::String(csv)) => clean_labels(csv.split(',').map(str::to_string).collect()),
        _ => Vec::new(),
    };

    let items = match store
        .list_test_cases(
            bound.workspace_id,
            &TestCaseFilter {
                service_name,
                suite_name: parsed
                    .suite_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                operation_name: parsed
                    .operation_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                source,
                source_trace_id: parsed
                    .source_trace_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                labels,
                query: parsed
                    .query
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                limit: parsed.limit.unwrap_or(50),
            },
        )
        .await
    {
        Ok(rows) => rows,
        Err(err) => return tool_err("internal_error", err.to_string()),
    };

    let count = items.len();
    (true, json!({ "items": items, "count": count }))
}

#[derive(Debug, Deserialize, Default)]
struct ExportTestCaseArgs {
    #[serde(default, alias = "caseId", alias = "id")]
    case_id: Option<String>,
    #[serde(default, alias = "traceId")]
    trace_id: Option<String>,
    #[serde(default, alias = "serviceName")]
    service_name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default, alias = "suiteName")]
    suite_name: Option<String>,
    #[serde(default)]
    from: Option<DateTime<Utc>>,
    #[serde(default)]
    to: Option<DateTime<Utc>>,
}

async fn tool_export_test_case(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: ExportTestCaseArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid export_test_case arguments: {err}"),
            )
        }
    };

    if let Some(case_id) = parsed
        .case_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let found = match store.get_test_case(bound.workspace_id, case_id).await {
            Ok(Some(tc)) => tc,
            Ok(None) => return tool_err("not_found", format!("test_case not found: {case_id}")),
            Err(err) => return tool_err("internal_error", err.to_string()),
        };
        return (true, json!({ "testCase": found }));
    }

    if let Some(raw_trace_id) = parsed
        .trace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let trace_id = match validate_record_id("trace_id", raw_trace_id, 255) {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        };
        let service_override = match parsed
            .service_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ServiceName::parse)
            .transpose()
        {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        };
        let title_raw = parsed
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("Captured {trace_id}"));
        let case_id = format!("tc-preview-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let suite_name = parsed
            .suite_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        match load_promoted_trace_case(
            state,
            bound,
            &trace_id,
            PromoteTraceInput {
                workspace_id: bound.workspace_id,
                case_id,
                trace_id: trace_id.clone(),
                title: title_raw,
                description: parsed.description.unwrap_or_default(),
                labels: clean_labels(parsed.labels),
                suite_name,
                service_override,
            },
            parsed.from,
            parsed.to,
        )
        .await
        {
            Ok(preview) => (true, json!({ "testCase": preview })),
            Err(resp) => resp,
        }
    } else {
        tool_err("invalid_argument", "case_id or trace_id is required")
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RunReplayArgs {
    #[serde(default, alias = "serviceName")]
    service_name: Option<String>,
    #[serde(default, alias = "targetEndpoint")]
    target_endpoint: Option<String>,
    #[serde(default, alias = "planId")]
    plan_id: Option<String>,
    #[serde(default, alias = "planName")]
    plan_name: Option<String>,
    #[serde(default, alias = "caseId")]
    case_id: Option<String>,
    #[serde(default, alias = "caseIds")]
    case_ids: Vec<String>,
    #[serde(default, alias = "suiteName")]
    suite_name: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    concurrency: Option<usize>,
    #[serde(default, alias = "ignoreDependencies")]
    ignore_dependencies: Option<bool>,
}

async fn tool_run_replay(state: &ArexState, bound: &BoundWorkspace, args: Value) -> (bool, Value) {
    let store = state.case_store();
    let parsed: RunReplayArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid run_replay arguments: {err}"),
            )
        }
    };

    let requested_plan_id = parsed
        .plan_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let plan_id = if let Some(ref existing_id) = requested_plan_id {
        match store.get_replay_plan(bound.workspace_id, existing_id).await {
            Ok(Some(_plan)) => existing_id.clone(),
            Ok(None) => {
                match create_plan_from_args(state, bound, &parsed, Some(existing_id.clone())).await
                {
                    Ok(id) => id,
                    Err(resp) => return resp,
                }
            }
            Err(err) => return tool_err("internal_error", err.to_string()),
        }
    } else {
        match create_plan_from_args(state, bound, &parsed, None).await {
            Ok(id) => id,
            Err(resp) => return resp,
        }
    };

    let ctx = crate::auth::WorkspaceContext::from_bound_with_config(bound, &state.auth_config);
    let report = match execute_replay_plan_for_context(
        store,
        &state.sessions,
        &state.http_client,
        &ctx,
        &plan_id,
    )
    .await
    {
        Ok(r) => r,
        Err(err) => return tool_err("replay_failed", err.to_string()),
    };

    (
        true,
        format_replay_verdict_payload(&report.plan, &report.items, &report.results),
    )
}

async fn create_plan_from_args(
    state: &ArexState,
    bound: &BoundWorkspace,
    parsed: &RunReplayArgs,
    explicit_id: Option<String>,
) -> Result<String, (bool, Value)> {
    let raw_svc = parsed.service_name.as_deref().unwrap_or_default();
    let service_name =
        ServiceName::parse(raw_svc).map_err(|err| tool_err("invalid_argument", err.to_string()))?;
    let raw_target = parsed.target_endpoint.as_deref().unwrap_or_default();
    let target_endpoint =
        validate_target_endpoint(raw_target, state.auth_config.allow_private_targets)
            .map_err(|err| tool_err("invalid_argument", err))?;

    let id = match explicit_id {
        Some(raw) => validate_record_id("plan_id", &raw, 255)
            .map_err(|err| tool_err("invalid_argument", err.to_string()))?,
        None => format!("plan-{}", Uuid::new_v4().simple()),
    };

    let mut case_ids: Vec<String> = Vec::new();
    for cid in &parsed.case_ids {
        let trimmed = cid.trim();
        if !trimmed.is_empty() && !case_ids.iter().any(|x| x == trimmed) {
            case_ids.push(trimmed.to_string());
        }
    }
    if let Some(single) = parsed
        .case_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !case_ids.iter().any(|x| x == single) {
            case_ids.push(single.to_string());
        }
    }

    let now = Utc::now();
    let plan = ReplayPlan {
        workspace_id: bound.workspace_id,
        id: id.clone(),
        service_name,
        status: crate::domain::ReplayPlanStatus::Pending,
        target_endpoint,
        config: ReplayPlanConfig {
            plan_name: parsed
                .plan_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            case_ids,
            suite_name: parsed
                .suite_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            labels: clean_labels(parsed.labels.clone()),
            concurrency: parsed.concurrency.unwrap_or(4).clamp(1, 64),
            ignore_dependencies: parsed.ignore_dependencies.unwrap_or(false),
            mock_settings: Default::default(),
            case_operation_ids: Default::default(),
        },
        created_at: now,
        updated_at: now,
    };

    crate::routes::admit_replay_plan(state, plan)
        .await
        .map_err(|err| {
            let code = if err.status.is_client_error() {
                "invalid_argument"
            } else {
                "internal_error"
            };
            tool_err(code, err.message)
        })?;
    Ok(id)
}

#[derive(Debug, Deserialize, Default)]
struct GetReplayVerdictArgs {
    #[serde(default, alias = "planId")]
    plan_id: String,
    #[serde(default, alias = "caseId")]
    case_id: Option<String>,
}

async fn tool_get_replay_verdict(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: GetReplayVerdictArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid get_replay_verdict arguments: {err}"),
            )
        }
    };
    let plan_id = parsed.plan_id.trim();
    if plan_id.is_empty() {
        return tool_err("invalid_argument", "plan_id is required");
    }

    let Some(plan) = (match store.get_replay_plan(bound.workspace_id, plan_id).await {
        Ok(p) => p,
        Err(err) => return tool_err("internal_error", err.to_string()),
    }) else {
        return tool_err("not_found", format!("replay_plan not found: {plan_id}"));
    };

    let mut items = match store
        .list_replay_plan_items(bound.workspace_id, plan_id)
        .await
    {
        Ok(rows) => rows,
        Err(err) => return tool_err("internal_error", err.to_string()),
    };
    let mut results = match store
        .list_compare_results(bound.workspace_id, Some(plan_id), None, 1000)
        .await
    {
        Ok(rows) => rows,
        Err(err) => return tool_err("internal_error", err.to_string()),
    };

    if let Some(case_filter) = parsed
        .case_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        items.retain(|item| item.case_id == case_filter);
        results.retain(|res| res.case_id == case_filter);
    }

    let payload = format_replay_verdict_payload(&plan, &items, &results);
    let _ = ReplayExecutionReport {
        plan,
        items,
        results,
    };
    (true, payload)
}

fn format_replay_verdict_payload(
    plan: &ReplayPlan,
    items: &[ReplayPlanItem],
    results: &[CompareResult],
) -> Value {
    let by_item_id: BTreeMap<&str, &CompareResult> =
        results.iter().map(|r| (r.item_id.as_str(), r)).collect();

    let mut passed = 0usize;
    let mut diff_failed = 0usize;
    let mut error_count = 0usize;
    let mut pending = 0usize;
    let mut running = 0usize;

    let mut verdicts = Vec::with_capacity(items.len());
    for item in items {
        match item.status {
            ReplayItemStatus::Passed => passed += 1,
            ReplayItemStatus::DiffFailed => diff_failed += 1,
            ReplayItemStatus::Error => error_count += 1,
            ReplayItemStatus::Pending => pending += 1,
            ReplayItemStatus::Running => running += 1,
        }
        let cmp = by_item_id
            .get(item.id.as_str())
            .copied()
            .or_else(|| results.iter().find(|r| r.case_id == item.case_id));

        let missing_mocks = cmp.map(extract_missing_mocks).unwrap_or_default();
        let diff_count = cmp.map(|c| c.diffs.len()).unwrap_or(0);
        let diff_status = cmp.map(|c| c.diff_status);

        verdicts.push(json!({
            "itemId": item.id,
            "caseId": item.case_id,
            "status": item.status.as_str(),
            "diffStatus": diff_status.map(|s| s.as_str()),
            "passed": item.status == ReplayItemStatus::Passed && diff_status != Some(DiffStatus::Mismatch),
            "replayTraceId": item.replay_trace_id,
            "errorMessage": item.error_message,
            "diffCount": diff_count,
            "missingMocks": missing_mocks,
        }));
    }

    json!({
        "plan": plan,
        "summary": {
            "total": items.len(),
            "passed": passed,
            "diffFailed": diff_failed,
            "error": error_count,
            "pending": pending,
            "running": running,
            "allPassed": !items.is_empty() && diff_failed == 0 && error_count == 0 && pending == 0 && running == 0,
        },
        "verdicts": verdicts,
        "items": items,
        "results": results,
    })
}

fn extract_missing_mocks(cmp: &CompareResult) -> Vec<Value> {
    let mut out = Vec::new();
    for diff in &cmp.diffs {
        if diff.kind != DiffKind::UnrecordedDependency {
            continue;
        }
        if diff.actual.is_object() {
            out.push(diff.actual.clone());
            continue;
        }
        let raw = diff
            .actual
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| diff.path.trim_start_matches("$.dependencies.").to_string());
        let (category, operation_name) = match raw.split_once(':') {
            Some((cat, op)) => (cat.to_string(), op.to_string()),
            None => ("HttpClient".to_string(), raw),
        };
        let detail = UnrecordedDependencyDetail {
            category: category.clone(),
            operation_name: operation_name.clone(),
            sequence: (out.len() + 1) as u32,
            target_request: Default::default(),
        };
        out.push(json!({
            "category": category,
            "operationName": operation_name,
            "sequence": detail.sequence,
            "stubTemplate": detail.to_stub_template(),
        }));
    }
    out
}

#[derive(Debug, Deserialize, Default)]
struct GetCompareDiffArgs {
    #[serde(default, alias = "planId")]
    plan_id: Option<String>,
    #[serde(default, alias = "caseId")]
    case_id: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn tool_get_compare_diff(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: GetCompareDiffArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid get_compare_diff arguments: {err}"),
            )
        }
    };

    let plan_id = parsed
        .plan_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let case_id = parsed
        .case_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if plan_id.is_none() && case_id.is_none() {
        return tool_err(
            "invalid_argument",
            "at least one of plan_id or case_id is required",
        );
    }

    let results = match store
        .list_compare_results(
            bound.workspace_id,
            plan_id,
            case_id,
            parsed.limit.unwrap_or(100),
        )
        .await
    {
        Ok(rows) => rows,
        Err(err) => return tool_err("internal_error", err.to_string()),
    };

    let mut by_kind: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut total_diffs = 0usize;
    for res in &results {
        total_diffs += res.diffs.len();
        for diff in &res.diffs {
            let key = match diff.kind {
                DiffKind::StatusMismatch => "status_mismatch",
                DiffKind::MissingField => "missing_field",
                DiffKind::ExtraField => "extra_field",
                DiffKind::ValueMismatch => "value_mismatch",
                DiffKind::TypeMismatch => "type_mismatch",
                DiffKind::UnrecordedDependency => "unrecorded_dependency",
            };
            *by_kind.entry(key).or_insert(0) += 1;
        }
    }

    (
        true,
        json!({
            "results": results,
            "resultCount": results.len(),
            "totalDiffs": total_diffs,
            "summaryByKind": by_kind,
        }),
    )
}

#[derive(Debug, Deserialize)]
struct SetReplayPolicyArgs {
    #[serde(default)]
    id: Option<String>,
    #[serde(alias = "serviceName")]
    service_name: String,
    kind: PolicyKind,
    #[serde(default, alias = "operationName")]
    operation_name: Option<String>,
    #[serde(default = "default_policy_payload")]
    payload: Value,
}

fn default_policy_payload() -> Value {
    json!({})
}

async fn tool_set_replay_policy(
    state: &ArexState,
    bound: &BoundWorkspace,
    args: Value,
) -> (bool, Value) {
    let store = state.case_store();
    let parsed: SetReplayPolicyArgs = match serde_json::from_value(args) {
        Ok(v) => v,
        Err(err) => {
            return tool_err(
                "invalid_argument",
                format!("invalid set_replay_policy arguments: {err}"),
            )
        }
    };

    let id = match parsed
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match validate_record_id("id", raw, 255) {
            Ok(v) => v,
            Err(err) => return tool_err("invalid_argument", err.to_string()),
        },
        None => format!("pol-{}", Uuid::new_v4().simple()),
    };
    let service_name = match ServiceName::parse(&parsed.service_name) {
        Ok(s) => s,
        Err(err) => return tool_err("invalid_argument", err.to_string()),
    };

    let policy = ReplayPolicy {
        workspace_id: bound.workspace_id,
        id,
        service_name,
        kind: parsed.kind,
        operation_name: parsed
            .operation_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        payload: parsed.payload,
        updated_at: Utc::now(),
    };

    match store.upsert_replay_policy(&policy).await {
        Ok(saved) => (true, json!({ "policy": saved })),
        Err(err) => tool_err("internal_error", err.to_string()),
    }
}
