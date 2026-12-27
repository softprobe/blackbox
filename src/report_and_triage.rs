//! Replay reporting, diff scene clustering, manual case pass/unpass overrides,
//! noise triage, AI diagnosis runs/records/publications, AI cost budget & ledger,
//! CloudEvents PUSH/PULL subscriptions, and audit log pagination.

use crate::auth::BoundWorkspace;
use crate::domain::{
    validate_target_endpoint, DiffStatus, ReplayItemStatus, ReplayPlanStatus, ServiceName,
    WorkspaceId,
};
use crate::envelope::{envelope_err, envelope_ok, RESPONSE_CODE_PARAM_INVALID};
use crate::repo_control::{PinnedMockerQuery, RollingCaseQuery};
use crate::routes::ArexState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub fn report_and_triage_routes() -> Router<ArexState> {
    Router::new()
        .route("/api/audit/page", post(audit_page_handler))
        .route(
            "/api/config/multiservice/load",
            get(multiservice_load_handler),
        )
        .route(
            "/api/config/multiservice/loadBy/{id}",
            get(multiservice_load_by_handler),
        )
        .route("/api/report/db-stats", get(report_db_stats_handler))
        .route(
            "/api/report/delete/{plan_id}",
            get(report_delete_plan_handler),
        )
        .route(
            "/api/report/largeCaseProgress/{plan_id}",
            get(report_large_case_progress_handler),
        )
        .route(
            "/api/report/queryCaseIgnoredSummary/{plan_id}/{plan_item_id}/{replay_id}",
            get(report_case_ignored_summary_handler),
        )
        .route(
            "/api/report/queryDiffMsgById/{id}",
            get(report_query_diff_msg_by_id_handler),
        )
        .route(
            "/api/report/recomputeDiffMsgById/{id}",
            post(report_recompute_diff_msg_by_id_handler),
        )
        .route(
            "/api/report/queryFullLinkInfo/{plan_item_id}/{trace_id}",
            get(report_query_full_link_info_handler),
        )
        .route(
            "/api/report/queryRecordTrace/{trace_id}",
            get(report_query_record_trace_handler),
        )
        .route(
            "/api/report/queryReplayMetadata/{replay_id}",
            get(report_query_replay_metadata_handler),
        )
        .route(
            "/api/report/recompareProgress/{plan_id}",
            get(report_recompare_progress_handler),
        )
        .route(
            "/api/report/recomparePlan/{plan_id}",
            post(report_recompare_plan_handler),
        )
        .route("/api/report/spanDetail", get(report_span_detail_handler))
        .route("/api/report/aggCount", post(report_agg_count_handler))
        .route(
            "/api/report/analyzeCompareResults",
            post(report_analyze_compare_handler),
        )
        .route("/api/report/countRecord", post(report_count_record_handler))
        .route(
            "/api/report/deletePlanItemStatistics",
            post(report_delete_item_stats_handler),
        )
        .route(
            "/api/report/downloadReplayMsg",
            post(report_download_replay_msg_handler),
        )
        .route(
            "/api/report/feedbackScene",
            post(report_feedback_scene_handler),
        )
        .route("/api/report/init", post(report_init_handler))
        .route("/api/report/listRecord", post(report_list_record_handler))
        .route(
            "/api/report/listRecordVersions",
            post(report_list_record_versions_handler),
        )
        .route(
            "/api/report/manualCaseIgnoreField",
            post(report_manual_ignore_field_handler),
        )
        .route(
            "/api/report/markReplayCasePassed",
            post(report_mark_case_passed_handler),
        )
        .route(
            "/api/report/unmarkReplayCasesPassed",
            post(report_unmark_cases_passed_handler),
        )
        .route(
            "/api/report/pushReplayStatus",
            post(report_push_replay_status_handler),
        )
        .route(
            "/api/report/queryCaseDiffClusters",
            post(report_query_case_diff_clusters_handler),
        )
        .route(
            "/api/report/queryDiffClusterDetail",
            post(report_query_diff_cluster_detail_handler),
        )
        .route(
            "/api/report/queryDiffClusters",
            post(report_query_diff_clusters_handler),
        )
        .route(
            "/api/report/queryFullLinkMsg",
            post(report_query_full_link_msg_handler),
        )
        .route(
            "/api/report/queryInvalidCaseSummary",
            post(report_query_invalid_case_summary_handler),
        )
        .route(
            "/api/report/queryLogEntity",
            post(report_query_log_entity_handler),
        )
        .route(
            "/api/report/queryPlanDailyStatistic",
            post(report_query_plan_daily_stat_handler),
        )
        .route(
            "/api/report/queryPlanFailCase",
            post(report_query_plan_fail_case_handler),
        )
        .route(
            "/api/report/queryPlanItemStatistics",
            post(report_query_plan_item_stats_handler),
        )
        .route(
            "/api/report/queryPlanStatistic",
            post(report_query_plan_stat_handler),
        )
        .route(
            "/api/report/queryPlanStatistics",
            post(report_query_plan_stats_handler),
        )
        .route(
            "/api/report/queryRecordIncompleteCases",
            post(report_query_incomplete_cases_handler),
        )
        .route(
            "/api/report/queryRecordedOperations",
            post(report_query_recorded_ops_handler),
        )
        .route(
            "/api/report/queryReplayCase",
            post(report_query_replay_case_handler),
        )
        .route(
            "/api/report/queryReplayFindings",
            post(report_query_replay_findings_handler),
        )
        .route(
            "/api/report/queryReplayMsg",
            post(report_query_replay_msg_handler),
        )
        .route(
            "/api/report/queryReplayTraceView",
            post(report_query_replay_trace_view_handler),
        )
        .route(
            "/api/report/queryResponseTypeStatistic",
            post(report_query_resp_type_stat_handler),
        )
        .route("/api/report/recalculate", post(report_recalculate_handler))
        .route(
            "/api/report/recordRateBuckets",
            post(report_record_rate_buckets_handler),
        )
        .route(
            "/api/report/recordedDependencies",
            post(report_recorded_deps_handler),
        )
        .route(
            "/api/report/removeErrorMsg",
            post(report_remove_error_msg_handler),
        )
        .route(
            "/api/report/removeRecordsAndScenes",
            post(report_remove_records_scenes_handler),
        )
        .route(
            "/api/report/updateReportInfo",
            post(report_update_info_handler),
        )
        .route("/api/report/noise-triage/{plan_id}", get(nt_status_handler))
        .route(
            "/api/report/noise-triage/{plan_id}/undo",
            post(nt_undo_handler),
        )
        .route(
            "/api/report/noise-triage/{plan_id}/promote",
            post(nt_promote_handler),
        )
        .route(
            "/api/report/noise-triage/{plan_id}/trigger",
            post(nt_trigger_handler),
        )
        .route(
            "/api/report/noise-triage/deliveries/{delivery_id}/redeliver",
            post(nt_redeliver_handler),
        )
        .route(
            "/api/report/noise-triage/settings/{app_id}",
            get(nt_settings_get_handler).post(nt_settings_save_handler),
        )
        .route(
            "/internal/noise-triage/plans/{plan_id}/clusters",
            get(nt_internal_clusters_handler),
        )
        .route(
            "/internal/noise-triage/plans/{plan_id}/cases",
            get(nt_internal_cases_handler),
        )
        .route(
            "/internal/noise-triage/apps/{app_id}/settings",
            get(nt_internal_settings_handler),
        )
        .route(
            "/internal/noise-triage/apps/{app_id}/quota",
            post(nt_internal_quota_handler),
        )
        .route(
            "/internal/noise-triage/apps/{app_id}/verdicts",
            put(nt_internal_verdicts_save_handler),
        )
        .route(
            "/internal/noise-triage/apps/{app_id}/verdicts/query",
            post(nt_internal_verdicts_query_handler),
        )
        .route(
            "/internal/noise-triage/apps/{app_id}/vetoes/query",
            post(nt_internal_vetoes_query_handler),
        )
        .route(
            "/internal/noise-triage/plans/{plan_id}/rules",
            post(nt_internal_rules_add_handler).delete(nt_internal_rules_delete_handler),
        )
        .route(
            "/internal/noise-triage/plans/{plan_id}/recompare",
            get(nt_internal_recompare_get_handler).post(nt_internal_recompare_post_handler),
        )
        .route(
            "/internal/noise-triage/runs/{run_id}",
            get(nt_internal_run_get_handler).put(nt_internal_run_put_handler),
        )
        .route(
            "/api/report/diagnosis/global-settings",
            get(diag_global_settings_get_handler).put(diag_global_settings_put_handler),
        )
        .route(
            "/api/report/diagnosis/settings/{app_id}",
            get(diag_settings_get_handler).post(diag_settings_post_handler),
        )
        .route(
            "/api/report/diagnosis/summaries",
            post(diag_summaries_handler),
        )
        .route(
            "/api/report/diagnosis/softprobe/{app_id}",
            get(diag_softprobe_pending_handler),
        )
        .route(
            "/api/report/diagnosis/history/{app_id}",
            get(diag_history_handler),
        )
        .route(
            "/api/report/diagnosis/history/{app_id}/entry",
            get(diag_history_entry_handler),
        )
        .route("/api/report/diagnosis/{plan_id}", get(diag_status_handler))
        .route(
            "/api/report/diagnosis/{plan_id}/trigger",
            post(diag_trigger_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/report",
            post(diag_generate_report_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/reports/{report_id}/stop",
            post(diag_stop_report_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/stop",
            post(diag_stop_run_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/groups",
            get(diag_finding_groups_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/clusters",
            post(diag_finding_clusters_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/right",
            post(diag_mark_right_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/right/undo",
            post(diag_unmark_right_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/wrong",
            post(diag_mark_wrong_handler),
        )
        .route(
            "/api/report/diagnosis/{plan_id}/runs/{run_id}/findings/{finding_id}/wrong/undo",
            post(diag_unmark_wrong_handler),
        )
        .route(
            "/internal/diagnosis/plans/{plan_id}/cases",
            get(diag_internal_cases_handler),
        )
        .route(
            "/internal/diagnosis/plans/{plan_id}/timeline",
            get(diag_internal_timeline_handler),
        )
        .route(
            "/internal/diagnosis/apps/{app_id}/history",
            get(diag_internal_history_handler),
        )
        .route(
            "/internal/diagnosis/apps/{app_id}/history/{run_id}/{finding_id}",
            get(diag_internal_history_entry_handler),
        )
        .route(
            "/internal/diagnosis/apps/{app_id}/lineage",
            get(diag_internal_lineage_handler),
        )
        .route(
            "/internal/diagnosis/apps/{app_id}/settings",
            get(diag_internal_settings_handler),
        )
        .route(
            "/internal/diagnosis/runs/{run_id}",
            get(diag_internal_run_get_handler).put(diag_internal_run_put_handler),
        )
        .route(
            "/internal/diagnosis/runs/{run_id}/records",
            get(diag_internal_records_get_handler).post(diag_internal_records_post_handler),
        )
        .route(
            "/internal/diagnosis/runs/{run_id}/publication",
            post(diag_internal_publication_handler),
        )
        .route(
            "/internal/diagnosis/reports/{report_id}",
            get(diag_internal_report_get_handler).put(diag_internal_report_put_handler),
        )
        .route(
            "/api/report/ai-cost/policy",
            get(ai_cost_policy_get_handler).put(ai_cost_policy_put_handler),
        )
        .route(
            "/api/report/ai-cost/currency",
            put(ai_cost_currency_put_handler),
        )
        .route(
            "/api/report/ai-cost/apps/{app_id}/policy",
            get(ai_cost_app_policy_get_handler).put(ai_cost_app_policy_put_handler),
        )
        .route(
            "/api/report/ai-cost/app-policies",
            get(ai_cost_app_policies_handler),
        )
        .route("/api/report/ai-cost/changes", get(ai_cost_changes_handler))
        .route(
            "/api/report/ai-cost/overview",
            get(ai_cost_overview_handler),
        )
        .route("/api/report/ai-cost/apps", get(ai_cost_apps_handler))
        .route("/api/report/ai-cost/runs", get(ai_cost_runs_handler))
        .route(
            "/api/report/ai-cost/runs.csv",
            get(ai_cost_runs_csv_handler),
        )
        .route(
            "/api/report/ai-cost/runs/{kind}/{run_id}",
            get(ai_cost_run_get_handler),
        )
        .route(
            "/api/report/ai-cost/runs/{kind}/{run_id}/limit",
            put(ai_cost_run_limit_put_handler),
        )
        .route(
            "/api/report/ai-cost/plans/{plan_id}",
            get(ai_cost_plan_get_handler),
        )
        .route(
            "/api/report/ai-cost/prices",
            get(ai_cost_prices_get_handler)
                .put(ai_cost_prices_put_handler)
                .delete(ai_cost_prices_delete_handler),
        )
        .route(
            "/api/report/ai-cost/prices/reprice",
            post(ai_cost_prices_reprice_handler),
        )
        .route(
            "/api/report/ai-cost/prices/recalculate",
            post(ai_cost_prices_recalc_handler),
        )
        .route(
            "/api/report/ai-cost/requests/{id}/reconcile",
            post(ai_cost_reconcile_handler),
        )
        .route(
            "/internal/ai-cost/admissions",
            post(ai_cost_internal_admit_handler),
        )
        .route(
            "/internal/ai-cost/admissions/open",
            post(ai_cost_internal_open_handler),
        )
        .route(
            "/internal/ai-cost/sessions/{session_id}/settle",
            post(ai_cost_internal_settle_handler),
        )
        .route(
            "/internal/ai-cost/platform-prices",
            put(ai_cost_internal_platform_prices_handler),
        )
        .route(
            "/internal/ai-cost/runs/{kind}/{run_id}",
            get(ai_cost_internal_run_budget_handler),
        )
        .route(
            "/internal/event-subscriptions/{name}",
            put(event_sub_register_handler),
        )
        .route(
            "/internal/event-subscriptions/{name}/claim",
            post(event_sub_claim_handler),
        )
        .route(
            "/internal/event-subscriptions/{name}/deliveries/{delivery_id}/heartbeat",
            post(event_sub_heartbeat_handler),
        )
        .route(
            "/internal/event-subscriptions/{name}/deliveries/{delivery_id}/complete",
            post(event_sub_complete_handler),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GenericReportQuery {
    replay_id: Option<String>,
    app_id: Option<String>,
    span_id: Option<String>,
    trace_id: Option<String>,
    run_id: Option<String>,
    finding_id: Option<String>,
    path: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    plan_id: Option<String>,
    limit: Option<usize>,
}

async fn audit_page_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let page_idx = body.get("pageIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
    let page_size = body
        .get("pageSize")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 200) as usize;
    let rows = repo
        .list_replay_audit_events(bound.workspace_id, "audit_log", None, None, 500)
        .await
        .unwrap_or_default();
    let total = rows.len();
    let logs: Vec<Value> = rows
        .into_iter()
        .skip(page_idx * page_size)
        .take(page_size)
        .map(|r| r.payload)
        .collect();
    envelope_ok(json!({"logs": logs, "total": total}))
}

async fn multiservice_load_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "multiservice", None)
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn multiservice_load_by_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let found = repo
        .get_control_config(bound.workspace_id, &format!("multiservice:{id}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload);
    envelope_ok(found)
}

async fn report_db_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rid = q.replay_id.as_deref().unwrap_or_default();
    let events = repo
        .list_replay_audit_events(bound.workspace_id, "real_call_result", Some(rid), None, 500)
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "replayId": rid,
        "totalDbOperations": events.len(),
        "tables": [],
    }))
}

async fn report_delete_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .update_replay_plan_status(
            bound.workspace_id,
            plan_id.trim(),
            ReplayPlanStatus::Stopped,
        )
        .await;
    envelope_ok(json!({"success": true}))
}

async fn report_large_case_progress_handler(
    _bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    envelope_ok(json!({"planId": plan_id, "items": []}))
}

async fn report_case_ignored_summary_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, plan_item_id, replay_id)): Path<(String, String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "manual_case_ignore", None)
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "planId": plan_id,
        "planItemId": plan_item_id,
        "replayId": replay_id,
        "ignoredCount": rows.len(),
        "items": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
    }))
}

