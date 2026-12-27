//! Replay execution engine driving target HTTP services with Arex/OBI replay headers
//! and persisting `ReplayPlanItem` and `CompareResult` records.

use crate::auth::WorkspaceContext;
use crate::cel_eval::{
    evaluate_case_assertions, AssertionEvalContext, CelAssertionSpec, OutboundCallObservation,
};
use crate::compare::{compare_exchange_with_details, CompareInput};
use crate::domain::{
    validate_resolved_target_addrs, validate_target_endpoint, CompareResult, DiffKind, DiffStatus,
    FieldDiff, ReplayItemStatus, ReplayPlan, ReplayPlanConfig, ReplayPlanItem, ReplayPlanStatus,
    ReplayPolicy, ServiceName, TestCase, TestCaseFilter, WorkspaceId,
};
use crate::mocker::{RegisterReplaySessionInput, ReplaySessionStore};
use crate::replay_store::ReplayCaseStore;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayExecutionReport {
    pub plan: ReplayPlan,
    pub items: Vec<ReplayPlanItem>,
    pub results: Vec<CompareResult>,
}

#[derive(Debug, Clone)]
pub struct PortableReplayCaseInput {
    pub test_case: TestCase,
    pub policies: Vec<ReplayPolicy>,
    pub cel: Vec<CelAssertionSpec>,
}

pub struct PortableReplayRequest {
    pub cases: Vec<PortableReplayCaseInput>,
    pub target_endpoint: String,
    pub policies: Vec<ReplayPolicy>,
    pub ignore_dependencies: bool,
    pub mock_settings: crate::mocker::MockSettings,
    pub allow_private_targets: bool,
}

async fn resolve_and_pin_replay_client(
    target_endpoint: &str,
    allow_private_targets: bool,
    fallback: &reqwest::Client,
) -> Result<reqwest::Client> {
    let validated = validate_target_endpoint(target_endpoint, allow_private_targets)
        .map_err(|e| anyhow!("{e}"))?;
    if allow_private_targets {
        return Ok(fallback.clone());
    }
    let parsed = reqwest::Url::parse(&validated)?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) => {
            let addr = SocketAddr::new(std::net::IpAddr::V4(v4), port);
            validate_resolved_target_addrs(&v4.to_string(), &[addr], false)
                .map_err(|e| anyhow!("{e}"))?;
            Ok(fallback.clone())
        }
        Some(url::Host::Ipv6(v6)) => {
            let addr = SocketAddr::new(std::net::IpAddr::V6(v6), port);
            validate_resolved_target_addrs(&v6.to_string(), &[addr], false)
                .map_err(|e| anyhow!("{e}"))?;
            Ok(fallback.clone())
        }
        Some(url::Host::Domain(domain)) => {
            let clean_domain = domain.trim_end_matches('.');
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((clean_domain, port))
                .await
                .map_err(|e| anyhow!("resolve target_endpoint host `{clean_domain}`: {e}"))?
                .collect();
            validate_resolved_target_addrs(clean_domain, &addrs, false)
                .map_err(|e| anyhow!("{e}"))?;
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(30))
                .resolve_to_addrs(domain, &addrs)
                .build()
                .map_err(Into::into)
        }
        None => anyhow::bail!("target_endpoint must include a host"),
    }
}