async fn find_compare_result_by_id(
    state: &ArexState,
    workspace_id: WorkspaceId,
    id: &str,
) -> Option<crate::domain::CompareResult> {
    let repo = state.arex_repo()?;
    let all = repo
        .list_compare_results(workspace_id, None, None, 1000)
        .await
        .ok()?;
    all.into_iter().find(|r| r.id == id)
}

async fn report_query_diff_msg_by_id_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Response {
    match find_compare_result_by_id(&state, bound.workspace_id, id.trim()).await {
        Some(found) => envelope_ok(json!({
            "compareResultDetail": {
                "id": found.id,
                "planId": found.plan_id,
                "planItemId": found.item_id,
                "caseId": found.case_id,
                "diffStatus": found.diff_status,
                "diffs": found.diffs,
                "baseMsg": "",
                "testMsg": "",
            },
            "id": found.id,
            "diffs": found.diffs,
        })),
        None => envelope_err(RESPONSE_CODE_PARAM_INVALID, "compareResult not found"),
    }
}

async fn report_recompute_diff_msg_by_id_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Response {
    let found = find_compare_result_by_id(&state, bound.workspace_id, id.trim()).await;
    envelope_ok(found)
}

async fn report_query_full_link_info_handler(
    _bound: BoundWorkspace,
    Path((plan_item_id, trace_id)): Path<(String, String)>,
) -> Response {
    envelope_ok(json!({
        "planItemId": plan_item_id,
        "traceId": trace_id,
        "infoItems": [],
    }))
}

async fn report_query_record_trace_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(trace_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let mut spans =
        crate::otlp_bridge::load_rolling_mockers_for_trace(&state, &bound, trace_id.trim()).await;
    if spans.is_empty() {
        let rows = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    trace_id: Some(trace_id.clone()),
                    limit: 500,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        spans = rows.into_iter().map(|r| r.payload).collect();
    }
    envelope_ok(json!({
        "traceId": trace_id,
        "source": "THELAKE",
        "totalSpanCount": spans.len(),
        "truncated": false,
        "completeness": {"complete": !spans.is_empty(), "missingParents": 0},
        "spans": spans,
    }))
}

async fn report_query_replay_metadata_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(replay_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rid = replay_id.trim();
    let plans = repo
        .list_replay_plans(bound.workspace_id, None, 100)
        .await
        .unwrap_or_default();
    for plan in plans {
        let items = repo
            .list_replay_plan_items(bound.workspace_id, &plan.id)
            .await
            .unwrap_or_default();
        if let Some(found) = items
            .into_iter()
            .find(|i| i.replay_trace_id.as_deref() == Some(rid) || i.id == rid)
        {
            return envelope_ok(json!({
                "replayId": rid,
                "traceId": found.case_id,
                "planId": plan.id,
                "planItemId": found.id,
                "status": "COMPLETED",
                "fullLink": [],
            }));
        }
    }
    envelope_ok(json!({
        "replayId": rid,
        "traceId": rid,
        "status": "COMPLETED",
        "fullLink": [],
    }))
}

async fn report_recompare_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let payload = json!({
        "planId": plan_id,
        "status": "DONE",
        "percent": 100.0,
    });
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("recompare:{plan_id}"),
            "recompare_progress",
            None,
            Some(&plan_id),
            &payload,
        )
        .await;
    envelope_ok(payload)
}

async fn report_recompare_progress_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let found = repo
        .get_control_config(bound.workspace_id, &format!("recompare:{}", plan_id.trim()))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload);
    envelope_ok(found)
}

async fn report_span_detail_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(span_id) = q
        .span_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "no spanId");
    };
    let mut detail =
        crate::otlp_bridge::query_rolling_mocker_by_span_id(&state, &bound, span_id).await;
    if detail.is_none() {
        let rows = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    service_name: q.app_id,
                    trace_id: q.trace_id,
                    limit: 500,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        detail = rows
            .into_iter()
            .find(|r| r.span_id.as_deref() == Some(span_id) || r.id == span_id)
            .map(|r| r.payload);
    }
    envelope_ok(detail)
}