pub async fn execute_replay_plan_for_context(
    store: &dyn ReplayCaseStore,
    sessions: &ReplaySessionStore,
    http_client: &reqwest::Client,
    ctx: &WorkspaceContext,
    plan_id: &str,
) -> Result<ReplayExecutionReport> {
    let workspace_id = ctx.workspace_id;
    let plan = store
        .get_replay_plan(workspace_id, plan_id)
        .await?
        .ok_or_else(|| anyhow!("replay_plan not found: {plan_id}"))?;

    if plan.workspace_id != ctx.workspace_id {
        anyhow::bail!(
            "replay_plan workspace mismatch: expected {}, got {}",
            ctx.workspace_id,
            plan.workspace_id
        );
    }

    let cases = load_plan_cases(store, ctx.workspace_id, &plan).await?;
    let pinned_client = resolve_and_pin_replay_client(
        &plan.target_endpoint,
        ctx.allow_private_targets,
        http_client,
    )
    .await?;
    let workspace_policies = store
        .list_replay_policies(ctx.workspace_id, Some(&plan.service_name), None)
        .await?;

    let mut plan = store
        .update_replay_plan_status(ctx.workspace_id, &plan.id, ReplayPlanStatus::Running)
        .await?
        .ok_or_else(|| anyhow!("replay_plan disappeared: {}", plan.id))?;

    let mut items = Vec::with_capacity(cases.len());
    let mut results = Vec::with_capacity(cases.len());
    let mut any_error = false;

    for case in &cases {
        let item_id = format!("item-{}", Uuid::new_v4().simple());
        let replay_trace_id = Uuid::new_v4().simple().to_string();
        let running_item = store
            .upsert_replay_plan_item(&ReplayPlanItem {
                workspace_id: ctx.workspace_id,
                id: item_id,
                plan_id: plan.id.clone(),
                case_id: case.id.clone(),
                status: ReplayItemStatus::Running,
                replay_trace_id: Some(replay_trace_id.clone()),
                error_message: None,
                updated_at: Utc::now(),
            })
            .await?;

        let (case_policies, case_cel) =
            match store.get_case_assertions(ctx.workspace_id, &case.id).await {
                Ok(pair) => pair,
                Err(err) => {
                    any_error = true;
                    let err_item = ReplayPlanItem {
                        status: ReplayItemStatus::Error,
                        error_message: Some(format!("load case assertions: {err}")),
                        updated_at: Utc::now(),
                        ..running_item
                    };
                    let err_cmp = CompareResult {
                        workspace_id: ctx.workspace_id,
                        id: format!("cmp-{}", Uuid::new_v4().simple()),
                        plan_id: plan.id.clone(),
                        item_id: err_item.id.clone(),
                        case_id: case.id.clone(),
                        diff_status: DiffStatus::Error,
                        diffs: Vec::new(),
                        created_at: Utc::now(),
                    };
                    items.push(store.upsert_replay_plan_item(&err_item).await?);
                    results.push(store.insert_compare_result(&err_cmp).await?);
                    continue;
                }
            };

        let outcome = run_single_case_exchange(
            SingleCaseExchangeInput {
                workspace_id: ctx.workspace_id,
                plan_id: &plan.id,
                running_item,
                case,
                target_endpoint: &plan.target_endpoint,
                ignore_dependencies: plan.config.ignore_dependencies,
                mock_settings: &plan.config.mock_settings,
                operation_id: plan
                    .config
                    .case_operation_ids
                    .get(&case.id)
                    .map(String::as_str)
                    .or(case.operation_name.as_deref())
                    .unwrap_or_default(),
                replay_trace_id,
                workspace_policies: &workspace_policies,
                case_policies: &case_policies,
                case_cel: &case_cel,
            },
            sessions,
            &pinned_client,
        )
        .await?;

        if outcome.had_error {
            any_error = true;
        }
        let final_item = store.upsert_replay_plan_item(&outcome.item).await?;
        let cmp = store.insert_compare_result(&outcome.compare_result).await?;
        items.push(final_item);
        results.push(cmp);
    }

    let final_plan_status = if any_error {
        ReplayPlanStatus::Failed
    } else {
        ReplayPlanStatus::Completed
    };
    plan = store
        .update_replay_plan_status(ctx.workspace_id, &plan.id, final_plan_status)
        .await?
        .unwrap_or(plan);

    Ok(ReplayExecutionReport {
        plan,
        items,
        results,
    })
}