async fn build_diff_clusters_for_plan(
    state: &ArexState,
    workspace_id: WorkspaceId,
    plan_id: &str,
    filter_case_id: Option<&str>,
) -> Vec<Value> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let results = repo
        .list_compare_results(workspace_id, Some(plan_id), filter_case_id, 1000)
        .await
        .unwrap_or_default();
    let mut grouped: BTreeMap<String, Vec<(String, Value, Value)>> = BTreeMap::new();
    for r in results {
        for d in r.diffs {
            grouped
                .entry(d.path)
                .or_default()
                .push((r.case_id.clone(), d.expected, d.actual));
        }
    }
    grouped
        .into_iter()
        .map(|(path, samples)| {
            let cases: BTreeSet<String> = samples.iter().map(|s| s.0.clone()).collect();
            let sample = samples.first().cloned();
            json!({
                "fingerprint": format!("fp:{path}"),
                "path": path,
                "caseCount": cases.len(),
                "caseIds": cases.into_iter().collect::<Vec<_>>(),
                "sampleExpected": sample.as_ref().map(|s| &s.1),
                "sampleActual": sample.as_ref().map(|s| &s.2),
            })
        })
        .collect()
}

async fn report_query_diff_clusters_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let clusters = build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id, None).await;
    envelope_ok(json!({
        "planId": plan_id,
        "totalClusters": clusters.len(),
        "clusters": clusters,
    }))
}

async fn report_query_diff_cluster_detail_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let path_filter = body.get("path").and_then(Value::as_str);
    let clusters = build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id, None).await;
    let detail = clusters
        .into_iter()
        .find(|c| match path_filter {
            Some(pf) => c.get("path").and_then(Value::as_str) == Some(pf),
            None => true,
        })
        .unwrap_or_else(|| json!({"path": path_filter, "caseCount": 0, "caseIds": []}));
    envelope_ok(detail)
}

async fn report_query_case_diff_clusters_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let case_id = body.get("caseId").and_then(Value::as_str);
    let clusters = build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id, case_id).await;
    envelope_ok(json!({"clusters": clusters}))
}

async fn report_mark_case_passed_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let item_id = body
        .get("planItemId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let replay_id = body
        .get("replayId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if plan_id.is_empty() || item_id.is_empty() || replay_id.is_empty() {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "planId, planItemId and replayId are required",
        );
    }
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id)
        .await
        .unwrap_or_default();
    let mut updated = false;
    for mut item in items {
        if item.id == item_id {
            item.status = ReplayItemStatus::Passed;
            item.updated_at = Utc::now();
            updated = repo.upsert_replay_plan_item(&item).await.is_ok();
        }
    }
    envelope_ok(json!({"success": updated}))
}

async fn report_unmark_cases_passed_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let cases = body.get("cases").and_then(Value::as_array);
    let Some(case_list) =
        cases.filter(|c| !plan_id.is_empty() && !c.is_empty() && c.len() <= 20000)
    else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "planId and 1..20000 cases are required",
        );
    };
    let target_item_ids: BTreeSet<String> = case_list
        .iter()
        .filter_map(|c| {
            c.get("planItemId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id)
        .await
        .unwrap_or_default();
    let mut unmarked = 0_usize;
    for mut item in items {
        if target_item_ids.contains(&item.id) {
            item.status = ReplayItemStatus::DiffFailed;
            item.updated_at = Utc::now();
            if repo.upsert_replay_plan_item(&item).await.is_ok() {
                unmarked += 1;
            }
        }
    }
    envelope_ok(json!({"planId": plan_id, "unmarked": unmarked, "status": "DONE"}))
}

async fn report_manual_ignore_field_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cmp_id = body
        .get("compareResultId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let path = body.get("path").and_then(Value::as_str).unwrap_or("$");
    let cfg_id = format!("manual_ignore:{cmp_id}:{path}");
    let remove = body.get("remove").and_then(Value::as_bool).unwrap_or(false);
    if remove {
        let _ = repo
            .delete_control_configs(bound.workspace_id, Some(&cfg_id), None)
            .await;
    } else {
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &cfg_id,
                "manual_case_ignore",
                body.get("appId").and_then(Value::as_str),
                Some(path),
                &body,
            )
            .await;
    }
    envelope_ok(json!({"changed": true, "code": 0}))
}

async fn build_plan_statistic_json(
    state: &ArexState,
    workspace_id: WorkspaceId,
    plan: &crate::domain::ReplayPlan,
) -> Value {
    let Some(repo) = state.arex_repo() else {
        return Value::Null;
    };
    let items = repo
        .list_replay_plan_items(workspace_id, &plan.id)
        .await
        .unwrap_or_default();
    let total = items.len();
    let success = items
        .iter()
        .filter(|i| i.status == ReplayItemStatus::Passed)
        .count();
    let fail = items
        .iter()
        .filter(|i| i.status == ReplayItemStatus::DiffFailed)
        .count();
    let error = items
        .iter()
        .filter(|i| i.status == ReplayItemStatus::Error)
        .count();
    let wait = items
        .iter()
        .filter(|i| {
            matches!(
                i.status,
                ReplayItemStatus::Pending | ReplayItemStatus::Running
            )
        })
        .count();
    let status_code = match plan.status {
        ReplayPlanStatus::Pending => 0,
        ReplayPlanStatus::Running => 1,
        ReplayPlanStatus::Completed | ReplayPlanStatus::Failed => 2,
        ReplayPlanStatus::Stopped => 3,
    };
    json!({
        "id": plan.id,
        "planId": plan.id,
        "appId": plan.service_name.as_str(),
        "planName": plan.config.plan_name,
        "targetEnv": plan.target_endpoint,
        "status": status_code,
        "totalCaseCount": total,
        "successCaseCount": success,
        "failCaseCount": fail,
        "errorCaseCount": error,
        "waitCaseCount": wait,
        "replayStartTime": plan.created_at.timestamp_millis(),
        "replayEndTime": plan.updated_at.timestamp_millis(),
    })
}

async fn build_case_batch_rows(
    state: &ArexState,
    workspace_id: WorkspaceId,
    plan_id: &str,
    items: &[crate::domain::ReplayPlanItem],
) -> Vec<Value> {
    let Some(repo) = state.arex_repo() else {
        return Vec::new();
    };
    let cmp_results = repo
        .list_compare_results(workspace_id, Some(plan_id), None, 2000)
        .await
        .unwrap_or_default();
    let mut cmp_by_item: BTreeMap<String, crate::domain::CompareResult> = BTreeMap::new();
    for c in cmp_results {
        cmp_by_item.insert(c.item_id.clone(), c);
    }

    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let tc_opt = repo
            .get_test_case(workspace_id, &item.case_id)
            .await
            .ok()
            .flatten();
        let op_name = tc_opt
            .as_ref()
            .and_then(|t| t.operation_name.clone())
            .unwrap_or_else(|| "/".to_string());
        let diff_code = match item.status {
            ReplayItemStatus::Passed => 0,
            ReplayItemStatus::DiffFailed => 1,
            ReplayItemStatus::Error => 2,
            ReplayItemStatus::Pending | ReplayItemStatus::Running => 0,
        };
        let replay_id = item
            .replay_trace_id
            .clone()
            .unwrap_or_else(|| item.id.clone());
        let cmp_opt = cmp_by_item.get(&item.id);
        out.push(json!({
            "id": item.id,
            "caseId": item.case_id,
            "recordId": item.case_id,
            "traceId": item.case_id,
            "replayId": replay_id,
            "planId": item.plan_id,
            "planItemId": item.id,
            "operationId": op_name,
            "operationName": op_name,
            "diffResultCode": diff_code,
            "status": item.status,
            "errorMessage": item.error_message,
            "compareResultId": cmp_opt.map(|c| c.id.clone()),
        }));
    }
    out
}

async fn report_query_plan_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc_opt = body
        .get("appId")
        .and_then(Value::as_str)
        .and_then(|s| ServiceName::parse(s).ok());
    let plan_filter = body
        .get("planId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plans = repo
        .list_replay_plans(bound.workspace_id, svc_opt.as_ref(), 100)
        .await
        .unwrap_or_default();
    let mut stat_list = Vec::new();
    for p in plans {
        if let Some(want_pid) = plan_filter {
            if p.id != want_pid {
                continue;
            }
        }
        stat_list.push(build_plan_statistic_json(&state, bound.workspace_id, &p).await);
    }
    envelope_ok(json!({
        "totalCount": stat_list.len(),
        "planStatisticList": stat_list,
    }))
}

async fn report_query_plan_stat_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let plan = repo
        .get_replay_plan(bound.workspace_id, plan_id)
        .await
        .ok()
        .flatten();
    let stat = match plan {
        Some(p) => Some(build_plan_statistic_json(&state, bound.workspace_id, &p).await),
        None => None,
    };
    envelope_ok(json!({"planStatistic": stat}))
}

async fn report_query_plan_daily_stat_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let svc_opt = body
        .get("appId")
        .and_then(Value::as_str)
        .and_then(|s| ServiceName::parse(s).ok());
    let plans = repo
        .list_replay_plans(bound.workspace_id, svc_opt.as_ref(), 100)
        .await
        .unwrap_or_default();
    envelope_ok(json!({"dailyStatistics": [{"totalPlans": plans.len()}]}))
}

async fn report_query_plan_item_stats_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id)
        .await
        .unwrap_or_default();
    let mut item_stats = Vec::with_capacity(items.len());
    for item in &items {
        let tc_opt = repo
            .get_test_case(bound.workspace_id, &item.case_id)
            .await
            .ok()
            .flatten();
        let op_name = tc_opt
            .and_then(|t| t.operation_name)
            .unwrap_or_else(|| "/".to_string());
        let ok_cnt = usize::from(item.status == ReplayItemStatus::Passed);
        let fail_cnt = usize::from(item.status == ReplayItemStatus::DiffFailed);
        let err_cnt = usize::from(item.status == ReplayItemStatus::Error);
        item_stats.push(json!({
            "id": item.id,
            "planItemId": item.id,
            "planId": item.plan_id,
            "operationId": op_name,
            "operationName": op_name,
            "status": 2,
            "totalCaseCount": 1,
            "successCaseCount": ok_cnt,
            "failCaseCount": fail_cnt,
            "errorCaseCount": err_cnt,
        }));
    }
    envelope_ok(json!({"planItemStatisticList": item_stats}))
}