/// Execute self-contained `PortableReplayCaseInput` items against `target_endpoint` without Postgres.
pub async fn execute_portable_cases(
    sessions: &ReplaySessionStore,
    http_client: &reqwest::Client,
    workspace_id: WorkspaceId,
    req: PortableReplayRequest,
) -> Result<ReplayExecutionReport> {
    let pinned_client =
        resolve_and_pin_replay_client(&req.target_endpoint, req.allow_private_targets, http_client)
            .await?;
    let plan_id = format!("plan-{}", Uuid::new_v4().simple());
    let now = Utc::now();
    let service_name = req
        .cases
        .first()
        .map(|c| c.test_case.service_name.clone())
        .unwrap_or_else(|| ServiceName::parse("blackbox").expect("valid default service name"));
    let case_ids: Vec<String> = req.cases.iter().map(|c| c.test_case.id.clone()).collect();

    let mut items = Vec::with_capacity(req.cases.len());
    let mut results = Vec::with_capacity(req.cases.len());
    let mut any_error = false;

    for case_input in &req.cases {
        let item_id = format!("item-{}", Uuid::new_v4().simple());
        let replay_trace_id = Uuid::new_v4().simple().to_string();
        let running_item = ReplayPlanItem {
            workspace_id,
            id: item_id,
            plan_id: plan_id.clone(),
            case_id: case_input.test_case.id.clone(),
            status: ReplayItemStatus::Running,
            replay_trace_id: Some(replay_trace_id.clone()),
            error_message: None,
            updated_at: Utc::now(),
        };
        let scoped_policies: Vec<ReplayPolicy> = req
            .policies
            .iter()
            .filter(|p| p.service_name == case_input.test_case.service_name)
            .cloned()
            .collect();

        let outcome = run_single_case_exchange(
            SingleCaseExchangeInput {
                workspace_id,
                plan_id: &plan_id,
                running_item,
                case: &case_input.test_case,
                target_endpoint: &req.target_endpoint,
                ignore_dependencies: req.ignore_dependencies,
                mock_settings: &req.mock_settings,
                operation_id: case_input
                    .test_case
                    .operation_name
                    .as_deref()
                    .unwrap_or_default(),
                replay_trace_id,
                workspace_policies: &scoped_policies,
                case_policies: &case_input.policies,
                case_cel: &case_input.cel,
            },
            sessions,
            &pinned_client,
        )
        .await?;

        if outcome.had_error {
            any_error = true;
        }
        items.push(outcome.item);
        results.push(outcome.compare_result);
    }

    let status = if any_error {
        ReplayPlanStatus::Failed
    } else {
        ReplayPlanStatus::Completed
    };
    let plan = ReplayPlan {
        workspace_id,
        id: plan_id,
        service_name,
        status,
        target_endpoint: req.target_endpoint,
        config: ReplayPlanConfig {
            plan_name: Some("Portable Replay".to_string()),
            case_ids,
            suite_name: None,
            labels: Vec::new(),
            concurrency: 1,
            ignore_dependencies: req.ignore_dependencies,
            mock_settings: req.mock_settings,
            case_operation_ids: Default::default(),
        },
        created_at: now,
        updated_at: Utc::now(),
    };

    Ok(ReplayExecutionReport {
        plan,
        items,
        results,
    })
}

struct SingleCaseExchangeInput<'a> {
    workspace_id: WorkspaceId,
    plan_id: &'a str,
    running_item: ReplayPlanItem,
    case: &'a TestCase,
    target_endpoint: &'a str,
    ignore_dependencies: bool,
    mock_settings: &'a crate::mocker::MockSettings,
    operation_id: &'a str,
    replay_trace_id: String,
    workspace_policies: &'a [ReplayPolicy],
    case_policies: &'a [ReplayPolicy],
    case_cel: &'a [CelAssertionSpec],
}

struct SingleCaseExchangeResult {
    item: ReplayPlanItem,
    compare_result: CompareResult,
    had_error: bool,
}