async fn report_query_replay_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let mut plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let plan_item_filter = body
        .get("planItemId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let diff_code_filter = body.get("diffResultCode").and_then(Value::as_i64);

    let mut items = if !plan_id.is_empty() {
        repo.list_replay_plan_items(bound.workspace_id, &plan_id)
            .await
            .unwrap_or_default()
    } else if let Some(iid) = plan_item_filter {
        let plans = repo
            .list_replay_plans(bound.workspace_id, None, 100)
            .await
            .unwrap_or_default();
        let mut found_items = Vec::new();
        for p in plans {
            let p_items = repo
                .list_replay_plan_items(bound.workspace_id, &p.id)
                .await
                .unwrap_or_default();
            if p_items.iter().any(|x| x.id == iid) {
                plan_id = p.id;
                found_items = p_items;
                break;
            }
        }
        found_items
    } else {
        Vec::new()
    };

    if let Some(iid) = plan_item_filter {
        items.retain(|i| i.id == iid);
    }

    let mut rows = build_case_batch_rows(&state, bound.workspace_id, &plan_id, &items).await;
    if let Some(want_dc) = diff_code_filter {
        rows.retain(|r| r.get("diffResultCode").and_then(Value::as_i64) == Some(want_dc));
    }

    envelope_ok(json!({
        "totalCount": rows.len(),
        "replayCaseBatchList": rows,
        "replayCaseList": rows,
        "items": rows,
    }))
}

async fn report_query_plan_fail_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let failed: Vec<_> = repo
        .list_replay_plan_items(bound.workspace_id, plan_id)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|i| i.status != ReplayItemStatus::Passed)
        .collect();
    let rows = build_case_batch_rows(&state, bound.workspace_id, plan_id, &failed).await;
    let mut by_op: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for r in &rows {
        let op = r
            .get("operationId")
            .and_then(Value::as_str)
            .unwrap_or("/")
            .to_string();
        by_op.entry(op).or_default().push(r.clone());
    }
    let info_list: Vec<Value> = by_op
        .into_iter()
        .map(|(op, list)| {
            json!({
                "operationId": op,
                "operationName": op,
                "failCaseList": list,
            })
        })
        .collect();
    envelope_ok(json!({
        "failCaseInfoList": info_list,
        "failCases": rows,
    }))
}

async fn report_query_resp_type_stat_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body.get("planId").and_then(Value::as_str);
    let results = repo
        .list_compare_results(bound.workspace_id, plan_id, None, 500)
        .await
        .unwrap_or_default();
    let matched = results
        .iter()
        .filter(|r| r.diff_status == DiffStatus::Match)
        .count();
    let mismatched = results.len().saturating_sub(matched);
    envelope_ok(json!({"matched": matched, "mismatched": mismatched}))
}

async fn report_query_replay_findings_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let plan_id = body
        .get("planId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let clusters = build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id, None).await;
    envelope_ok(json!({
        "planId": plan_id,
        "status": if clusters.is_empty() { "PASSED" } else { "NEEDS_REVIEW" },
        "clusters": clusters,
    }))
}

async fn report_query_incomplete_cases_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let events = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "invalid_incomplete_record",
            body.get("planId").and_then(Value::as_str),
            None,
            200,
        )
        .await
        .unwrap_or_default();
    envelope_ok(events.into_iter().map(|e| e.payload).collect::<Vec<_>>())
}

async fn report_query_replay_msg_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body.get("planId").and_then(Value::as_str);
    let case_id = body.get("caseId").and_then(Value::as_str);
    let results = repo
        .list_compare_results(bound.workspace_id, plan_id, case_id, 50)
        .await
        .unwrap_or_default();
    envelope_ok(json!({"diffMsgList": results}))
}

async fn report_query_full_link_msg_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let trace_id = body
        .get("recordId")
        .or_else(|| body.get("traceId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                trace_id,
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    envelope_ok(json!({"mockers": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>()}))
}

async fn report_query_replay_trace_view_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let plan_id = body.get("planId").and_then(Value::as_str);
    let trace_id = body
        .get("recordId")
        .or_else(|| body.get("traceId"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut spans = if !trace_id.is_empty() {
        crate::otlp_bridge::load_rolling_mockers_for_trace(&state, &bound, trace_id).await
    } else {
        Vec::new()
    };
    if spans.is_empty() && !trace_id.is_empty() {
        let pinned = repo
            .list_pinned_mockers(
                bound.workspace_id,
                &PinnedMockerQuery {
                    trace_id: Some(trace_id.to_string()),
                    limit: 200,
                    ..Default::default()
                },
            )
            .await
            .unwrap_or_default();
        spans = pinned.into_iter().map(|p| p.payload).collect();
    }
    if spans.is_empty() && !trace_id.is_empty() {
        spans.push(json!({"spanId": trace_id, "traceId": trace_id, "category": "Servlet"}));
    }
    let results = repo
        .list_compare_results(bound.workspace_id, plan_id, Some(trace_id), 50)
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "planId": plan_id,
        "traceId": trace_id,
        "recordTreeStatus": "OK",
        "spans": spans,
        "nodes": results,
    }))
}

async fn report_download_replay_msg_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let results = repo
        .list_compare_results(
            bound.workspace_id,
            body.get("planId").and_then(Value::as_str),
            body.get("caseId").and_then(Value::as_str),
            50,
        )
        .await
        .unwrap_or_default();
    (StatusCode::OK, Json(json!({"items": results}))).into_response()
}

async fn report_count_record_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_opt = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let begin_ms = body.get("beginTime").and_then(Value::as_i64);
    let end_ms = body.get("endTime").and_then(Value::as_i64);
    let rolling_cnt = repo
        .count_rolling_case_index(
            bound.workspace_id,
            &RollingCaseQuery {
                service_name: app_opt.clone(),
                begin_time: begin_ms,
                end_time: end_ms,
                ..Default::default()
            },
        )
        .await
        .unwrap_or(0) as usize;
    let pinned_cnt = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: app_opt,
                begin_time: begin_ms,
                end_time: end_ms,
                limit: 5000,
                ..Default::default()
            },
        )
        .await
        .map(|r| r.len())
        .unwrap_or(0);
    let total = rolling_cnt + pinned_cnt;
    envelope_ok(json!({
        "recordedCaseCount": total,
        "count": total,
    }))
}

async fn report_agg_count_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_str = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let begin_ms = body.get("beginTime").and_then(Value::as_i64);
    let end_ms = body.get("endTime").and_then(Value::as_i64);

    let mut by_op: BTreeMap<String, (String, usize)> = BTreeMap::new();
    if !app_str.is_empty() {
        if let Ok(rolling_ops) = repo
            .count_rolling_ops(bound.workspace_id, app_str, begin_ms, end_ms)
            .await
        {
            for (cat, op, cnt) in rolling_ops {
                let slot = by_op.entry(op).or_insert((cat, 0));
                slot.1 += cnt as usize;
            }
        }
    }
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: if app_str.is_empty() {
                    None
                } else {
                    Some(app_str.to_string())
                },
                begin_time: begin_ms,
                end_time: end_ms,
                limit: 5000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    for r in rows {
        if crate::mocker::lookup_mock_category(&r.category).is_some_and(|c| c.entry_point) {
            let slot = by_op.entry(r.operation_name).or_insert((r.category, 0));
            slot.1 += 1;
        }
    }

    let op_list: Vec<Value> = by_op
        .iter()
        .map(|(op, (cat, cnt))| {
            json!({
                "id": op,
                "operationName": op,
                "operationType": cat,
                "operationTypes": [cat],
                "recordedCaseCount": cnt,
            })
        })
        .collect();
    envelope_ok(json!({
        "operationList": op_list,
    }))
}

async fn report_list_record_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(op_type) = body
        .get("operationType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "no operationType");
    };
    let app_opt = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let op_name = body
        .get("operationName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let begin_ms = body.get("beginTime").and_then(Value::as_i64);
    let end_ms = body.get("endTime").and_then(Value::as_i64);
    let page_size = body
        .get("pageSize")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 500) as usize;
    let page_idx = body.get("pageIndex").and_then(Value::as_u64).unwrap_or(1) as usize;
    let offset = if page_idx <= 1 {
        0
    } else {
        (page_idx - 1) * page_size
    };

    let rq = RollingCaseQuery {
        service_name: app_opt.clone(),
        category: Some(op_type.to_string()),
        operation_name: op_name.clone(),
        begin_time: begin_ms,
        end_time: end_ms,
        limit: page_size,
        offset,
        ..Default::default()
    };
    let rolling_total = repo
        .count_rolling_case_index(bound.workspace_id, &rq)
        .await
        .unwrap_or(0) as usize;
    let mut record_list: Vec<Value> = Vec::new();

    if rolling_total > 0 {
        let rows = repo
            .list_rolling_case_index(bound.workspace_id, &rq)
            .await
            .unwrap_or_default();
        for r in rows {
            record_list.push(json!({
                "traceId": r.trace_id,
                "recordId": r.record_id,
                "createTime": r.creation_time,
                "creationTime": r.creation_time,
                "operationType": r.category,
                "operationName": r.operation_name,
                "entrySpanId": r.span_id,
            }));
        }
        return envelope_ok(json!({
            "recordList": record_list,
            "totalCount": rolling_total,
        }));
    }

    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: app_opt,
                category: Some(op_type.to_string()),
                operation_name: op_name,
                begin_time: begin_ms,
                end_time: end_ms,
                limit: 500,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let total = rows.len();
    for r in rows.into_iter().skip(offset).take(page_size) {
        record_list.push(json!({
            "traceId": r.trace_id,
            "recordId": r.id,
            "createTime": r.creation_time,
            "creationTime": r.creation_time,
            "operationType": r.category,
            "operationName": r.operation_name,
            "entrySpanId": r.span_id,
        }));
    }
    envelope_ok(json!({
        "recordList": record_list,
        "totalCount": total,
    }))
}