async fn run_single_case_exchange(
    input: SingleCaseExchangeInput<'_>,
    sessions: &ReplaySessionStore,
    http_client: &reqwest::Client,
) -> Result<SingleCaseExchangeResult> {
    let replay_id = Uuid::new_v4().simple().to_string()[..16].to_string();
    let disposable_span_id = &Uuid::new_v4().simple().to_string()[..16];
    let recorded_tid = input
        .case
        .source_trace_id
        .as_deref()
        .filter(|s| s.len() == 32 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .unwrap_or(&input.replay_trace_id);

    let mut merged_policies =
        Vec::with_capacity(input.workspace_policies.len() + input.case_policies.len());
    merged_policies.extend(input.workspace_policies.iter().cloned());
    merged_policies.extend(input.case_policies.iter().cloned());

    sessions.register_plan_session(
        RegisterReplaySessionInput {
            workspace_id: input.workspace_id,
            replay_id: replay_id.clone(),
            trace_id: Some(recorded_tid),
            service_name: input.case.service_name.clone(),
            case_id: input.case.id.clone(),
            stubs: input.case.payload.mocks.clone(),
            policies: &merged_policies,
            ignore_dependencies: input.ignore_dependencies,
        },
        input.mock_settings,
        input.operation_id,
    )?;

    let target_url = join_endpoint_and_path(input.target_endpoint, &input.case.payload.entry.path);
    let method =
        Method::from_bytes(input.case.payload.entry.method.as_bytes()).unwrap_or(Method::GET);

    let mut req_builder = http_client
        .request(method, &target_url)
        .header(
            "traceparent",
            format!("00-{recorded_tid}-{disposable_span_id}-01"),
        )
        .header(
            "tracestate",
            format!("sp=mode:replay;tid:{recorded_tid};rid:{replay_id}"),
        )
        .header("sp-schedule-replay", "true")
        .header("sp-replay-id", &replay_id);

    if let Some(sig) = sessions
        .sign_recorded_request(
            input.workspace_id,
            &replay_id,
            recorded_tid,
            input.case.service_name.as_str(),
        )
        .await?
    {
        req_builder = req_builder.header(crate::replay_signature::HEADER, sig);
    }
    if let Some(seg_id) = input.case.payload.entry.segment_id.as_deref() {
        req_builder = req_builder.header("sp-segment-id", seg_id);
    }
    let mut headers = input.case.payload.entry.headers.clone();
    crate::mocker::strip_replay_headers(&mut headers);
    for (hdr_k, hdr_v) in &headers {
        let lower = hdr_k.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "" | "host"
                | "content-length"
                | "transfer-encoding"
                | "connection"
                | "keep-alive"
                | "upgrade"
                | "te"
                | "trailer"
                | "proxy-connection"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "expect"
                | "forwarded"
                | "x-softprobe-assertion"
                | "arex-record-id"
                | "sp-record-id"
                | "sp-capture-all-status"
                | "traceparent"
                | "tracestate"
                | "sp-schedule-replay"
                | "sp-replay-id"
                | "sp-segment-id"
        ) || lower.starts_with("x-forwarded-")
        {
            continue;
        }
        req_builder = req_builder.header(hdr_k.trim(), hdr_v);
    }
    if let Some(body) = input.case.payload.entry.request_body.as_ref() {
        req_builder = req_builder.body(body.clone());
    }

    let send_res = req_builder.send().await;
    let finished_session =
        sessions.snapshot_session(input.workspace_id, &replay_id, Some(recorded_tid));
    let unrecorded_deps = finished_session
        .as_ref()
        .map(|s| s.unrecorded_dependencies.as_slice())
        .unwrap_or(&[]);
    let unrecorded_details = finished_session
        .as_ref()
        .map(|s| s.unrecorded_dependency_details.as_slice())
        .unwrap_or(&[]);

    match send_res {
        Ok(resp) => {
            let actual_status = resp.status().as_u16();
            let mut actual_headers = BTreeMap::new();
            for (k, v) in resp.headers() {
                if let Ok(val_str) = v.to_str() {
                    actual_headers.insert(k.as_str().to_ascii_lowercase(), val_str.to_string());
                }
            }
            let actual_body = match resp.text().await {
                Ok(text) => text,
                Err(err) => {
                    let final_item = ReplayPlanItem {
                        status: ReplayItemStatus::Error,
                        error_message: Some(format!(
                            "read replay target HTTP response body: {err}"
                        )),
                        updated_at: Utc::now(),
                        ..input.running_item
                    };
                    let cmp = CompareResult {
                        workspace_id: input.workspace_id,
                        id: format!("cmp-{}", Uuid::new_v4().simple()),
                        plan_id: input.plan_id.to_string(),
                        item_id: final_item.id.clone(),
                        case_id: input.case.id.clone(),
                        diff_status: DiffStatus::Error,
                        diffs: Vec::new(),
                        created_at: Utc::now(),
                    };
                    return Ok(SingleCaseExchangeResult {
                        item: final_item,
                        compare_result: cmp,
                        had_error: true,
                    });
                }
            };

            let mut outcome = compare_exchange_with_details(
                &CompareInput {
                    operation_name: input.case.operation_name.as_deref(),
                    expected_status: input.case.payload.entry.recorded_status,
                    actual_status,
                    expected_body: input.case.payload.entry.recorded_body.as_deref(),
                    actual_body: Some(&actual_body),
                    unrecorded_dependencies: unrecorded_deps,
                },
                unrecorded_details,
                &merged_policies,
            );

            if !input.case_cel.is_empty() {
                let calls = finished_session
                    .as_ref()
                    .map(|s| {
                        s.observed_dependencies
                            .iter()
                            .map(|obs| OutboundCallObservation {
                                category: obs.category_type.name.clone(),
                                operation_name: obs.operation_name.clone(),
                                request_body: obs.target_request.body.clone().unwrap_or_default(),
                                attributes: obs.target_request.attributes.clone(),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let eval_ctx = AssertionEvalContext {
                    status: actual_status as i64,
                    headers: actual_headers,
                    body_raw: actual_body,
                    baseline_status: Some(input.case.payload.entry.recorded_status as i64),
                    baseline_headers: input.case.payload.entry.recorded_headers.clone(),
                    baseline_body_raw: input.case.payload.entry.recorded_body.clone(),
                    calls,
                };
                for cel_res in evaluate_case_assertions(input.case_cel, &eval_ctx) {
                    if !cel_res.passed {
                        let detail = cel_res
                            .error
                            .or(cel_res.message)
                            .unwrap_or_else(|| "CEL assertion evaluated to false".to_string());
                        outcome.diffs.push(FieldDiff {
                            path: format!("$.assertions.{}", cel_res.id),
                            kind: DiffKind::ValueMismatch,
                            expected: json!(cel_res.expression),
                            actual: json!(detail),
                        });
                        if outcome.status == DiffStatus::Match {
                            outcome.status = DiffStatus::Mismatch;
                        }
                    }
                }
            }

            let had_error = outcome.status == DiffStatus::Error;
            let item_status = match outcome.status {
                DiffStatus::Match => ReplayItemStatus::Passed,
                DiffStatus::Mismatch => ReplayItemStatus::DiffFailed,
                DiffStatus::Error => ReplayItemStatus::Error,
            };

            let final_item = ReplayPlanItem {
                status: item_status,
                updated_at: Utc::now(),
                ..input.running_item
            };
            let cmp = CompareResult {
                workspace_id: input.workspace_id,
                id: format!("cmp-{}", Uuid::new_v4().simple()),
                plan_id: input.plan_id.to_string(),
                item_id: final_item.id.clone(),
                case_id: input.case.id.clone(),
                diff_status: outcome.status,
                diffs: outcome.diffs,
                created_at: Utc::now(),
            };
            Ok(SingleCaseExchangeResult {
                item: final_item,
                compare_result: cmp,
                had_error,
            })
        }
        Err(err) => {
            let final_item = ReplayPlanItem {
                status: ReplayItemStatus::Error,
                error_message: Some(err.to_string()),
                updated_at: Utc::now(),
                ..input.running_item
            };
            let cmp = CompareResult {
                workspace_id: input.workspace_id,
                id: format!("cmp-{}", Uuid::new_v4().simple()),
                plan_id: input.plan_id.to_string(),
                item_id: final_item.id.clone(),
                case_id: input.case.id.clone(),
                diff_status: DiffStatus::Error,
                diffs: Vec::new(),
                created_at: Utc::now(),
            };
            Ok(SingleCaseExchangeResult {
                item: final_item,
                compare_result: cmp,
                had_error: true,
            })
        }
    }
}

/// Spawn asynchronous background execution binding explicit `WorkspaceContext` from persisted `replay_plan`.
pub fn spawn_replay_plan_execution(
    state: crate::routes::ArexState,
    workspace_id: WorkspaceId,
    plan_id: String,
) -> tokio::task::JoinHandle<Result<ReplayExecutionReport>> {
    tokio::spawn(async move {
        let store = state.case_store();
        let plan = store
            .get_replay_plan(workspace_id, &plan_id)
            .await?
            .ok_or_else(|| anyhow!("replay_plan not found: {plan_id}"))?;
        let ctx = WorkspaceContext::from_workspace_id(plan.workspace_id, &state.auth_config);
        execute_replay_plan_for_context(store, &state.sessions, &state.http_client, &ctx, &plan.id)
            .await
    })
}

pub fn default_replay_http_client() -> Result<reqwest::Client> {
    // Disable automatic HTTP redirects so a validated public endpoint cannot
    // redirect outbound replay, webhook, or issue-tracker calls to internal hosts.
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .context("build replay HTTP client")
}

pub(crate) async fn load_plan_cases(
    store: &dyn ReplayCaseStore,
    workspace_id: WorkspaceId,
    plan: &ReplayPlan,
) -> Result<Vec<TestCase>> {
    if !plan.config.case_ids.is_empty() {
        let mut out = Vec::with_capacity(plan.config.case_ids.len());
        for case_id in &plan.config.case_ids {
            let Some(case) = store.get_test_case(workspace_id, case_id).await? else {
                anyhow::bail!("test_case not found in workspace: {case_id}");
            };
            if case.service_name != plan.service_name {
                anyhow::bail!(
                    "test_case {} belongs to service {}, not {}",
                    case_id,
                    case.service_name,
                    plan.service_name
                );
            }
            out.push(case);
        }
        return Ok(out);
    }

    store
        .list_test_cases(
            workspace_id,
            &TestCaseFilter {
                service_name: Some(plan.service_name.clone()),
                suite_name: plan.config.suite_name.clone(),
                labels: plan.config.labels.clone(),
                limit: 500,
                ..Default::default()
            },
        )
        .await
}

fn join_endpoint_and_path(endpoint: &str, path: &str) -> String {
    let base = endpoint.trim_end_matches('/');
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}