async fn report_list_record_versions_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_id = body
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if app_id.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "no appId");
    }
    let cats: Vec<String> = body
        .get("categories")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if cats.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "no categories");
    }
    let (Some(begin_ms), Some(end_ms)) = (
        body.get("beginTime").and_then(Value::as_i64),
        body.get("endTime").and_then(Value::as_i64),
    ) else {
        return envelope_err(
            RESPONSE_CODE_PARAM_INVALID,
            "beginTime and endTime are both required",
        );
    };

    let rolling_vers = repo
        .list_rolling_versions(bound.workspace_id, app_id, &cats, begin_ms, end_ms)
        .await
        .unwrap_or_default();
    let mut versions = Vec::new();
    let mut unknown_cnt = 0_i64;
    for (ver, cnt) in rolling_vers {
        if ver.trim().is_empty() {
            unknown_cnt += cnt;
        } else {
            versions.push(json!({"version": ver, "count": cnt}));
        }
    }
    if versions.is_empty() && unknown_cnt == 0 {
        let instances = repo
            .list_agent_instances(bound.workspace_id, app_id)
            .await
            .unwrap_or_default();
        for i in instances {
            if let Some(v) = i.agent_version {
                versions.push(json!({"version": v, "count": 1}));
            }
        }
    }
    envelope_ok(json!({
        "countsAvailable": true,
        "versions": versions,
        "unknownVersionCount": unknown_cnt,
    }))
}

async fn report_record_rate_buckets_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let app_opt = body
        .get("appId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let begin_ms = body.get("beginTime").and_then(Value::as_i64);
    let end_ms = body.get("endTime").and_then(Value::as_i64);
    let cnt = repo
        .count_rolling_case_index(
            bound.workspace_id,
            &RollingCaseQuery {
                service_name: app_opt,
                begin_time: begin_ms,
                end_time: end_ms,
                ..Default::default()
            },
        )
        .await
        .unwrap_or(0);
    let ts = begin_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
    envelope_ok(json!({
        "buckets": [{"timestamp": ts, "count": cnt}],
    }))
}

async fn report_recorded_deps_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: body
                    .get("appId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                limit: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let mut deps: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for r in rows {
        if !r.category.eq_ignore_ascii_case("Servlet") {
            deps.entry(r.category).or_default().insert(r.operation_name);
        }
    }
    envelope_ok(deps)
}

async fn report_query_recorded_ops_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_pinned_mockers(
            bound.workspace_id,
            &PinnedMockerQuery {
                service_name: body
                    .get("appId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                limit: 1000,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_default();
    let ops: BTreeSet<String> = rows.into_iter().map(|r| r.operation_name).collect();
    envelope_ok(ops.into_iter().collect::<Vec<_>>())
}

async fn report_init_handler(_bound: BoundWorkspace, Json(_body): Json<Value>) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn report_update_info_handler(_bound: BoundWorkspace, Json(_body): Json<Value>) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn report_push_replay_status_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(json!({"updateSuccess": true}))
}

async fn report_analyze_compare_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn report_recalculate_handler(
    _bound: BoundWorkspace,
    Query(q): Query<GenericReportQuery>,
    body: axum::body::Bytes,
) -> Response {
    let body_json = serde_json::from_slice::<Value>(&body).ok();
    let pid = q
        .plan_id
        .as_deref()
        .or_else(|| {
            body_json
                .as_ref()
                .and_then(|b| b.get("planId").and_then(Value::as_str))
        })
        .map(str::trim)
        .unwrap_or_default();
    if pid.is_empty() {
        return envelope_err(RESPONSE_CODE_PARAM_INVALID, "planId is required");
    }
    envelope_ok(json!({
        "planId": pid,
        "invalidCaseTotal": 0,
        "compareResultsRemoved": 0,
        "success": true,
    }))
}

async fn report_feedback_scene_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn report_query_invalid_case_summary_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let events = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "invalid_case",
            body.get("planId").and_then(Value::as_str),
            None,
            100,
        )
        .await
        .unwrap_or_default();
    envelope_ok(events.into_iter().map(|e| e.payload).collect::<Vec<_>>())
}

async fn report_query_log_entity_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let events = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "local_replay_log",
            body.get("planId").and_then(Value::as_str),
            None,
            100,
        )
        .await
        .unwrap_or_default();
    envelope_ok(events.into_iter().map(|e| e.payload).collect::<Vec<_>>())
}

async fn report_remove_error_msg_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(true)
}

async fn report_remove_records_scenes_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn report_delete_item_stats_handler(
    _bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    envelope_ok(json!({"success": true}))
}

async fn publish_workspace_cloud_event(
    state: &ArexState,
    workspace_id: WorkspaceId,
    event_type: &str,
    data: Value,
) -> String {
    let event_id = format!("evt-{}", Uuid::new_v4().simple());
    let cloud_event = json!({
        "specversion": "1.0",
        "id": event_id,
        "type": event_type,
        "source": "softprobe-server",
        "time": Utc::now().to_rfc3339(),
        "data": data,
    });

    let Some(repo) = state.arex_repo() else {
        return event_id;
    };
    let subs = repo
        .list_control_configs(workspace_id, "event_subscription", None)
        .await
        .unwrap_or_default();
    for sub in subs {
        let delivery_mode = sub
            .payload
            .get("delivery")
            .and_then(Value::as_str)
            .unwrap_or("PUSH");
        let types_match = sub
            .payload
            .get("eventTypes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.is_empty()
                    || arr
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|t| t == "*" || t == event_type)
            })
            .unwrap_or(true);
        if !types_match {
            continue;
        }
        let sub_name = sub.item_key.unwrap_or_else(|| "default".to_string());
        let delivery_id = format!("deliv-{}", Uuid::new_v4().simple());
        if delivery_mode == "PUSH" {
            if let Some(url) = sub.payload.get("callbackUrl").and_then(Value::as_str) {
                let _ = state.http_client.post(url).json(&cloud_event).send().await;
            }
        } else {
            let item = json!({
                "deliveryId": delivery_id,
                "subscription": sub_name,
                "seq": 0,
                "leaseUntil": 0,
                "status": "PENDING",
                "event": cloud_event,
            });
            let _ = repo
                .upsert_control_config(
                    workspace_id,
                    &format!("event_delivery:{sub_name}:{delivery_id}"),
                    "event_delivery",
                    Some(&sub_name),
                    Some(&delivery_id),
                    &item,
                )
                .await;
        }
    }
    event_id
}

async fn event_sub_register_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(name): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let sub_name = name.trim();
    if sub_name.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "subscription name is required"})),
        )
            .into_response();
    }
    let delivery = body
        .get("delivery")
        .and_then(Value::as_str)
        .unwrap_or("PUSH")
        .to_ascii_uppercase();
    if delivery != "PUSH" && delivery != "PULL" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "delivery must be PUSH or PULL"})),
        )
            .into_response();
    }
    let callback_url = body
        .get("callbackUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if delivery == "PUSH" {
        let Some(url) = callback_url else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "callbackUrl is required for PUSH subscriptions"})),
            )
                .into_response();
        };
        if let Err(msg) = validate_target_endpoint(url, state.auth_config.allow_private_targets) {
            return (StatusCode::BAD_REQUEST, Json(json!({"error": msg}))).into_response();
        }
    }
    let event_types = body.get("eventTypes").cloned().unwrap_or_else(|| json!([]));
    let view = json!({
        "name": sub_name,
        "delivery": delivery,
        "callbackUrl": callback_url,
        "eventTypes": event_types,
        "enabled": true,
    });
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("event_sub:{sub_name}"),
            "event_subscription",
            Some(sub_name),
            Some(sub_name),
            &view,
        )
        .await;
    (StatusCode::OK, Json(view)).into_response()
}

async fn event_sub_claim_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(name): Path<String>,
    body: Option<Json<Value>>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let sub_name = name.trim();
    let Some(sub) = repo
        .get_control_config(bound.workspace_id, &format!("event_sub:{sub_name}"))
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "subscription not found"})),
        )
            .into_response();
    };
    if sub.payload.get("delivery").and_then(Value::as_str) != Some("PULL") {
        return (
            StatusCode::CONFLICT,
            Json(json!({"error": "cannot claim from PUSH subscription"})),
        )
            .into_response();
    }
    let max = body
        .as_ref()
        .and_then(|b| b.get("max").and_then(Value::as_u64))
        .unwrap_or(1)
        .clamp(1, 50) as usize;
    let now_ms = Utc::now().timestamp_millis();
    let lease_until = now_ms + 60_000;

    let rows = repo
        .list_control_configs(bound.workspace_id, "event_delivery", Some(sub_name))
        .await
        .unwrap_or_default();
    let mut deliveries = Vec::new();
    for r in rows {
        if deliveries.len() >= max {
            break;
        }
        let st = r
            .payload
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("PENDING");
        let cur_lease = r
            .payload
            .get("leaseUntil")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if st == "DELIVERED" || cur_lease > now_ms {
            continue;
        }
        let next_seq = r.payload.get("seq").and_then(Value::as_i64).unwrap_or(0) + 1;
        let deliv_id = r
            .payload
            .get("deliveryId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let ev = r.payload.get("event").cloned().unwrap_or(Value::Null);
        let updated = json!({
            "deliveryId": deliv_id,
            "subscription": sub_name,
            "seq": next_seq,
            "leaseUntil": lease_until,
            "status": "LEASED",
            "event": ev,
        });
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &r.id,
                "event_delivery",
                Some(sub_name),
                Some(&deliv_id),
                &updated,
            )
            .await;
        deliveries.push(json!({
            "deliveryId": deliv_id,
            "seq": next_seq,
            "leaseUntil": lease_until,
            "event": ev,
        }));
    }
    (StatusCode::OK, Json(json!({"deliveries": deliveries}))).into_response()
}

async fn event_sub_heartbeat_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((name, delivery_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let Some(seq) = body.get("seq").and_then(Value::as_i64) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "seq is required"})),
        )
            .into_response();
    };
    let cfg_id = format!("event_delivery:{}:{}", name.trim(), delivery_id.trim());
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return (StatusCode::CONFLICT, Json(json!({"error": "STALE"}))).into_response();
    };
    if existing.payload.get("seq").and_then(Value::as_i64) != Some(seq) {
        return (StatusCode::CONFLICT, Json(json!({"error": "STALE"}))).into_response();
    }
    let lease_until = Utc::now().timestamp_millis() + 60_000;
    let mut updated = existing.payload;
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("leaseUntil".to_string(), json!(lease_until));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "event_delivery",
            Some(name.trim()),
            Some(delivery_id.trim()),
            &updated,
        )
        .await;
    (StatusCode::OK, Json(json!({"leaseUntil": lease_until}))).into_response()
}

async fn event_sub_complete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((name, delivery_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let (Some(seq), Some(status_code)) = (
        body.get("seq").and_then(Value::as_i64),
        body.get("statusCode").and_then(Value::as_i64),
    ) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "seq and statusCode are required"})),
        )
            .into_response();
    };
    let cfg_id = format!("event_delivery:{}:{}", name.trim(), delivery_id.trim());
    let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    else {
        return (StatusCode::CONFLICT, Json(json!({"error": "STALE"}))).into_response();
    };
    if existing.payload.get("seq").and_then(Value::as_i64) != Some(seq) {
        return (StatusCode::CONFLICT, Json(json!({"error": "STALE"}))).into_response();
    }
    let outcome = if (200..300).contains(&status_code) {
        "DELIVERED"
    } else {
        "RETRY"
    };
    let mut updated = existing.payload;
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("status".to_string(), json!(outcome));
        obj.insert("leaseUntil".to_string(), json!(0));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "event_delivery",
            Some(name.trim()),
            Some(delivery_id.trim()),
            &updated,
        )
        .await;
    (StatusCode::OK, Json(json!({"outcome": outcome}))).into_response()
}

async fn nt_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rules = repo
        .list_control_configs(bound.workspace_id, "nt_plan_rule", Some(plan_id.trim()))
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "planId": plan_id,
        "status": "READY",
        "rules": rules.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
    }))
}

async fn nt_undo_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("nt_veto:{plan_id}:{fp}"),
            "nt_veto",
            None,
            Some(fp),
            &body,
        )
        .await;
    envelope_ok(json!({"undone": true, "fingerprint": fp}))
}

async fn nt_promote_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("nt_promoted:{plan_id}:{fp}"),
            "nt_promoted",
            None,
            Some(fp),
            &body,
        )
        .await;
    envelope_ok(json!({"promoted": true, "fingerprint": fp}))
}

async fn nt_trigger_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let event_id = publish_workspace_cloud_event(
        &state,
        bound.workspace_id,
        "noise_triage.requested",
        json!({"planId": plan_id}),
    )
    .await;
    envelope_ok(json!({"eventId": event_id}))
}

async fn nt_redeliver_handler(_bound: BoundWorkspace, Path(delivery_id): Path<String>) -> Response {
    envelope_ok(json!({"deliveryId": delivery_id, "redelivered": true}))
}

async fn nt_settings_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(
            bound.workspace_id,
            &format!("nt_settings:{}", app_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(
            || json!({"appId": app_id, "autoTriageEnabled": false, "dailyRunLimit": 10}),
        );
    envelope_ok(p)
}

async fn nt_settings_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("appId".to_string(), json!(app_id));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("nt_settings:{}", app_id.trim()),
            "nt_settings",
            Some(app_id.trim()),
            Some(app_id.trim()),
            &body,
        )
        .await;
    envelope_ok(body)
}

async fn nt_internal_clusters_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let clusters =
        build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id.trim(), None).await;
    (StatusCode::OK, Json(json!({"clusters": clusters}))).into_response()
}

async fn nt_internal_cases_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id.trim())
        .await
        .unwrap_or_default();
    (StatusCode::OK, Json(json!({"cases": items}))).into_response()
}

async fn nt_internal_settings_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(
            bound.workspace_id,
            &format!("nt_settings:{}", app_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(
            || json!({"appId": app_id, "autoTriageEnabled": false, "dailyRunLimit": 10}),
        );
    (StatusCode::OK, Json(p)).into_response()
}

async fn nt_internal_quota_handler(
    _bound: BoundWorkspace,
    Path(_app_id): Path<String>,
    Json(_body): Json<Value>,
) -> Response {
    (StatusCode::OK, Json(json!({"result": "ALLOWED"}))).into_response()
}

async fn nt_internal_verdicts_save_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let verdicts = body
        .get("verdicts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let count = verdicts.len();
    for v in verdicts {
        let fp = v.get("fingerprint").and_then(Value::as_str).unwrap_or("fp");
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &format!("nt_verdict:{}:{fp}", app_id.trim()),
                "nt_verdict",
                Some(app_id.trim()),
                Some(fp),
                &v,
            )
            .await;
    }
    (StatusCode::OK, Json(json!({"saved": count}))).into_response()
}

async fn nt_internal_verdicts_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(_body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "nt_verdict", Some(app_id.trim()))
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({"verdicts": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>()})),
    )
        .into_response()
}

async fn nt_internal_vetoes_query_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(_app_id): Path<String>,
    Json(_body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "nt_veto", None)
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({"vetoed": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>()})),
    )
        .into_response()
}

async fn nt_internal_rules_add_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rules = body
        .get("rules")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let added = rules.len();
    for r in rules {
        let p = r.get("path").and_then(Value::as_str).unwrap_or("$");
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &format!("nt_rule:{}:{p}", plan_id.trim()),
                "nt_plan_rule",
                Some(plan_id.trim()),
                Some(p),
                &r,
            )
            .await;
    }
    (StatusCode::OK, Json(json!({"added": added}))).into_response()
}

async fn nt_internal_rules_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = q.path.as_deref().unwrap_or("$");
    let deleted = repo
        .delete_control_configs(
            bound.workspace_id,
            Some(&format!("nt_rule:{}:{p}", plan_id.trim())),
            None,
        )
        .await
        .unwrap_or(0);
    (StatusCode::OK, Json(json!({"removed": deleted > 0}))).into_response()
}

async fn nt_internal_recompare_post_handler(
    _bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    (
        StatusCode::OK,
        Json(json!({"planId": plan_id, "status": "DONE"})),
    )
        .into_response()
}

async fn nt_internal_recompare_get_handler(
    _bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    (
        StatusCode::OK,
        Json(json!({"planId": plan_id, "status": "DONE", "percent": 100.0})),
    )
        .into_response()
}

async fn nt_internal_run_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match repo
        .get_control_config(bound.workspace_id, &format!("nt_run:{}", run_id.trim()))
        .await
        .ok()
        .flatten()
    {
        Some(r) => (StatusCode::OK, Json(r.payload)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "run not found"})),
        )
            .into_response(),
    }
}

async fn nt_internal_run_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(run_id));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("nt_run:{}", run_id.trim()),
            "nt_run",
            body.get("appId").and_then(Value::as_str),
            Some(run_id.trim()),
            &body,
        )
        .await;
    (StatusCode::OK, Json(body)).into_response()
}

async fn diag_global_settings_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(bound.workspace_id, "diag:global_settings")
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"maxConcurrentPlans": 4, "runLimitMinutes": 30}));
    envelope_ok(p)
}

async fn diag_global_settings_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            "diag:global_settings",
            "diag_global_settings",
            None,
            Some("global"),
            &body,
        )
        .await;
    envelope_ok(body)
}

async fn diag_settings_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(
            bound.workspace_id,
            &format!("diag_settings:{}", app_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app_id, "autoForCi": false, "dailyRunLimit": 10}));
    envelope_ok(p)
}

async fn diag_settings_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("appId".to_string(), json!(app_id));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_settings:{}", app_id.trim()),
            "diag_settings",
            Some(app_id.trim()),
            Some(app_id.trim()),
            &body,
        )
        .await;
    envelope_ok(body)
}

async fn diag_summaries_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let runs = repo
        .list_control_configs(bound.workspace_id, "diag_run", None)
        .await
        .unwrap_or_default();
    let requested: BTreeSet<String> = body
        .get("planIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let summaries: Vec<Value> = runs
        .into_iter()
        .map(|r| r.payload)
        .filter(|p| {
            p.get("planId")
                .and_then(Value::as_str)
                .map(|pid| requested.contains(pid))
                .unwrap_or(false)
        })
        .collect();
    envelope_ok(summaries)
}

async fn diag_softprobe_pending_handler(
    _bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    envelope_ok(json!({"appId": app_id, "items": []}))
}

async fn diag_history_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let runs = repo
        .list_control_configs(bound.workspace_id, "diag_run", Some(app_id.trim()))
        .await
        .unwrap_or_default();
    envelope_ok(runs.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn diag_history_entry_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let run_id = q.run_id.as_deref().unwrap_or_default();
    let found = repo
        .get_control_config(bound.workspace_id, &format!("diag_run:{run_id}"))
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app_id, "runId": run_id, "findingId": q.finding_id}));
    envelope_ok(found)
}

async fn diag_status_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let runs = repo
        .list_control_configs(bound.workspace_id, "diag_run", None)
        .await
        .unwrap_or_default();
    let matching: Vec<Value> = runs
        .into_iter()
        .map(|r| r.payload)
        .filter(|p| p.get("planId").and_then(Value::as_str) == Some(plan_id.as_str()))
        .collect();
    envelope_ok(json!({"planId": plan_id, "runs": matching}))
}

async fn diag_trigger_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let run_id = format!("drun-{}", Uuid::new_v4().simple());
    let payload = json!({"id": run_id, "planId": plan_id, "status": "QUEUED"});
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_run:{run_id}"),
            "diag_run",
            None,
            Some(&run_id),
            &payload,
        )
        .await;
    let _ = publish_workspace_cloud_event(
        &state,
        bound.workspace_id,
        "diagnosis.requested",
        json!({"planId": plan_id, "runId": run_id}),
    )
    .await;
    envelope_ok(payload)
}

async fn diag_generate_report_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let report_id = format!("drep-{}", Uuid::new_v4().simple());
    let payload = json!({"id": report_id, "planId": plan_id, "status": "QUEUED"});
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_report:{report_id}"),
            "diag_report",
            None,
            Some(&report_id),
            &payload,
        )
        .await;
    envelope_ok(payload)
}

async fn diag_stop_report_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, report_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_report:{}", report_id.trim()),
            "diag_report",
            None,
            Some(report_id.trim()),
            &json!({"id": report_id, "planId": plan_id, "status": "STOPPED"}),
        )
        .await;
    envelope_ok(json!({"stopped": true}))
}

async fn diag_stop_run_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, run_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("diag_run:{}", run_id.trim());
    let mut payload = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"id": run_id, "planId": plan_id}));
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("status".to_string(), json!("STOPPED"));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "diag_run",
            payload.get("appId").and_then(Value::as_str),
            Some(run_id.trim()),
            &payload,
        )
        .await;
    envelope_ok(payload)
}

async fn diag_finding_groups_handler(
    _bound: BoundWorkspace,
    Path((plan_id, run_id, finding_id)): Path<(String, String, String)>,
) -> Response {
    envelope_ok(json!({
        "planId": plan_id,
        "runId": run_id,
        "findingId": finding_id,
        "groups": [],
    }))
}

async fn diag_finding_clusters_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, _run_id, _finding_id)): Path<(String, String, String)>,
) -> Response {
    let clusters =
        build_diff_clusters_for_plan(&state, bound.workspace_id, plan_id.trim(), None).await;
    envelope_ok(json!({"clusters": clusters}))
}

async fn save_finding_mark(
    state: &ArexState,
    bound: &BoundWorkspace,
    plan_id: &str,
    run_id: &str,
    finding_id: &str,
    mark: Option<&str>,
    reason: Option<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("diag_mark:{run_id}:{finding_id}");
    match mark {
        Some(m) => {
            let p = json!({
                "planId": plan_id,
                "runId": run_id,
                "findingId": finding_id,
                "mark": m,
                "reason": reason,
            });
            let _ = repo
                .upsert_control_config(
                    bound.workspace_id,
                    &cfg_id,
                    "diag_finding_mark",
                    None,
                    Some(finding_id),
                    &p,
                )
                .await;
            envelope_ok(p)
        }
        None => {
            let _ = repo
                .delete_control_configs(bound.workspace_id, Some(&cfg_id), None)
                .await;
            envelope_ok(Value::Null)
        }
    }
}

async fn diag_mark_wrong_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, run_id, finding_id)): Path<(String, String, String)>,
    body: Option<Json<Value>>,
) -> Response {
    let reason = body.and_then(|b| b.get("reason").and_then(Value::as_str).map(str::to_string));
    save_finding_mark(
        &state,
        &bound,
        &plan_id,
        &run_id,
        &finding_id,
        Some("WRONG"),
        reason,
    )
    .await
}

async fn diag_unmark_wrong_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, run_id, finding_id)): Path<(String, String, String)>,
) -> Response {
    save_finding_mark(&state, &bound, &plan_id, &run_id, &finding_id, None, None).await
}

async fn diag_mark_right_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, run_id, finding_id)): Path<(String, String, String)>,
    body: Option<Json<Value>>,
) -> Response {
    let reason = body.and_then(|b| b.get("reason").and_then(Value::as_str).map(str::to_string));
    save_finding_mark(
        &state,
        &bound,
        &plan_id,
        &run_id,
        &finding_id,
        Some("RIGHT"),
        reason,
    )
    .await
}

async fn diag_unmark_right_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((plan_id, run_id, finding_id)): Path<(String, String, String)>,
) -> Response {
    save_finding_mark(&state, &bound, &plan_id, &run_id, &finding_id, None, None).await
}

async fn diag_internal_cases_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id.trim())
        .await
        .unwrap_or_default();
    (StatusCode::OK, Json(json!({"cases": items}))).into_response()
}

async fn diag_internal_timeline_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let items = repo
        .list_replay_plan_items(bound.workspace_id, plan_id.trim())
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({"planId": plan_id, "entries": items})),
    )
        .into_response()
}

async fn diag_internal_history_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let runs = repo
        .list_control_configs(bound.workspace_id, "diag_run", Some(app_id.trim()))
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({"items": runs.into_iter().map(|r| r.payload).collect::<Vec<_>>(), "nextCursor": Value::Null})),
    )
        .into_response()
}

async fn diag_internal_history_entry_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((_app_id, run_id, finding_id)): Path<(String, String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match repo
        .get_control_config(bound.workspace_id, &format!("diag_run:{}", run_id.trim()))
        .await
        .ok()
        .flatten()
    {
        Some(r) => (
            StatusCode::OK,
            Json(json!({"runId": run_id, "findingId": finding_id, "run": r.payload})),
        )
            .into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "history entry not found"})),
        )
            .into_response(),
    }
}

async fn diag_internal_lineage_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let marks = repo
        .list_control_configs(bound.workspace_id, "diag_finding_mark", None)
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({"appId": app_id, "wrongFindings": marks.into_iter().map(|m| m.payload).collect::<Vec<_>>()})),
    )
        .into_response()
}

async fn diag_internal_settings_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(
            bound.workspace_id,
            &format!("diag_settings:{}", app_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({"appId": app_id, "autoForCi": false}));
    (StatusCode::OK, Json(p)).into_response()
}

async fn diag_internal_run_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match repo
        .get_control_config(bound.workspace_id, &format!("diag_run:{}", run_id.trim()))
        .await
        .ok()
        .flatten()
    {
        Some(r) => (StatusCode::OK, Json(r.payload)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "run not found"})),
        )
            .into_response(),
    }
}

async fn diag_internal_run_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(run_id));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_run:{}", run_id.trim()),
            "diag_run",
            body.get("appId").and_then(Value::as_str),
            Some(run_id.trim()),
            &body,
        )
        .await;
    (StatusCode::OK, Json(body)).into_response()
}

async fn diag_internal_records_post_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let id = format!("drec:{}:{}", run_id.trim(), Uuid::new_v4().simple());
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &id,
            "diagnosis_record",
            None,
            Some(run_id.trim()),
            None,
            &body,
        )
        .await;
    (StatusCode::OK, Json(json!({"record": body}))).into_response()
}

async fn diag_internal_records_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "diagnosis_record",
            Some(run_id.trim()),
            None,
            500,
        )
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({
            "records": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
            "nextCursor": Value::Null,
        })),
    )
        .into_response()
}

async fn diag_internal_publication_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(run_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("diag_pub:{}", run_id.trim());
    if repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
        .is_some()
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({"reason": "ALREADY_PUBLISHED"})),
        )
            .into_response();
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "diag_publication",
            None,
            Some(run_id.trim()),
            &body,
        )
        .await;
    (StatusCode::OK, Json(body)).into_response()
}

async fn diag_internal_report_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(report_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match repo
        .get_control_config(
            bound.workspace_id,
            &format!("diag_report:{}", report_id.trim()),
        )
        .await
        .ok()
        .flatten()
    {
        Some(r) => (StatusCode::OK, Json(r.payload)).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn diag_internal_report_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(report_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".to_string(), json!(report_id));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("diag_report:{}", report_id.trim()),
            "diag_report",
            body.get("appId").and_then(Value::as_str),
            Some(report_id.trim()),
            &body,
        )
        .await;
    (StatusCode::OK, Json(body)).into_response()
}

async fn ai_cost_policy_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(bound.workspace_id, "ai_cost:policy")
        .await
        .ok()
        .flatten()
        .map(|r| {
            let mut v = r.payload;
            if let Some(obj) = v.as_object_mut() {
                obj.entry("version".to_string()).or_insert_with(|| json!(r.version));
            }
            v
        })
        .unwrap_or_else(|| {
            json!({"version": 0, "currency": "USD", "monthlyLimitUsd": 500.0, "perRunLimitUsd": 10.0})
        });
    envelope_ok(p)
}

async fn ai_cost_policy_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            "ai_cost:policy",
            "ai_cost_policy",
            None,
            Some("global"),
            &body,
        )
        .await;
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &format!("aicost_chg:{}", Uuid::new_v4().simple()),
            "ai_cost_change",
            None,
            None,
            None,
            &body,
        )
        .await;
    envelope_ok(json!({"outcome": "SAVED", "policy": body}))
}

async fn ai_cost_currency_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let mut cur = repo
        .get_control_config(bound.workspace_id, "ai_cost:policy")
        .await
        .ok()
        .flatten()
        .map(|r| r.payload)
        .unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(c)) = (cur.as_object_mut(), body.get("currency")) {
        dst.insert("currency".to_string(), c.clone());
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            "ai_cost:policy",
            "ai_cost_policy",
            None,
            Some("global"),
            &cur,
        )
        .await;
    envelope_ok(json!({"outcome": "SAVED", "policy": cur}))
}

async fn ai_cost_app_policy_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(app_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let p = repo
        .get_control_config(
            bound.workspace_id,
            &format!("ai_cost_app:{}", app_id.trim()),
        )
        .await
        .ok()
        .flatten()
        .map(|r| {
            let mut v = r.payload;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("version".to_string(), json!(r.version));
            }
            v
        })
        .unwrap_or_else(|| json!({"appId": app_id, "version": 0, "monthlyLimitUsd": 100.0}));
    envelope_ok(p)
}

async fn ai_cost_app_policy_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    if let Some(hdr_app) = headers.get("appId").and_then(|v| v.to_str().ok()) {
        if hdr_app.trim() != app_id.trim() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "appId header must match path appId"})),
            )
                .into_response();
        }
    }
    let cfg_id = format!("ai_cost_app:{}", app_id.trim());
    let existing = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten();
    let current_ver = existing.as_ref().map(|r| r.version).unwrap_or(0);
    if let Some(req_ver) = body.get("version").and_then(Value::as_i64) {
        if req_ver != current_ver {
            let current_pol = existing
                .map(|r| {
                    let mut v = r.payload;
                    if let Some(o) = v.as_object_mut() {
                        o.insert("version".to_string(), json!(r.version));
                    }
                    v
                })
                .unwrap_or_else(|| json!({"appId": app_id, "version": 0}));
            return envelope_ok(json!({
                "outcome": "VERSION_CONFLICT",
                "policy": current_pol,
            }));
        }
    }

    let next_ver = current_ver + 1;
    if let Some(obj) = body.as_object_mut() {
        obj.insert("appId".to_string(), json!(app_id));
        obj.insert("version".to_string(), json!(next_ver));
    }
    let saved = repo
        .upsert_control_config(
            bound.workspace_id,
            &cfg_id,
            "ai_cost_app_policy",
            Some(app_id.trim()),
            Some(app_id.trim()),
            &body,
        )
        .await
        .ok();
    let mut out_pol = saved
        .as_ref()
        .map(|r| r.payload.clone())
        .unwrap_or(body.clone());
    let out_ver = saved.as_ref().map(|r| r.version).unwrap_or(next_ver);
    if let Some(obj) = out_pol.as_object_mut() {
        obj.insert("version".to_string(), json!(out_ver));
    }
    let _ = repo
        .insert_replay_audit_event(
            bound.workspace_id,
            &format!("aicost_chg:{}", Uuid::new_v4().simple()),
            "ai_cost_change",
            Some(app_id.trim()),
            None,
            None,
            &out_pol,
        )
        .await;
    envelope_ok(json!({"outcome": "SAVED", "policy": out_pol}))
}

async fn ai_cost_app_policies_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_app_policy", None)
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn ai_cost_changes_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let app_filter = q.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let rows = repo
        .list_replay_audit_events(
            bound.workspace_id,
            "ai_cost_change",
            None,
            app_filter,
            limit,
        )
        .await
        .unwrap_or_default();
    envelope_ok(rows.into_iter().map(|r| r.payload).collect::<Vec<_>>())
}

async fn ai_cost_overview_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let total_usd: f64 = rows
        .iter()
        .filter_map(|r| {
            r.payload
                .get("actualUsd")
                .or_else(|| r.payload.get("estimatedUsd"))
                .and_then(Value::as_f64)
        })
        .sum();
    envelope_ok(json!({
        "totalRequests": rows.len(),
        "totalCostUsd": total_usd,
        "currency": "USD",
    }))
}

async fn ai_cost_apps_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let mut by_app: BTreeMap<String, f64> = BTreeMap::new();
    for r in rows {
        let app = r
            .payload
            .get("appId")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_string();
        let usd = r
            .payload
            .get("actualUsd")
            .or_else(|| r.payload.get("estimatedUsd"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        *by_app.entry(app).or_insert(0.0) += usd;
    }
    envelope_ok(by_app)
}

async fn ai_cost_runs_handler(State(state): State<ArexState>, bound: BoundWorkspace) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    envelope_ok(json!({
        "total": rows.len(),
        "items": rows.into_iter().map(|r| r.payload).collect::<Vec<_>>(),
    }))
}

async fn ai_cost_runs_csv_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let mut csv = String::from("requestId,kind,runId,appId,costUsd\n");
    for r in rows {
        let p = r.payload;
        csv.push_str(&format!(
            "{},{},{},{},{}\n",
            p.get("requestId").and_then(Value::as_str).unwrap_or(""),
            p.get("kind").and_then(Value::as_str).unwrap_or(""),
            p.get("runId").and_then(Value::as_str).unwrap_or(""),
            p.get("appId").and_then(Value::as_str).unwrap_or(""),
            p.get("actualUsd")
                .or_else(|| p.get("estimatedUsd"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
        ));
    }
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"ai-cost-runs.csv\"",
            ),
        ],
        csv,
    )
        .into_response()
}

async fn ai_cost_run_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((kind, run_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let total_usd: f64 = rows
        .iter()
        .filter(|r| {
            r.payload.get("kind").and_then(Value::as_str) == Some(kind.as_str())
                && r.payload.get("runId").and_then(Value::as_str) == Some(run_id.as_str())
        })
        .filter_map(|r| {
            r.payload
                .get("actualUsd")
                .or_else(|| r.payload.get("estimatedUsd"))
                .and_then(Value::as_f64)
        })
        .sum();
    envelope_ok(json!({
        "kind": kind,
        "runId": run_id,
        "costUsd": total_usd,
        "status": "ACTIVE",
    }))
}

async fn ai_cost_run_limit_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((kind, run_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("ai_cost_run_limit:{kind}:{run_id}"),
            "ai_cost_run_limit",
            None,
            Some(&run_id),
            &body,
        )
        .await;
    envelope_ok(json!({
        "outcome": "SAVED",
        "requiredUsd": Value::Null,
        "limitedBy": Value::Null,
        "run": {"kind": kind, "runId": run_id, "limitUsd": body.get("limitUsd")},
    }))
}

async fn ai_cost_plan_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(plan_id): Path<String>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let matching: Vec<Value> = rows
        .into_iter()
        .map(|r| r.payload)
        .filter(|p| p.get("planId").and_then(Value::as_str) == Some(plan_id.as_str()))
        .collect();
    envelope_ok(json!({"planId": plan_id, "admissions": matching}))
}

async fn ai_cost_prices_get_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_price", None)
        .await
        .unwrap_or_default();
    let prices: Vec<Value> = rows.into_iter().map(|r| r.payload).collect();
    envelope_ok(json!({"prices": prices}))
}

async fn ai_cost_prices_put_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let prov = body
        .get("providerId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let model = body
        .get("modelId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("ai_price:{prov}:{model}"),
            "ai_cost_price",
            Some(prov),
            Some(model),
            &body,
        )
        .await;
    envelope_ok(json!({"outcome": "SAVED", "price": body}))
}

async fn ai_cost_prices_delete_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(q): Query<GenericReportQuery>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let prov = q.provider_id.as_deref().unwrap_or("default");
    let model = q.model_id.as_deref().unwrap_or("default");
    let deleted = repo
        .delete_control_configs(
            bound.workspace_id,
            Some(&format!("ai_price:{prov}:{model}")),
            None,
        )
        .await
        .unwrap_or(0);
    envelope_ok(deleted > 0)
}

async fn ai_cost_prices_reprice_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(json!({"repriced": 0}))
}

async fn ai_cost_prices_recalc_handler(_bound: BoundWorkspace) -> Response {
    envelope_ok(json!({"recalculated": 0}))
}

async fn ai_cost_reconcile_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let cfg_id = format!("ai_adm:{}", id.trim());
    if let Some(existing) = repo
        .get_control_config(bound.workspace_id, &cfg_id)
        .await
        .ok()
        .flatten()
    {
        let mut p = existing.payload;
        if let Some(obj) = p.as_object_mut() {
            if let Some(c) = body.get("costUsd") {
                obj.insert("actualUsd".to_string(), c.clone());
            }
            obj.insert("settled".to_string(), json!(true));
        }
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &cfg_id,
                "ai_cost_admission",
                existing.service_name.as_deref(),
                Some(id.trim()),
                &p,
            )
            .await;
    }
    envelope_ok(json!({"reconciled": true, "id": id}))
}

async fn ai_cost_internal_admit_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(mut body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let req_id = body
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("adm-{}", Uuid::new_v4().simple()));
    let sess_id = body
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("requestId".to_string(), json!(req_id));
        obj.insert("settled".to_string(), json!(false));
    }
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            &format!("ai_adm:{req_id}"),
            "ai_cost_admission",
            Some(&sess_id),
            Some(&req_id),
            &body,
        )
        .await;
    (
        StatusCode::OK,
        Json(json!({
            "allowed": true,
            "requestId": req_id,
            "outcome": "ADMITTED",
        })),
    )
        .into_response()
}

async fn ai_cost_internal_open_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(_body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(bound.workspace_id, "ai_cost_admission", None)
        .await
        .unwrap_or_default();
    let open: Vec<Value> = rows
        .into_iter()
        .map(|r| r.payload)
        .filter(|p| p.get("settled").and_then(Value::as_bool) != Some(true))
        .collect();
    (StatusCode::OK, Json(json!({"admissions": open}))).into_response()
}

async fn ai_cost_internal_settle_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(session_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let rows = repo
        .list_control_configs(
            bound.workspace_id,
            "ai_cost_admission",
            Some(session_id.trim()),
        )
        .await
        .unwrap_or_default();
    let actual_usd = body.get("actualUsd").and_then(Value::as_f64);
    let mut settled_count = 0_usize;
    for r in rows {
        let mut p = r.payload;
        if let Some(obj) = p.as_object_mut() {
            obj.insert("settled".to_string(), json!(true));
            if let Some(u) = actual_usd {
                obj.insert("actualUsd".to_string(), json!(u));
            }
        }
        let _ = repo
            .upsert_control_config(
                bound.workspace_id,
                &r.id,
                "ai_cost_admission",
                Some(session_id.trim()),
                r.item_key.as_deref(),
                &p,
            )
            .await;
        settled_count += 1;
    }
    (
        StatusCode::OK,
        Json(json!({"sessionId": session_id, "settled": settled_count})),
    )
        .into_response()
}

async fn ai_cost_internal_platform_prices_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(body): Json<Value>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let _ = repo
        .upsert_control_config(
            bound.workspace_id,
            "ai_cost:platform_prices",
            "ai_cost_platform_prices",
            None,
            Some("platform"),
            &body,
        )
        .await;
    (StatusCode::OK, Json(json!({"saved": true}))).into_response()
}

async fn ai_cost_internal_run_budget_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path((kind, run_id)): Path<(String, String)>,
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    let lim = repo
        .get_control_config(
            bound.workspace_id,
            &format!("ai_cost_run_limit:{kind}:{run_id}"),
        )
        .await
        .ok()
        .flatten()
        .and_then(|r| r.payload.get("limitUsd").and_then(Value::as_f64))
        .unwrap_or(10.0);
    (
        StatusCode::OK,
        Json(json!({"kind": kind, "runId": run_id, "limitUsd": lim, "remainingUsd": lim})),
    )
        .into_response()
}
