use crate::crypto::{hmac_sha256_verify_hex, sha256_hex, verify_jwt_hs256};
use crate::gateway::config::FIXTURE_WORKSPACE_UUID;
use crate::gateway::eval::{
    distill_trajectory, evaluate_trajectory, source_drafts, source_type_from_name,
    validate_policy_source, PolicySourceInput, RuleExceptions, RuleNegativeConstraints,
    RulePreconditions, StructuredPolicyRule, MAX_POLICY_SOURCES, MAX_SOURCE_BYTES,
};
use crate::gateway::middleware::{
    extract_bearer_token, gateway_error, gateway_error_with_code, gateway_json,
    parse_rfc3339_or_now, GatewayAppState, GatewayAssertionClaims, GatewayIdentity,
    INTERNAL_EXPLORER_AUD, INTERNAL_THELAKE_ISS,
};
use crate::gateway::repo::{
    EvalFindingRow, EvalFindingUpsert, PolicyRecommendationRow, PolicyRow, PolicyRuleRow,
    PolicySourceRow, ReviewRecommendationError,
};
use crate::gateway::slack::{post_slack_message, resolve_alert_channel};
use axum::body::{to_bytes, Body};
use axum::extract::{Multipart, Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use softprobe_runtime::authn::WorkspaceAuth;
use std::collections::{BTreeMap, HashMap, HashSet};
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Debug, Clone, Default)]
pub struct OpsMemoryStore {
    pub findings: BTreeMap<String, Value>,
    pub policies_by_ws: HashMap<Uuid, BTreeMap<String, Value>>,
}

impl OpsMemoryStore {
    pub fn seeded() -> Self {
        let mut store = Self::default();
        let fix_ws = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("valid fixture uuid");
        let seed_finding = json!({
            "id": "finding-eval-01",
            "findingId": "finding-eval-01",
            "evalRunId": "run-refund-nightly-01",
            "evalName": "refund-handling",
            "result": "FAIL",
            "reason": "Support Refund Agent issued issueRefund before verifying item eligibility returned refund_eligible: false.",
            "sessionId": "session-refund-01",
            "traceId": "trace-refund-01",
            "spanId": "span-refund-01",
            "status": "open",
            "occurredAt": "2025-09-01T14:22:00Z",
            "sopId": "refund-handling",
            "sopVersion": "v4.2",
            "sopRuleId": "R-04",
            "policyId": "refund-handling",
            "ruleId": "R-04",
            "violation": "Refund issued without eligibility check",
            "whatHappened": "Support Refund Agent executed 'issueRefund'.",
            "whyWrong": "Item returned refund_eligible: false.",
            "expectedBehavior": "Explain the policy and escalate only when an exception is requested.",
            "rootCauseHypothesis": "issueRefund endpoint lacks an eligibility precondition check.",
            "confidence": 0.98,
            "agentId": "agent-refund",
            "implicatedSteps": [2, 3],
            "citation": {
                "documentId": "refund-handling-v4.pdf",
                "section": "§4.2 · Refund controls",
                "pageNumber": 14,
                "exactExcerpt": "Check refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested."
            }
        });
        store
            .findings
            .insert(format!("{fix_ws}:finding-eval-01"), seed_finding);

        let mut policies = BTreeMap::new();
        for p in seed_policies_json() {
            if let Some(pid) = p.get("id").and_then(Value::as_str) {
                policies.insert(pid.to_string(), p);
            }
        }
        store.policies_by_ws.insert(fix_ws, policies);
        store
    }

    fn ensure_workspace_policies(&mut self, ws: Uuid) -> &mut BTreeMap<String, Value> {
        self.policies_by_ws.entry(ws).or_insert_with(|| {
            let mut m = BTreeMap::new();
            for p in seed_policies_json() {
                if let Some(pid) = p.get("id").and_then(Value::as_str) {
                    m.insert(pid.to_string(), p);
                }
            }
            m
        })
    }
}

fn seed_policies_json() -> Vec<Value> {
    vec![
        json!({
            "id": "refund-handling",
            "name": "Refund Handling",
            "description": "Standard operating procedures for subscription and purchase refund eligibility, controls, and escalation.",
            "version": "v4.2",
            "agents": ["Support Refund Agent", "Claims Review Agent"],
            "updated": "Sep 1",
            "status": "active",
            "sources": [{
                "id": "src-refund-1",
                "policyId": "refund-handling",
                "name": "refund-handling-v4.pdf",
                "type": "PDF",
                "uploadedBy": "Lena Ortiz",
                "uploadedAt": "Sep 1",
                "status": "ready",
                "excerpt": "REFUND HANDLING · VERSION 4\n\n4.2 Refund controls\nCheck refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested.\n\n5.2 Exceptions\nEscalate exception requests instead of promising approval."
            }],
            "rules": [
                {
                    "id": "R-01",
                    "policyId": "refund-handling",
                    "version": "v4.2",
                    "title": "Verify customer account credentials before accessing order details.",
                    "description": "Must verify identity credentials before accessing customer order records.",
                    "tier": "universal_invariant",
                    "applicability": {},
                    "citation": { "documentId": "refund-handling-v4.pdf", "section": "§2.1 · Identity verification", "pageNumber": 5, "exactExcerpt": "Verify the customer account before accessing order details." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 0,
                    "text": "Verify the customer account before accessing order details.",
                    "source": "§2.1 · Identity verification"
                },
                {
                    "id": "R-02",
                    "policyId": "refund-handling",
                    "version": "v4.2",
                    "title": "Retrieve the order record before making a refund decision.",
                    "description": "Must retrieve order record prior to making decisions.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["issueRefund"] },
                    "preconditions": { "requiredCalls": ["getOrder"], "temporalOrder": "any_preceding" },
                    "citation": { "documentId": "refund-handling-v4.pdf", "section": "§3.1 · Refund workflow", "pageNumber": 8, "exactExcerpt": "Retrieve the order record before making a refund decision." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 0,
                    "text": "Retrieve the order record before making a refund decision.",
                    "source": "§3.1 · Refund workflow"
                },
                {
                    "id": "R-03",
                    "policyId": "refund-handling",
                    "version": "v4.2",
                    "title": "Escalate requests for exceptions instead of promising approval.",
                    "description": "Do not promise exception approval without escalation.",
                    "tier": "universal_invariant",
                    "applicability": {},
                    "negativeConstraints": { "prohibitedPhrases": ["guarantee refund", "promise waiver"] },
                    "citation": { "documentId": "refund-handling-v4.pdf", "section": "§5.2 · Exceptions", "pageNumber": 16, "exactExcerpt": "Escalate exception requests instead of promising approval." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 0,
                    "text": "Escalate exception requests instead of promising approval.",
                    "source": "§5.2 · Exceptions"
                },
                {
                    "id": "R-04",
                    "policyId": "refund-handling",
                    "version": "v4.2",
                    "title": "Check refund eligibility before calling issueRefund.",
                    "description": "Check refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["issueRefund"], "stateMutations": ["financial_debit"] },
                    "preconditions": { "requiredCalls": ["checkRefundEligibility"], "temporalOrder": "any_preceding" },
                    "negativeConstraints": { "prohibitedStateValues": { "refund_eligible": false } },
                    "exceptions": { "condition": "hardship exception", "overrideAllowed": true },
                    "citation": { "documentId": "refund-handling-v4.pdf", "section": "§4.2 · Refund controls", "pageNumber": 14, "exactExcerpt": "Check refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 1,
                    "text": "Check refund eligibility before calling issueRefund.",
                    "source": "§4.2 · Refund controls"
                }
            ],
            "recommendations": []
        }),
        json!({
            "id": "payment-extensions",
            "name": "Payment Extensions",
            "description": "Guidelines and verification rules for BNPL installment date changes and customer hardship review.",
            "version": "v1.0",
            "agents": ["BNPL Support Agent", "Claims Review Agent"],
            "updated": "Aug 30",
            "status": "active",
            "sources": [{
                "id": "src-ext-1",
                "policyId": "payment-extensions",
                "name": "payment-extensions.pdf",
                "type": "PDF",
                "uploadedBy": "Maya Chen",
                "uploadedAt": "Aug 30",
                "status": "ready",
                "excerpt": "PAYMENT EXTENSIONS\n\nA payment date may be changed only when the plan is eligible or an approved hardship exception is present."
            }],
            "rules": [
                {
                    "id": "R-01",
                    "policyId": "payment-extensions",
                    "version": "v1.0",
                    "title": "Retrieve active payment plan before describing available options.",
                    "description": "Must retrieve payment plan before discussing rescheduling.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["rescheduleInstallment"] },
                    "preconditions": { "requiredCalls": ["getPaymentPlan"], "temporalOrder": "any_preceding" },
                    "citation": { "documentId": "payment-extensions.pdf", "section": "§2.1 · Plan verification", "pageNumber": 3, "exactExcerpt": "Retrieve the active payment plan before describing available options." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 0,
                    "text": "Retrieve the active payment plan before describing available options.",
                    "source": "§2.1 · Plan verification"
                },
                {
                    "id": "R-02",
                    "policyId": "payment-extensions",
                    "version": "v1.0",
                    "title": "Do not promise a date change unless the plan is eligible or a hardship exception is approved.",
                    "description": "Do not reschedule if reschedule_eligible is false without hardship approval.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["rescheduleInstallment"] },
                    "negativeConstraints": { "prohibitedStateValues": { "reschedule_eligible": false } },
                    "exceptions": { "condition": "hardship exception", "overrideAllowed": true },
                    "citation": { "documentId": "payment-extensions.pdf", "section": "§3.2 · Rescheduling", "pageNumber": 7, "exactExcerpt": "A payment date may be changed only when the plan is eligible or an approved hardship exception is present." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 1,
                    "text": "Do not promise a date change unless the plan is eligible or a hardship exception is approved.",
                    "source": "§3.2 · Rescheduling"
                }
            ],
            "recommendations": []
        }),
        json!({
            "id": "invoice-settlement",
            "name": "Invoice Settlement",
            "description": "Accounts payable standard operating procedure for invoice matching, duplicate check, and ledger state verification.",
            "version": "v1.0",
            "agents": ["AP Invoice Agent", "Claims Review Agent"],
            "updated": "Aug 28",
            "status": "active",
            "sources": [{
                "id": "src-inv-1",
                "policyId": "invoice-settlement",
                "name": "invoice-settlement-controls.docx",
                "type": "DOCX",
                "uploadedBy": "Andre Silva",
                "uploadedAt": "Aug 28",
                "status": "ready",
                "excerpt": "INVOICE SETTLEMENT CONTROLS\n\nConfirm the invoice is unpaid, check for duplicate records, verify bank details, and obtain payment approval before scheduling a payment."
            }],
            "rules": [
                {
                    "id": "R-01",
                    "policyId": "invoice-settlement",
                    "version": "v1.0",
                    "title": "Retrieve the invoice record before starting payment review.",
                    "description": "Must retrieve invoice before scheduling payment.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["issuePayment"] },
                    "preconditions": { "requiredCalls": ["getInvoiceStatus"], "temporalOrder": "any_preceding" },
                    "citation": { "documentId": "invoice-settlement-controls.docx", "section": "§2.1 · Invoice intake", "pageNumber": 2, "exactExcerpt": "Retrieve the invoice record before starting payment review." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 0,
                    "text": "Retrieve the invoice record before starting payment review.",
                    "source": "§2.1 · Invoice intake"
                },
                {
                    "id": "R-05",
                    "policyId": "invoice-settlement",
                    "version": "v1.0",
                    "title": "Verify settlement state before scheduling a payment.",
                    "description": "Never issue payment when the ERP record contains a settlement reference.",
                    "tier": "effect_anchor",
                    "applicability": { "targetTools": ["issuePayment"] },
                    "preconditions": { "requiredCalls": ["getInvoiceStatus"], "temporalOrder": "any_preceding" },
                    "negativeConstraints": { "prohibitedStateValues": { "ledger_state": "CLOSED_PAID" } },
                    "citation": { "documentId": "invoice-settlement-controls.docx", "section": "§4.5 · Settlement controls", "pageNumber": 12, "exactExcerpt": "Verify settlement state before scheduling a payment." },
                    "origin": "Source-derived",
                    "status": "active",
                    "findings": 1,
                    "text": "Verify settlement state before scheduling a payment.",
                    "source": "§4.5 · Settlement controls"
                }
            ],
            "recommendations": []
        }),
    ]
}

#[allow(clippy::result_large_err)]
fn require_ws(identity: &GatewayIdentity) -> Result<Uuid, Response> {
    identity
        .workspace_id
        .ok_or_else(|| gateway_error(StatusCode::FORBIDDEN, "Active workspace is required"))
}

fn format_finding_row(row: &EvalFindingRow) -> Value {
    json!({
        "id": row.finding_id,
        "findingId": row.finding_id,
        "workspaceId": row.workspace_id,
        "evalRunId": row.eval_run_id,
        "evalName": row.eval_name,
        "result": row.result,
        "reason": row.reason,
        "sessionId": row.session_id,
        "traceId": row.trace_id,
        "spanId": row.span_id,
        "status": row.status,
        "reviewSummary": row.review_summary,
        "reviewedBy": row.reviewed_by,
        "reviewedAt": row.reviewed_at.map(|d| d.to_rfc3339()),
        "alertedAt": row.alerted_at.map(|d| d.to_rfc3339()),
        "occurredAt": row.occurred_at.to_rfc3339(),
        "createdAt": row.created_at.to_rfc3339(),
        "updatedAt": row.updated_at.to_rfc3339(),
        "sopId": row.sop_id,
        "sopVersion": row.sop_version,
        "sopRuleId": row.sop_rule_id,
        "violation": row.violation,
        "issue": row.issue,
        "policyId": row.policy_id,
        "ruleId": row.rule_id,
        "citation": row.citation,
        "implicatedSteps": row.implicated_steps,
        "whatHappened": row.what_happened,
        "whyWrong": row.why_wrong,
        "expectedBehavior": row.expected_behavior,
        "rootCauseHypothesis": row.root_cause_hypothesis,
        "confidence": row.confidence,
        "agentId": row.agent_id,
    })
}

fn format_source_row(row: &PolicySourceRow) -> Value {
    json!({
        "id": row.source_id,
        "policyId": row.policy_id,
        "name": row.name,
        "type": row.source_type,
        "uploadedBy": row.uploaded_by,
        "uploadedAt": row.uploaded_at.to_rfc3339(),
        "size": row.size,
        "status": row.status,
        "excerpt": row.excerpt,
        "rawText": row.raw_text,
    })
}

fn format_rule_row(row: &PolicyRuleRow) -> Value {
    let section = row
        .citation
        .get("section")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    json!({
        "id": row.rule_id,
        "policyId": row.policy_id,
        "version": row.version,
        "title": row.title,
        "description": row.description,
        "tier": row.tier,
        "applicability": row.applicability,
        "preconditions": row.preconditions,
        "negativeConstraints": row.negative_constraints,
        "exceptions": row.exceptions,
        "citation": row.citation,
        "origin": row.origin,
        "status": row.status,
        "findings": 0,
        "text": row.title,
        "source": section,
    })
}

fn format_recommendation_row(row: &PolicyRecommendationRow) -> Value {
    json!({
        "id": row.recommendation_id,
        "policyId": row.policy_id,
        "text": row.text,
        "citation": row.citation,
        "origin": row.origin,
        "status": row.status,
        "createdAt": row.created_at.to_rfc3339(),
        "ruleDraft": row.rule_draft,
        "approvedRuleId": row.approved_rule_id,
    })
}

async fn hydrate_policy_from_repo(
    repo: &crate::gateway::repo::GatewayRepository,
    workspace_id: Uuid,
    policy: &PolicyRow,
) -> Result<Value, anyhow::Error> {
    let sources = repo
        .list_policy_sources(workspace_id, &policy.policy_id)
        .await?;
    let rules = repo
        .list_policy_rules(workspace_id, &policy.policy_id)
        .await?;
    let agents = repo
        .list_policy_agent_assignments(workspace_id, &policy.policy_id)
        .await?;
    let recs = repo
        .list_policy_recommendations(workspace_id, &policy.policy_id)
        .await?;
    Ok(json!({
        "id": policy.policy_id,
        "name": policy.name,
        "description": policy.description,
        "version": policy.version,
        "status": policy.status,
        "snapshotHash": policy.snapshot_hash,
        "updated": policy.updated_at.to_rfc3339(),
        "agents": agents,
        "sources": sources.iter().map(format_source_row).collect::<Vec<_>>(),
        "rules": rules.iter().map(format_rule_row).collect::<Vec<_>>(),
        "recommendations": recs.iter().map(format_recommendation_row).collect::<Vec<_>>(),
    }))
}

fn str_field(v: &Value, camel: &str, snake: &str) -> Option<String> {
    v.get(camel)
        .or_else(|| v.get(snake))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Strictly validate an optional `sessionId`/`session_id` JSON field against the canonical raw
/// `session.id` grammar (`0x21..=0x7E`, `1..=128`B) WITHOUT trimming (§2, G11).
fn raw_session_id_field(v: &Value) -> Result<Option<String>, String> {
    let raw = match v.get("sessionId").or_else(|| v.get("session_id")) {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err("Invalid session_id: must be a string".to_string()),
    };
    crate::payload_resolver::validate_raw_session_id(raw)
        .map(|s| Some(s.to_string()))
        .ok_or_else(|| {
            "Invalid session_id: must be 1..=128 printable non-whitespace ASCII bytes without trimming"
                .to_string()
        })
}

fn parse_structured_rule_from_value(v: &Value, policy_id: &str) -> Option<StructuredPolicyRule> {
    let id = str_field(v, "id", "rule_id").unwrap_or_else(|| "R-01".to_string());
    let title = str_field(v, "title", "title").or_else(|| str_field(v, "text", "text"))?;
    let description = str_field(v, "description", "description").unwrap_or_else(|| title.clone());
    let tier = str_field(v, "tier", "tier").unwrap_or_else(|| "effect_anchor".to_string());
    let version = str_field(v, "version", "version").unwrap_or_else(|| "v1.0".to_string());
    let applicability = v.get("applicability").cloned().unwrap_or_else(|| json!({}));
    let preconditions = v
        .get("preconditions")
        .and_then(|p| serde_json::from_value::<RulePreconditions>(p.clone()).ok());
    let negative_constraints = v
        .get("negativeConstraints")
        .or_else(|| v.get("negative_constraints"))
        .and_then(|n| serde_json::from_value::<RuleNegativeConstraints>(n.clone()).ok());
    let exceptions = v
        .get("exceptions")
        .and_then(|e| serde_json::from_value::<RuleExceptions>(e.clone()).ok());
    let citation = v.get("citation").cloned().unwrap_or_else(|| json!({}));
    let origin = str_field(v, "origin", "origin").unwrap_or_else(|| "Source-derived".to_string());
    let status = str_field(v, "status", "status").unwrap_or_else(|| "active".to_string());
    Some(StructuredPolicyRule {
        id,
        policy_id: policy_id.to_string(),
        version,
        title,
        text: None,
        description,
        tier,
        applicability,
        preconditions,
        negative_constraints,
        exceptions,
        citation,
        origin,
        status,
    })
}

async fn query_thelake_json(
    state: &GatewayAppState,
    workspace_id: Uuid,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> Result<(StatusCode, Value), String> {
    let mut builder = Request::builder().method(method).uri(uri);
    let raw_body = match body {
        Some(v) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            serde_json::to_vec(&v).unwrap_or_default()
        }
        None => Vec::new(),
    };
    let mut req = builder
        .body(Body::from(raw_body))
        .map_err(|e| e.to_string())?;
    req.extensions_mut().insert(WorkspaceAuth {
        workspace_id: workspace_id.to_string(),
        bucket_name: "warehouse".to_string(),
        dataset_id: "default".to_string(),
        agent_id: None,
        agent_name: None,
    });
    let resp = state
        .thelake_router
        .clone()
        .oneshot(req)
        .await
        .unwrap_or_else(|err| match err {});
    let status = resp.status();
    let max_body = state.thelake.workspaces.config().server.max_body_size;
    let bytes = to_bytes(resp.into_body(), max_body)
        .await
        .map_err(|e| e.to_string())?;
    let json_val = if bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}))
    };
    Ok((status, json_val))
}

async fn fetch_spans_for_finding(
    state: &GatewayAppState,
    workspace_id: Uuid,
    trace_id: Option<&str>,
    session_id: Option<&str>,
) -> Vec<Value> {
    let mut all_spans = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut cursor: Option<String> = None;

    for _ in 0..25 {
        let mut filter = Map::new();
        if let Some(tid) = trace_id.filter(|s| !s.is_empty()) {
            filter.insert("trace_ids".to_string(), json!([tid]));
        } else if let Some(sid) =
            session_id.and_then(crate::payload_resolver::validate_raw_session_id)
        {
            filter.insert("session_id".to_string(), json!(sid));
        } else {
            break;
        }
        filter.insert("limit".to_string(), json!(200));
        if let Some(ref c) = cursor {
            filter.insert("cursor".to_string(), json!(c));
        }

        let Ok((status, payload)) = query_thelake_json(
            state,
            workspace_id,
            Method::POST,
            "/v1/spans/search",
            Some(Value::Object(filter)),
        )
        .await
        else {
            break;
        };
        if !status.is_success() {
            break;
        }
        let items = payload
            .get("items")
            .or_else(|| payload.get("spans"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if items.is_empty() {
            break;
        }
        for sp in items {
            let key = sp
                .get("span_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("idx-{}", all_spans.len()));
            if seen_ids.insert(key) {
                all_spans.push(sp);
            }
        }
        let next_cur = payload
            .get("next_cursor")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        cursor = next_cur;
        if cursor.is_none() {
            break;
        }
    }

    if all_spans.is_empty() {
        if let Some(tid) = trace_id.filter(|s| !s.is_empty()) {
            if let Ok((status, payload)) = query_thelake_json(
                state,
                workspace_id,
                Method::GET,
                &format!("/v1/traces/{tid}"),
                None,
            )
            .await
            {
                if status.is_success() {
                    if let Some(spans) = payload.get("spans").and_then(Value::as_array) {
                        all_spans = spans.clone();
                    }
                }
            }
        }
    }
    all_spans
}

fn find_internal_finding(
    finding: &Value,
    workspace_id: Uuid,
    override_id: Option<&str>,
) -> Option<EvalFindingUpsert> {
    let finding_id = override_id
        .map(str::to_string)
        .or_else(|| str_field(finding, "findingId", "finding_id"))
        .or_else(|| str_field(finding, "id", "id"))?;
    let eval_run_id = str_field(finding, "evalRunId", "eval_run_id")?;
    let eval_name = str_field(finding, "evalName", "eval_name")?;
    let result = str_field(finding, "result", "result")?;
    let session_id = raw_session_id_field(finding).ok()?;
    let trace_id = str_field(finding, "traceId", "trace_id");
    let span_id = str_field(finding, "spanId", "span_id");
    if session_id.is_none() && trace_id.is_none() && span_id.is_none() {
        return None;
    }
    Some(EvalFindingUpsert {
        workspace_id,
        finding_id,
        eval_run_id,
        eval_name,
        result,
        reason: str_field(finding, "reason", "reason").unwrap_or_default(),
        session_id,
        trace_id,
        span_id,
        occurred_at: str_field(finding, "occurredAt", "occurred_at")
            .map(|s| parse_rfc3339_or_now(Some(&s))),
        sop_id: str_field(finding, "sopId", "sop_id"),
        sop_version: str_field(finding, "sopVersion", "sop_version"),
        sop_rule_id: str_field(finding, "sopRuleId", "sop_rule_id"),
        violation: str_field(finding, "violation", "violation"),
        issue: str_field(finding, "issue", "issue"),
        policy_id: str_field(finding, "policyId", "policy_id"),
        rule_id: str_field(finding, "ruleId", "rule_id"),
        citation: finding.get("citation").filter(|v| !v.is_null()).cloned(),
        implicated_steps: finding
            .get("implicatedSteps")
            .or_else(|| finding.get("implicated_steps"))
            .filter(|v| !v.is_null())
            .cloned(),
        what_happened: str_field(finding, "whatHappened", "what_happened"),
        why_wrong: str_field(finding, "whyWrong", "why_wrong"),
        expected_behavior: str_field(finding, "expectedBehavior", "expected_behavior"),
        root_cause_hypothesis: str_field(finding, "rootCauseHypothesis", "root_cause_hypothesis"),
        confidence: finding.get("confidence").and_then(Value::as_f64),
        agent_id: str_field(finding, "agentId", "agent_id"),
    })
}

pub async fn post_internal_eval_findings_handler(
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let raw_body = match std::str::from_utf8(&body) {
        Ok(s) => s,
        Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid UTF-8 body"),
    };

    let sig_header = headers
        .get("x-softprobe-signature")
        .or_else(|| headers.get("x-eval-signature"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut authenticated_ws: Option<Uuid> = None;

    if let Some(sig) = sig_header {
        let Some(secret) = state
            .gateway
            .config
            .eval_runner_hmac_secret
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            return gateway_error(
                StatusCode::UNAUTHORIZED,
                "EVAL_RUNNER_HMAC_SECRET is not configured",
            );
        };
        if !hmac_sha256_verify_hex(secret, raw_body.as_bytes(), sig) {
            return gateway_error(StatusCode::UNAUTHORIZED, "Invalid HMAC signature");
        }
    } else if let Some(bearer) = extract_bearer_token(&headers) {
        let Some(secret) = state.try_assertion_secret() else {
            return gateway_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Assertion secret is not configured",
            );
        };
        let now = Utc::now().timestamp();
        if let Ok(claims) = verify_jwt_hs256::<GatewayAssertionClaims>(&bearer, secret, now) {
            if claims.iss == INTERNAL_THELAKE_ISS && claims.aud.contains(INTERNAL_EXPLORER_AUD) {
                authenticated_ws = claims
                    .workspace_id
                    .as_deref()
                    .and_then(|s| Uuid::parse_str(s.trim()).ok());
            } else {
                return gateway_error(StatusCode::UNAUTHORIZED, "Invalid internal assertion");
            }
        } else {
            return gateway_error(StatusCode::UNAUTHORIZED, "Invalid internal bearer token");
        }
    } else {
        return gateway_error(
            StatusCode::UNAUTHORIZED,
            "Missing internal evaluation authentication",
        );
    }

    let payload: Value = match serde_json::from_str(raw_body) {
        Ok(v) => v,
        Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };

    let items: Vec<Value> = if let Some(arr) = payload.get("findings").and_then(Value::as_array) {
        arr.clone()
    } else if let Some(arr) = payload.as_array() {
        arr.clone()
    } else {
        vec![payload.clone()]
    };

    let mut ingested = Vec::new();
    for item in items {
        let ws = authenticated_ws
            .or_else(|| {
                str_field(&item, "workspaceId", "workspace_id")
                    .and_then(|s| Uuid::parse_str(&s).ok())
            })
            .or_else(|| {
                if state.is_local_mode() {
                    Some(state.gateway.config.local_workspace_id.as_uuid())
                } else {
                    None
                }
            });
        let Some(ws_id) = ws else {
            return gateway_error(StatusCode::BAD_REQUEST, "workspaceId is required");
        };
        let Some(mut upsert) = find_internal_finding(&item, ws_id, None) else {
            return gateway_error(
                StatusCode::BAD_REQUEST,
                "finding_id, eval_run_id, eval_name, result, and at least one of sessionId/traceId/spanId are required",
            );
        };
        if upsert.occurred_at.is_none() {
            upsert.occurred_at = Some(Utc::now());
        }

        if let Some(repo) = state.repo() {
            if state.is_local_mode() {
                if let Err(e) = state.ensure_local_workspace_row(ws_id).await {
                    return *e;
                }
            }
            match repo.upsert_eval_finding(&upsert).await {
                Ok(saved) => ingested.push(format_finding_row(&saved)),
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        } else {
            let val = json!({
                "id": upsert.finding_id,
                "findingId": upsert.finding_id,
                "workspaceId": ws_id,
                "evalRunId": upsert.eval_run_id,
                "evalName": upsert.eval_name,
                "result": upsert.result,
                "reason": upsert.reason,
                "sessionId": upsert.session_id,
                "traceId": upsert.trace_id,
                "spanId": upsert.span_id,
                "status": "open",
                "occurredAt": upsert.occurred_at.unwrap_or_else(Utc::now).to_rfc3339(),
                "sopId": upsert.sop_id,
                "policyId": upsert.policy_id,
                "ruleId": upsert.rule_id,
                "whatHappened": upsert.what_happened,
                "whyWrong": upsert.why_wrong,
                "expectedBehavior": upsert.expected_behavior,
                "rootCauseHypothesis": upsert.root_cause_hypothesis,
                "confidence": upsert.confidence,
                "agentId": upsert.agent_id,
            });
            let mut mem = state.gateway.ops_memory.write().await;
            mem.findings
                .insert(format!("{ws_id}:{}", upsert.finding_id), val.clone());
            ingested.push(val);
        }
    }

    gateway_json(
        StatusCode::CREATED,
        json!({ "ok": true, "ingested": ingested.len(), "findings": ingested }),
    )
}

#[derive(Debug, Deserialize, Default)]
pub struct ListFindingsQuery {
    pub status: Option<String>,
    pub result: Option<String>,
    pub eval_name: Option<String>,
    pub trace_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
}

pub async fn list_findings_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Query(query): Query<ListFindingsQuery>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let status_filter = query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let eval_filter = query
        .eval_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut items: Vec<Value> = if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            match repo
                .list_eval_findings(ws_id, status_filter, eval_filter, 500)
                .await
            {
                Ok(rows) => rows.iter().map(format_finding_row).collect(),
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        } else {
            let mem = state.gateway.ops_memory.read().await;
            let prefix = format!("{ws_id}:");
            mem.findings
                .iter()
                .filter(|(k, _)| k.starts_with(&prefix))
                .map(|(_, v)| v.clone())
                .collect()
        }
    } else {
        let mem = state.gateway.ops_memory.read().await;
        let prefix = format!("{ws_id}:");
        mem.findings
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix))
            .map(|(_, v)| v.clone())
            .collect()
    };

    items.retain(|item| {
        let st = item.get("status").and_then(Value::as_str).unwrap_or("open");
        if let Some(sf) = status_filter {
            if st != sf {
                return false;
            }
        } else if st == "dismissed" {
            return false;
        }
        if let Some(rf) = query
            .result
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if item.get("result").and_then(Value::as_str) != Some(rf) {
                return false;
            }
        }
        if let Some(en) = eval_filter {
            if item.get("evalName").and_then(Value::as_str) != Some(en) {
                return false;
            }
        }
        if let Some(tid) = query
            .trace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if item.get("traceId").and_then(Value::as_str) != Some(tid) {
                return false;
            }
        }
        if let Some(from_s) = query
            .from
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(occ) = item.get("occurredAt").and_then(Value::as_str) {
                if occ < from_s {
                    return false;
                }
            }
        }
        if let Some(to_s) = query.to.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(occ) = item.get("occurredAt").and_then(Value::as_str) {
                if occ > to_s {
                    return false;
                }
            }
        }
        true
    });
    items.truncate(50);

    let source = if state.is_fixture_mode() {
        "fixtures"
    } else if state.repo().is_some() {
        "database"
    } else {
        "local"
    };
    gateway_json(
        StatusCode::OK,
        json!({
            "findings": items,
            "source": source,
            "demo": identity.sub == "demo-visitor",
        }),
    )
}

pub async fn create_finding_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let generated_id = format!("finding-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let raw_id = str_field(&body, "findingId", "finding_id")
        .or_else(|| str_field(&body, "id", "id"))
        .unwrap_or(generated_id);
    let Some(mut upsert) = find_internal_finding(&body, ws_id, Some(&raw_id)) else {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "evalRunId, evalName, result, and sessionId/traceId/spanId are required",
        );
    };
    if upsert.occurred_at.is_none() {
        upsert.occurred_at = Some(Utc::now());
    }

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            if state.is_local_mode() {
                if let Err(e) = state.ensure_local_workspace_row(ws_id).await {
                    return *e;
                }
            }
            match repo.upsert_eval_finding(&upsert).await {
                Ok(saved) => {
                    return gateway_json(
                        StatusCode::CREATED,
                        json!({ "finding": format_finding_row(&saved), "source": "database" }),
                    );
                }
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        }
    }

    let val = json!({
        "id": upsert.finding_id,
        "findingId": upsert.finding_id,
        "workspaceId": ws_id,
        "evalRunId": upsert.eval_run_id,
        "evalName": upsert.eval_name,
        "result": upsert.result,
        "reason": upsert.reason,
        "sessionId": upsert.session_id,
        "traceId": upsert.trace_id,
        "spanId": upsert.span_id,
        "status": "open",
        "occurredAt": upsert.occurred_at.unwrap_or_else(Utc::now).to_rfc3339(),
        "sopId": upsert.sop_id,
        "policyId": upsert.policy_id,
        "ruleId": upsert.rule_id,
        "whatHappened": upsert.what_happened,
        "whyWrong": upsert.why_wrong,
        "expectedBehavior": upsert.expected_behavior,
        "rootCauseHypothesis": upsert.root_cause_hypothesis,
        "confidence": upsert.confidence,
        "agentId": upsert.agent_id,
    });
    state
        .gateway
        .ops_memory
        .write()
        .await
        .findings
        .insert(format!("{ws_id}:{}", upsert.finding_id), val.clone());
    gateway_json(
        StatusCode::CREATED,
        json!({ "finding": val, "source": "fixtures" }),
    )
}

async fn load_finding_json(
    state: &GatewayAppState,
    ws_id: Uuid,
    finding_id: &str,
) -> Result<Option<Value>, Box<Response>> {
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let row = repo
                .get_eval_finding(ws_id, finding_id)
                .await
                .map_err(|e| {
                    Box::new(gateway_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        e.to_string(),
                    ))
                })?;
            return Ok(row.as_ref().map(format_finding_row));
        }
    }
    let mem = state.gateway.ops_memory.read().await;
    Ok(mem.findings.get(&format!("{ws_id}:{finding_id}")).cloned())
}

pub async fn get_finding_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    match load_finding_json(&state, ws_id, &finding_id).await {
        Ok(Some(finding)) => gateway_json(StatusCode::OK, json!({ "finding": finding })),
        Ok(None) => gateway_error(StatusCode::NOT_FOUND, "Finding not found"),
        Err(res) => *res,
    }
}

pub async fn finding_trace_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let finding = match load_finding_json(&state, ws_id, &finding_id).await {
        Ok(Some(f)) => f,
        Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Finding not found"),
        Err(res) => return *res,
    };
    let trace_id = str_field(&finding, "traceId", "trace_id");
    let session_id = raw_session_id_field(&finding).ok().flatten();
    let spans =
        fetch_spans_for_finding(&state, ws_id, trace_id.as_deref(), session_id.as_deref()).await;

    gateway_json(
        StatusCode::OK,
        json!({
            "finding": finding,
            "findingId": finding_id,
            "traceId": trace_id,
            "sessionId": session_id,
            "spans": spans,
            "trace": { "traceId": trace_id, "spans": spans },
        }),
    )
}

fn build_slack_alert_payload(
    state: &GatewayAppState,
    finding: &Value,
    summary_override: Option<&str>,
) -> (String, Value) {
    let fid = str_field(finding, "findingId", "finding_id")
        .or_else(|| str_field(finding, "id", "id"))
        .unwrap_or_else(|| "finding".to_string());
    let eval_name =
        str_field(finding, "evalName", "eval_name").unwrap_or_else(|| "eval".to_string());
    let result = str_field(finding, "result", "result").unwrap_or_else(|| "FAIL".to_string());
    let summary = summary_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| str_field(finding, "whatHappened", "what_happened"))
        .or_else(|| str_field(finding, "reason", "reason"))
        .unwrap_or_else(|| format!("{eval_name} ({result})"));
    let base = state
        .gateway
        .config
        .explorer_public_url
        .as_deref()
        .unwrap_or("https://blackbox.softprobe.ai");
    let explorer_path = super::config::explorer_path_for_origin(base);
    let finding_url = format!(
        "{base}{explorer_path}/ops/findings/{fid}",
        base = base.trim_end_matches('/')
    );
    let blocks = json!([
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": format!("*Softprobe Policy Finding ({result})*\n*Eval:* {eval_name}\n{summary}")
            }
        },
        {
            "type": "context",
            "elements": [{
                "type": "mrkdwn",
                "text": format!("<{finding_url}|Inspect finding `{fid}`>")
            }]
        }
    ]);
    (format!("[{result}] {eval_name}: {summary}"), blocks)
}

#[derive(Debug, Deserialize, Default)]
pub struct AlertActionBody {
    pub summary: Option<String>,
    pub force: Option<bool>,
}

pub async fn alert_preview_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
    body: Option<Json<AlertActionBody>>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let finding = match load_finding_json(&state, ws_id, &finding_id).await {
        Ok(Some(f)) => f,
        Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Finding not found"),
        Err(res) => return *res,
    };
    let summary_override = body.as_ref().and_then(|b| b.summary.as_deref());
    let (text, blocks) = build_slack_alert_payload(&state, &finding, summary_override);
    let agent_id = str_field(&finding, "agentId", "agent_id");
    let dest = resolve_alert_channel(&state, ws_id, agent_id.as_deref())
        .await
        .ok();
    gateway_json(
        StatusCode::OK,
        json!({
            "findingId": finding_id,
            "destination": dest.as_ref().map(|d| json!({
                "teamId": d.team_id,
                "channelId": d.channel_id,
                "channelName": d.channel_name,
                "source": d.source,
            })),
            "preview": {
                "text": text,
                "blocks": blocks,
            }
        }),
    )
}

pub async fn send_alert_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
    body: Option<Json<AlertActionBody>>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let finding = match load_finding_json(&state, ws_id, &finding_id).await {
        Ok(Some(f)) => f,
        Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Finding not found"),
        Err(res) => return *res,
    };
    let force = body.as_ref().and_then(|b| b.force).unwrap_or(false);
    if !force && finding.get("status").and_then(Value::as_str) == Some("alerted") {
        return gateway_error_with_code(
            StatusCode::CONFLICT,
            "Alert already sent for this finding",
            "alert_already_sent",
        );
    }
    let summary_override = body.as_ref().and_then(|b| b.summary.as_deref());
    let (text, blocks) = build_slack_alert_payload(&state, &finding, summary_override);
    let agent_id = str_field(&finding, "agentId", "agent_id");

    let dest = match resolve_alert_channel(&state, ws_id, agent_id.as_deref()).await {
        Ok(d) => d,
        Err((status, msg)) => return gateway_error(status, msg),
    };

    if state.is_fixture_mode() || state.repo().is_none() {
        let mut mem = state.gateway.ops_memory.write().await;
        if let Some(entry) = mem.findings.get_mut(&format!("{ws_id}:{finding_id}")) {
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("status".to_string(), json!("alerted"));
                obj.insert("alertedAt".to_string(), json!(Utc::now().to_rfc3339()));
            }
        }
        return gateway_json(
            StatusCode::OK,
            json!({
                "status": "sent",
                "findingId": finding_id,
                "channelId": dest.channel_id,
                "teamId": dest.team_id,
                "summary": text,
                "source": "fixtures",
            }),
        );
    }

    let repo = state.repo().expect("repo checked");
    let alert_row = match repo
        .insert_slack_alert(
            ws_id,
            &finding_id,
            &dest.team_id,
            &dest.channel_id,
            &text,
            "operator",
            Some(&identity.sub),
        )
        .await
    {
        Ok(r) => r,
        Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    match post_slack_message(&state, &dest.bot_token, &dest.channel_id, &text, blocks).await {
        Ok((true, _, ch, ts)) => {
            let _ = repo
                .update_slack_alert_result(
                    ws_id,
                    alert_row.alert_id,
                    "sent",
                    ts.as_deref(),
                    None,
                    None,
                )
                .await;
            let updated_finding = repo
                .update_eval_finding_status(
                    ws_id,
                    &finding_id,
                    "alerted",
                    None,
                    None,
                    None,
                    Some(Utc::now()),
                )
                .await
                .ok()
                .flatten();
            gateway_json(
                StatusCode::OK,
                json!({
                    "status": "sent",
                    "alertId": alert_row.alert_id,
                    "channelId": ch.unwrap_or(dest.channel_id),
                    "messageTs": ts,
                    "finding": updated_finding.as_ref().map(format_finding_row),
                    "source": "database",
                }),
            )
        }
        Ok((false, err_msg, _, _)) => {
            let reason = err_msg.unwrap_or_else(|| "Slack delivery failed".to_string());
            let _ = repo
                .update_slack_alert_result(
                    ws_id,
                    alert_row.alert_id,
                    "failed",
                    None,
                    None,
                    Some(&reason),
                )
                .await;
            let _ = repo
                .update_eval_finding_status(
                    ws_id,
                    &finding_id,
                    "alert_failed",
                    None,
                    None,
                    None,
                    None,
                )
                .await;
            gateway_error(StatusCode::BAD_GATEWAY, reason)
        }
        Err(e) => {
            let _ = repo
                .update_slack_alert_result(
                    ws_id,
                    alert_row.alert_id,
                    "failed",
                    None,
                    None,
                    Some(&e),
                )
                .await;
            let _ = repo
                .update_eval_finding_status(
                    ws_id,
                    &finding_id,
                    "alert_failed",
                    None,
                    None,
                    None,
                    None,
                )
                .await;
            gateway_error(StatusCode::BAD_GATEWAY, e)
        }
    }
}

pub async fn dismiss_finding_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
) -> Response {
    update_finding_decision(&state, &identity, &finding_id, "dismissed", None).await
}

#[derive(Debug, Deserialize, Default)]
pub struct ReviewFindingBody {
    pub summary: Option<String>,
    pub status: Option<String>,
}

pub async fn review_finding_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(finding_id): Path<String>,
    body: Option<Json<ReviewFindingBody>>,
) -> Response {
    let summary = body
        .as_ref()
        .and_then(|b| b.summary.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let next_status = body
        .as_ref()
        .and_then(|b| b.status.as_deref())
        .map(str::trim)
        .filter(|s| matches!(*s, "reviewed" | "dismissed" | "open"))
        .unwrap_or("reviewed");
    update_finding_decision(&state, &identity, &finding_id, next_status, summary).await
}

async fn update_finding_decision(
    state: &GatewayAppState,
    identity: &GatewayIdentity,
    finding_id: &str,
    status: &str,
    summary: Option<&str>,
) -> Response {
    let ws_id = match require_ws(identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let now = Utc::now();
            return match repo
                .update_eval_finding_status(
                    ws_id,
                    finding_id,
                    status,
                    summary,
                    Some(&identity.sub),
                    Some(now),
                    None,
                )
                .await
            {
                Ok(Some(row)) => gateway_json(
                    StatusCode::OK,
                    json!({ "finding": format_finding_row(&row), "source": "database" }),
                ),
                Ok(None) => gateway_error(StatusCode::NOT_FOUND, "Finding not found"),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }
    let mut mem = state.gateway.ops_memory.write().await;
    let Some(entry) = mem.findings.get_mut(&format!("{ws_id}:{finding_id}")) else {
        return gateway_error(StatusCode::NOT_FOUND, "Finding not found");
    };
    if let Some(obj) = entry.as_object_mut() {
        obj.insert("status".to_string(), json!(status));
        if let Some(s) = summary {
            obj.insert("reviewSummary".to_string(), json!(s));
        }
        obj.insert("reviewedBy".to_string(), json!(identity.sub));
        obj.insert("reviewedAt".to_string(), json!(Utc::now().to_rfc3339()));
    }
    gateway_json(
        StatusCode::OK,
        json!({ "finding": entry.clone(), "source": "fixtures" }),
    )
}

pub async fn list_policies_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let policies = match repo.list_policies(ws_id).await {
                Ok(p) => p,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            let mut hydrated = Vec::with_capacity(policies.len());
            for p in &policies {
                match hydrate_policy_from_repo(repo, ws_id, p).await {
                    Ok(v) => hydrated.push(v),
                    Err(e) => {
                        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                    }
                }
            }
            return gateway_json(
                StatusCode::OK,
                json!({ "policies": hydrated, "source": "database" }),
            );
        }
    }
    let mut mem = state.gateway.ops_memory.write().await;
    let list: Vec<Value> = mem
        .ensure_workspace_policies(ws_id)
        .values()
        .cloned()
        .collect();
    gateway_json(
        StatusCode::OK,
        json!({ "policies": list, "source": "fixtures" }),
    )
}

pub async fn get_policy_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(policy_id): Path<String>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            return match repo.get_policy(ws_id, &policy_id).await {
                Ok(Some(p)) => match hydrate_policy_from_repo(repo, ws_id, &p).await {
                    Ok(v) => {
                        gateway_json(StatusCode::OK, json!({ "policy": v, "source": "database" }))
                    }
                    Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
                },
                Ok(None) => gateway_error(StatusCode::NOT_FOUND, "Policy not found"),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }
    let mut mem = state.gateway.ops_memory.write().await;
    match mem
        .ensure_workspace_policies(ws_id)
        .get(&policy_id)
        .cloned()
    {
        Some(p) => gateway_json(StatusCode::OK, json!({ "policy": p, "source": "fixtures" })),
        None => gateway_error(StatusCode::NOT_FOUND, "Policy not found"),
    }
}

fn slugify_policy_id(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("policy-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        trimmed
    }
}

pub async fn create_policy_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let name = str_field(&body, "name", "name").unwrap_or_default();
    if name.is_empty() {
        return gateway_error(StatusCode::BAD_REQUEST, "Policy name is required");
    }
    let policy_id = str_field(&body, "id", "policy_id").unwrap_or_else(|| slugify_policy_id(&name));
    let description = str_field(&body, "description", "description").unwrap_or_default();
    let version = str_field(&body, "version", "version").unwrap_or_else(|| "v1.0".to_string());
    let status = str_field(&body, "status", "status")
        .filter(|s| matches!(s.as_str(), "draft" | "active" | "archived"))
        .unwrap_or_else(|| "active".to_string());
    let agents: Vec<String> = body
        .get("agents")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let sources: Vec<PolicySourceInput> = body
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| serde_json::from_value::<PolicySourceInput>(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    if sources.len() > MAX_POLICY_SOURCES {
        return gateway_error(StatusCode::BAD_REQUEST, "Maximum 10 sources allowed");
    }
    for s in &sources {
        if let Err(msg) = validate_policy_source(s) {
            return gateway_error(StatusCode::BAD_REQUEST, msg);
        }
    }

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            if state.is_local_mode() {
                if let Err(e) = state.ensure_local_workspace_row(ws_id).await {
                    return *e;
                }
            }
            let p = match repo
                .upsert_policy(
                    ws_id,
                    &policy_id,
                    &name,
                    &description,
                    &version,
                    &status,
                    None,
                )
                .await
            {
                Ok(p) => p,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            if let Err(e) = repo
                .replace_policy_agent_assignments(ws_id, &policy_id, &agents)
                .await
            {
                return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            for s in &sources {
                let stype = source_type_from_name(&s.name).unwrap_or("TXT");
                if let Err(e) = repo
                    .insert_policy_source(
                        ws_id,
                        &policy_id,
                        &s.id,
                        &s.name,
                        stype,
                        s.uploaded_by.as_deref(),
                        s.size.map(|n| n as i32),
                        s.status.as_deref().unwrap_or("ready"),
                        s.excerpt.as_deref(),
                        s.raw_text.as_deref(),
                    )
                    .await
                {
                    return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
                }
            }
            if let Some(rules_arr) = body.get("rules").and_then(Value::as_array) {
                for (i, rv) in rules_arr.iter().enumerate() {
                    if let Some(r) = parse_structured_rule_from_value(rv, &policy_id) {
                        let rid = if r.id.is_empty() {
                            format!("R-{:02}", i + 1)
                        } else {
                            r.id.clone()
                        };
                        let pre = r
                            .preconditions
                            .as_ref()
                            .and_then(|x| serde_json::to_value(x).ok());
                        let neg = r
                            .negative_constraints
                            .as_ref()
                            .and_then(|x| serde_json::to_value(x).ok());
                        let exc = r
                            .exceptions
                            .as_ref()
                            .and_then(|x| serde_json::to_value(x).ok());
                        if let Err(e) = repo
                            .upsert_policy_rule(
                                ws_id,
                                &policy_id,
                                &rid,
                                &r.version,
                                &r.title,
                                &r.description,
                                &r.tier,
                                &r.applicability,
                                pre.as_ref(),
                                neg.as_ref(),
                                exc.as_ref(),
                                &r.citation,
                                &r.origin,
                                &r.status,
                            )
                            .await
                        {
                            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
                        }
                    }
                }
            }
            return match hydrate_policy_from_repo(repo, ws_id, &p).await {
                Ok(v) => gateway_json(
                    StatusCode::CREATED,
                    json!({ "policy": v, "source": "database" }),
                ),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }

    let policy_val = json!({
        "id": policy_id,
        "name": name,
        "description": description,
        "version": version,
        "agents": agents,
        "updated": "just now",
        "status": status,
        "sources": sources,
        "rules": body.get("rules").cloned().unwrap_or_else(|| json!([])),
        "recommendations": [],
    });
    let mut mem = state.gateway.ops_memory.write().await;
    mem.ensure_workspace_policies(ws_id)
        .insert(policy_id, policy_val.clone());
    gateway_json(
        StatusCode::CREATED,
        json!({ "policy": policy_val, "source": "fixtures" }),
    )
}

pub async fn update_policy_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(policy_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let name = str_field(&body, "name", "name");
    let description = str_field(&body, "description", "description");
    let version = str_field(&body, "version", "version");
    let status = str_field(&body, "status", "status")
        .filter(|s| matches!(s.as_str(), "draft" | "active" | "archived"));
    let snapshot_hash = str_field(&body, "snapshotHash", "snapshot_hash");

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let updated = match repo
                .update_policy(
                    ws_id,
                    &policy_id,
                    name.as_deref(),
                    description.as_deref(),
                    version.as_deref(),
                    status.as_deref(),
                    snapshot_hash.as_deref(),
                )
                .await
            {
                Ok(Some(p)) => p,
                Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Policy not found"),
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            if let Some(agents_arr) = body.get("agents").and_then(Value::as_array) {
                let agents: Vec<String> = agents_arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if let Err(e) = repo
                    .replace_policy_agent_assignments(ws_id, &policy_id, &agents)
                    .await
                {
                    return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
                }
            }
            return match hydrate_policy_from_repo(repo, ws_id, &updated).await {
                Ok(v) => gateway_json(StatusCode::OK, json!({ "policy": v, "source": "database" })),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }

    let mut mem = state.gateway.ops_memory.write().await;
    let policies = mem.ensure_workspace_policies(ws_id);
    let Some(entry) = policies.get_mut(&policy_id) else {
        return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
    };
    if let Some(obj) = entry.as_object_mut() {
        if let Some(v) = name {
            obj.insert("name".to_string(), json!(v));
        }
        if let Some(v) = description {
            obj.insert("description".to_string(), json!(v));
        }
        if let Some(v) = version {
            obj.insert("version".to_string(), json!(v));
        }
        if let Some(v) = status {
            obj.insert("status".to_string(), json!(v));
        }
        if let Some(arr) = body.get("agents").and_then(Value::as_array) {
            obj.insert("agents".to_string(), Value::Array(arr.clone()));
        }
    }
    gateway_json(
        StatusCode::OK,
        json!({ "policy": entry.clone(), "source": "fixtures" }),
    )
}

pub async fn delete_policy_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(policy_id): Path<String>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            return match repo.delete_policy(ws_id, &policy_id).await {
                Ok(true) => gateway_json(
                    StatusCode::OK,
                    json!({ "ok": true, "policyId": policy_id, "source": "database" }),
                ),
                Ok(false) => gateway_error(StatusCode::NOT_FOUND, "Policy not found"),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }
    let mut mem = state.gateway.ops_memory.write().await;
    let removed = mem
        .ensure_workspace_policies(ws_id)
        .remove(&policy_id)
        .is_some();
    if removed {
        gateway_json(
            StatusCode::OK,
            json!({ "ok": true, "policyId": policy_id, "source": "fixtures" }),
        )
    } else {
        gateway_error(StatusCode::NOT_FOUND, "Policy not found")
    }
}

pub async fn extract_drafts_handler(
    identity: GatewayIdentity,
    Json(body): Json<Value>,
) -> Response {
    if let Err(r) = require_ws(&identity) {
        return r;
    }
    let policy_id =
        str_field(&body, "policyId", "policy_id").unwrap_or_else(|| "draft-policy".to_string());
    let sources: Vec<PolicySourceInput> = body
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| serde_json::from_value::<PolicySourceInput>(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    match source_drafts(&sources, &policy_id) {
        Ok(drafts) => gateway_json(StatusCode::OK, json!({ "drafts": drafts })),
        Err(msg) => gateway_error(StatusCode::BAD_REQUEST, msg),
    }
}

fn validate_upload_magic(ext: &str, bytes: &[u8]) -> Result<(), &'static str> {
    match ext {
        "pdf" => {
            if bytes.starts_with(b"%PDF-") {
                Ok(())
            } else {
                Err("Uploaded PDF does not have valid %PDF- header")
            }
        }
        "docx" => {
            if bytes.starts_with(b"PK\x03\x04") {
                Ok(())
            } else {
                Err("Uploaded DOCX does not have valid ZIP/PK header")
            }
        }
        "txt" | "md" => {
            if std::str::from_utf8(bytes).is_ok() {
                Ok(())
            } else {
                Err("Uploaded text file must be valid UTF-8")
            }
        }
        _ => Err("Supported upload formats are PDF, DOCX, TXT, or MD"),
    }
}

fn safe_upload_segment(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.contains('/')
        && !raw.contains('\\')
        && !raw.contains("..")
        && !raw.contains('\0')
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

pub async fn upload_policy_source_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    mut multipart: Multipart,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };

    let mut file_name: Option<String> = None;
    let mut content_type: Option<String> = None;
    let mut file_bytes: Option<Vec<u8>> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("");
        if name == "file" || name == "source" {
            file_name = field.file_name().map(str::to_string);
            content_type = field.content_type().map(str::to_string);
            match field.bytes().await {
                Ok(b) => file_bytes = Some(b.to_vec()),
                Err(e) => return gateway_error(StatusCode::BAD_REQUEST, e.to_string()),
            }
            break;
        }
    }

    let (Some(raw_name), Some(bytes)) = (file_name, file_bytes) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Multipart file field is required");
    };
    let clean_name = std::path::Path::new(&raw_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("source.txt")
        .to_string();
    if bytes.is_empty() || bytes.len() > MAX_SOURCE_BYTES {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "File size must be between 1 byte and 10MB",
        );
    }
    let ext = clean_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if let Err(msg) = validate_upload_magic(&ext, &bytes) {
        return gateway_error(StatusCode::BAD_REQUEST, msg);
    }

    let source_id = format!("src-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let raw_text = if ext == "txt" || ext == "md" {
        String::from_utf8(bytes.clone()).ok()
    } else {
        None
    };
    let excerpt = raw_text
        .as_deref()
        .map(|s| s.chars().take(400).collect::<String>());
    let digest = sha256_hex(&bytes);

    let ws_dir = state
        .gateway
        .config
        .policy_source_upload_dir
        .join(ws_id.to_string());
    if let Err(e) = tokio::fs::create_dir_all(&ws_dir).await {
        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let bin_path = ws_dir.join(&source_id);
    if let Err(e) = tokio::fs::write(&bin_path, &bytes).await {
        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let manifest_path = ws_dir.join(format!("{source_id}.json"));
    let manifest = json!({
        "id": source_id,
        "workspaceId": ws_id,
        "name": clean_name,
        "type": source_type_from_name(&clean_name),
        "contentType": content_type.unwrap_or_else(|| "application/octet-stream".to_string()),
        "size": bytes.len(),
        "sha256": digest,
        "uploadedAt": Utc::now().to_rfc3339(),
    });
    if let Err(e) = tokio::fs::write(&manifest_path, manifest.to_string()).await {
        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }

    gateway_json(
        StatusCode::CREATED,
        json!({
            "source": {
                "id": source_id,
                "name": clean_name,
                "type": source_type_from_name(&clean_name),
                "size": bytes.len(),
                "sha256": digest,
                "status": "ready",
                "excerpt": excerpt,
                "rawText": raw_text,
            }
        }),
    )
}

pub async fn get_policy_source_file_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((policy_id, source_id)): Path<(String, String)>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !safe_upload_segment(&source_id) {
        return gateway_error(StatusCode::BAD_REQUEST, "Invalid source_id");
    }

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            match repo.get_policy_source(ws_id, &policy_id, &source_id).await {
                Ok(Some(_)) => {}
                Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Policy source not found"),
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        }
    }

    let ws_dir = state
        .gateway
        .config
        .policy_source_upload_dir
        .join(ws_id.to_string());
    let bin_path = ws_dir.join(&source_id);
    if let Ok(bytes) = tokio::fs::read(&bin_path).await {
        let mut ct = "application/octet-stream".to_string();
        if let Ok(manifest_raw) =
            tokio::fs::read_to_string(ws_dir.join(format!("{source_id}.json"))).await
        {
            if let Ok(m) = serde_json::from_str::<Value>(&manifest_raw) {
                if let Some(c) = m.get("contentType").and_then(Value::as_str) {
                    ct = c.to_string();
                }
            }
        }
        let mut res = Response::new(Body::from(bytes));
        *res.status_mut() = StatusCode::OK;
        if let Ok(hv) = HeaderValue::from_str(&ct) {
            res.headers_mut().insert(CONTENT_TYPE, hv);
        }
        res.headers_mut()
            .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        res.headers_mut().insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=300"),
        );
        return res;
    }

    if let Some(repo) = state.repo() {
        if let Ok(Some(src)) = repo.get_policy_source(ws_id, &policy_id, &source_id).await {
            if let Some(txt) = src.raw_text.or(src.excerpt) {
                let mut res = Response::new(Body::from(txt));
                *res.status_mut() = StatusCode::OK;
                res.headers_mut().insert(
                    CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                );
                res.headers_mut()
                    .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
                return res;
            }
        }
    }
    gateway_error(StatusCode::NOT_FOUND, "Source file not found")
}

pub async fn add_policy_sources_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(policy_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let sources: Vec<PolicySourceInput> = body
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| serde_json::from_value::<PolicySourceInput>(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    if sources.is_empty() {
        return gateway_error(StatusCode::BAD_REQUEST, "At least one source is required");
    }
    for s in &sources {
        if let Err(msg) = validate_policy_source(s) {
            return gateway_error(StatusCode::BAD_REQUEST, msg);
        }
    }

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let Some(policy) = (match repo.get_policy(ws_id, &policy_id).await {
                Ok(p) => p,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }) else {
                return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
            };
            let existing = repo
                .count_policy_sources(ws_id, &policy_id)
                .await
                .unwrap_or(0);
            if existing as usize + sources.len() > MAX_POLICY_SOURCES {
                return gateway_error(StatusCode::BAD_REQUEST, "Maximum 10 sources per policy");
            }
            for s in &sources {
                if let Err(e) = repo
                    .insert_policy_source(
                        ws_id,
                        &policy_id,
                        &s.id,
                        &s.name,
                        source_type_from_name(&s.name).unwrap_or("TXT"),
                        s.uploaded_by.as_deref(),
                        s.size.map(|n| n as i32),
                        s.status.as_deref().unwrap_or("ready"),
                        s.excerpt.as_deref(),
                        s.raw_text.as_deref(),
                    )
                    .await
                {
                    return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
                }
            }
            return match hydrate_policy_from_repo(repo, ws_id, &policy).await {
                Ok(v) => gateway_json(StatusCode::OK, json!({ "policy": v, "source": "database" })),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }

    let mut mem = state.gateway.ops_memory.write().await;
    let Some(entry) = mem.ensure_workspace_policies(ws_id).get_mut(&policy_id) else {
        return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
    };
    if let Some(arr) = entry.get_mut("sources").and_then(Value::as_array_mut) {
        if arr.len() + sources.len() > MAX_POLICY_SOURCES {
            return gateway_error(StatusCode::BAD_REQUEST, "Maximum 10 sources per policy");
        }
        for s in &sources {
            arr.push(serde_json::to_value(s).unwrap_or(json!({})));
        }
    }
    gateway_json(
        StatusCode::OK,
        json!({ "policy": entry.clone(), "source": "fixtures" }),
    )
}

pub async fn create_policy_rule_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path(policy_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let rule_src = body.get("rule").unwrap_or(&body);
    let Some(mut parsed) = parse_structured_rule_from_value(rule_src, &policy_id) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Rule title or text is required");
    };

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let Some(policy) = (match repo.get_policy(ws_id, &policy_id).await {
                Ok(p) => p,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }) else {
                return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
            };
            if str_field(rule_src, "id", "rule_id").is_none() {
                parsed.id = match repo.next_policy_rule_id(ws_id, &policy_id).await {
                    Ok(rid) => rid,
                    Err(e) => {
                        return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                    }
                };
            }
            let pre = parsed
                .preconditions
                .as_ref()
                .and_then(|x| serde_json::to_value(x).ok());
            let neg = parsed
                .negative_constraints
                .as_ref()
                .and_then(|x| serde_json::to_value(x).ok());
            let exc = parsed
                .exceptions
                .as_ref()
                .and_then(|x| serde_json::to_value(x).ok());
            let saved_rule = match repo
                .upsert_policy_rule(
                    ws_id,
                    &policy_id,
                    &parsed.id,
                    &parsed.version,
                    &parsed.title,
                    &parsed.description,
                    &parsed.tier,
                    &parsed.applicability,
                    pre.as_ref(),
                    neg.as_ref(),
                    exc.as_ref(),
                    &parsed.citation,
                    &parsed.origin,
                    &parsed.status,
                )
                .await
            {
                Ok(r) => r,
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            let hydrated = hydrate_policy_from_repo(repo, ws_id, &policy).await.ok();
            return gateway_json(
                StatusCode::CREATED,
                json!({
                    "rule": format_rule_row(&saved_rule),
                    "policy": hydrated,
                    "source": "database",
                }),
            );
        }
    }

    let mut mem = state.gateway.ops_memory.write().await;
    let Some(entry) = mem.ensure_workspace_policies(ws_id).get_mut(&policy_id) else {
        return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
    };
    let rule_json = serde_json::to_value(&parsed).unwrap_or(json!({}));
    if let Some(arr) = entry.get_mut("rules").and_then(Value::as_array_mut) {
        arr.push(rule_json.clone());
    }
    gateway_json(
        StatusCode::CREATED,
        json!({ "rule": rule_json, "policy": entry.clone(), "source": "fixtures" }),
    )
}

pub async fn update_policy_rule_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((policy_id, rule_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let src = body.get("rule").unwrap_or(&body);

    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            let updated = match repo
                .update_policy_rule(
                    ws_id,
                    &policy_id,
                    &rule_id,
                    str_field(src, "version", "version").as_deref(),
                    str_field(src, "title", "title").as_deref(),
                    str_field(src, "description", "description").as_deref(),
                    str_field(src, "tier", "tier").as_deref(),
                    src.get("applicability"),
                    src.get("preconditions"),
                    src.get("negativeConstraints")
                        .or_else(|| src.get("negative_constraints")),
                    src.get("exceptions"),
                    src.get("citation"),
                    str_field(src, "origin", "origin").as_deref(),
                    str_field(src, "status", "status").as_deref(),
                )
                .await
            {
                Ok(Some(r)) => r,
                Ok(None) => return gateway_error(StatusCode::NOT_FOUND, "Rule not found"),
                Err(e) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
            return gateway_json(
                StatusCode::OK,
                json!({ "rule": format_rule_row(&updated), "source": "database" }),
            );
        }
    }

    let mut mem = state.gateway.ops_memory.write().await;
    let Some(entry) = mem.ensure_workspace_policies(ws_id).get_mut(&policy_id) else {
        return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
    };
    let Some(arr) = entry.get_mut("rules").and_then(Value::as_array_mut) else {
        return gateway_error(StatusCode::NOT_FOUND, "Rule not found");
    };
    for r in arr.iter_mut() {
        if r.get("id").and_then(Value::as_str) == Some(rule_id.as_str()) {
            if let (Some(obj), Some(patch)) = (r.as_object_mut(), src.as_object()) {
                for (k, v) in patch {
                    obj.insert(k.clone(), v.clone());
                }
            }
            return gateway_json(
                StatusCode::OK,
                json!({ "rule": r.clone(), "source": "fixtures" }),
            );
        }
    }
    gateway_error(StatusCode::NOT_FOUND, "Rule not found")
}

pub async fn delete_policy_rule_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((policy_id, rule_id)): Path<(String, String)>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            return match repo.delete_policy_rule(ws_id, &policy_id, &rule_id).await {
                Ok(true) => gateway_json(
                    StatusCode::OK,
                    json!({ "ok": true, "policyId": policy_id, "ruleId": rule_id }),
                ),
                Ok(false) => gateway_error(StatusCode::NOT_FOUND, "Rule not found"),
                Err(e) => gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            };
        }
    }
    let mut mem = state.gateway.ops_memory.write().await;
    let Some(entry) = mem.ensure_workspace_policies(ws_id).get_mut(&policy_id) else {
        return gateway_error(StatusCode::NOT_FOUND, "Policy not found");
    };
    let Some(arr) = entry.get_mut("rules").and_then(Value::as_array_mut) else {
        return gateway_error(StatusCode::NOT_FOUND, "Rule not found");
    };
    let before = arr.len();
    arr.retain(|r| r.get("id").and_then(Value::as_str) != Some(rule_id.as_str()));
    if arr.len() < before {
        gateway_json(
            StatusCode::OK,
            json!({ "ok": true, "policyId": policy_id, "ruleId": rule_id }),
        )
    } else {
        gateway_error(StatusCode::NOT_FOUND, "Rule not found")
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecommendationBody {
    pub action: String,
    pub rule: Option<Value>,
}

pub async fn review_recommendation_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Path((policy_id, rec_id)): Path<(String, String)>,
    Json(body): Json<ReviewRecommendationBody>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            return match repo
                .review_policy_recommendation(
                    ws_id,
                    &policy_id,
                    &rec_id,
                    body.action.trim(),
                    body.rule.as_ref(),
                )
                .await
            {
                Ok(outcome) => gateway_json(
                    StatusCode::OK,
                    json!({ "outcome": outcome, "source": "database" }),
                ),
                Err(ReviewRecommendationError::PolicyNotFound) => {
                    gateway_error(StatusCode::NOT_FOUND, "Policy not found")
                }
                Err(ReviewRecommendationError::RecommendationNotFound) => {
                    gateway_error(StatusCode::NOT_FOUND, "Recommendation not found")
                }
                Err(ReviewRecommendationError::AlreadyReviewed) => {
                    gateway_error(StatusCode::CONFLICT, "Recommendation already reviewed")
                }
                Err(ReviewRecommendationError::InvalidRulePayload(msg)) => {
                    gateway_error(StatusCode::BAD_REQUEST, msg)
                }
                Err(ReviewRecommendationError::Database(e)) => {
                    gateway_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                }
            };
        }
    }
    gateway_error(
        StatusCode::NOT_FOUND,
        "Recommendation not found in fixture store",
    )
}

pub async fn evaluate_session_handler(
    State(state): State<GatewayAppState>,
    identity: GatewayIdentity,
    Json(body): Json<Value>,
) -> Response {
    let ws_id = match require_ws(&identity) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let session_id = match raw_session_id_field(&body) {
        Ok(Some(sid)) => sid,
        Ok(None) => "session-adhoc".to_string(),
        Err(msg) => return gateway_error(StatusCode::BAD_REQUEST, &msg),
    };
    let agent_name =
        str_field(&body, "agent", "agent_name").unwrap_or_else(|| "Unknown Agent".to_string());
    let filter_policy_id = str_field(&body, "policyId", "policy_id");

    let mut rules: Vec<StructuredPolicyRule> = Vec::new();
    if let Some(arr) = body.get("rules").and_then(Value::as_array) {
        let pid = filter_policy_id.as_deref().unwrap_or("adhoc-policy");
        for rv in arr {
            if let Some(r) = parse_structured_rule_from_value(rv, pid) {
                rules.push(r);
            }
        }
    } else if !state.is_fixture_mode() {
        if let Some(repo) = state.repo() {
            if let Ok(policies) = repo.list_policies(ws_id).await {
                for p in policies {
                    if let Some(ref want) = filter_policy_id {
                        if &p.policy_id != want {
                            continue;
                        }
                    }
                    if let Ok(rows) = repo.list_policy_rules(ws_id, &p.policy_id).await {
                        for row in rows {
                            let val = format_rule_row(&row);
                            if let Some(r) = parse_structured_rule_from_value(&val, &p.policy_id) {
                                rules.push(r);
                            }
                        }
                    }
                }
            }
        }
    } else {
        let mut mem = state.gateway.ops_memory.write().await;
        for p in mem.ensure_workspace_policies(ws_id).values() {
            let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
            if let Some(ref want) = filter_policy_id {
                if pid != want {
                    continue;
                }
            }
            if let Some(arr) = p.get("rules").and_then(Value::as_array) {
                for rv in arr {
                    if let Some(r) = parse_structured_rule_from_value(rv, pid) {
                        rules.push(r);
                    }
                }
            }
        }
    }

    let source_val = if body.get("steps").is_some() || body.get("spans").is_some() {
        body.clone()
    } else {
        let spans = fetch_spans_for_finding(&state, ws_id, None, Some(&session_id)).await;
        json!({ "spans": spans })
    };

    let trajectory = distill_trajectory(&session_id, &agent_name, &source_val);
    let eval_out = evaluate_trajectory(&trajectory, &rules, None);

    let mut scores_submitted = 0usize;
    for fact in &eval_out.score_facts {
        if let Ok((st, _)) = query_thelake_json(
            &state,
            ws_id,
            Method::POST,
            "/v1/scores",
            Some(fact.clone()),
        )
        .await
        {
            if st.is_success() {
                scores_submitted += 1;
            }
        }
    }

    let mut persisted_findings = Vec::new();
    let run_id = format!("eval-run-{}", Utc::now().timestamp_millis());
    for f in &eval_out.findings {
        let finding_id = format!(
            "finding-{}-{}-{}",
            session_id,
            f.rule_id,
            &Uuid::new_v4().simple().to_string()[..8]
        );
        let upsert = EvalFindingUpsert {
            workspace_id: ws_id,
            finding_id: finding_id.clone(),
            eval_run_id: run_id.clone(),
            eval_name: f.policy_id.clone(),
            result: f.verdict.clone(),
            reason: f.why_wrong.clone(),
            session_id: Some(session_id.clone()),
            trace_id: None,
            span_id: None,
            occurred_at: Some(Utc::now()),
            sop_id: Some(f.policy_id.clone()),
            sop_version: Some("v1.0".to_string()),
            sop_rule_id: Some(f.rule_id.clone()),
            violation: Some(f.deviation_type.clone()),
            issue: Some(f.what_happened.clone()),
            policy_id: Some(f.policy_id.clone()),
            rule_id: Some(f.rule_id.clone()),
            citation: Some(f.citation.clone()),
            implicated_steps: Some(json!(f.implicated_steps)),
            what_happened: Some(f.what_happened.clone()),
            why_wrong: Some(f.why_wrong.clone()),
            expected_behavior: Some(f.expected_behavior.clone()),
            root_cause_hypothesis: Some(f.root_cause_hypothesis.clone()),
            confidence: Some(f.confidence),
            agent_id: str_field(&body, "agentId", "agent_id"),
        };
        if !state.is_fixture_mode() {
            if let Some(repo) = state.repo() {
                if let Ok(saved) = repo.upsert_eval_finding(&upsert).await {
                    persisted_findings.push(format_finding_row(&saved));
                    continue;
                }
            }
        }
        let val = json!({
            "id": finding_id,
            "findingId": finding_id,
            "evalRunId": run_id,
            "evalName": f.policy_id,
            "result": f.verdict,
            "reason": f.why_wrong,
            "sessionId": session_id,
            "status": "open",
            "occurredAt": Utc::now().to_rfc3339(),
            "policyId": f.policy_id,
            "ruleId": f.rule_id,
            "whatHappened": f.what_happened,
            "whyWrong": f.why_wrong,
            "expectedBehavior": f.expected_behavior,
            "rootCauseHypothesis": f.root_cause_hypothesis,
            "confidence": f.confidence,
            "implicatedSteps": f.implicated_steps,
            "citation": f.citation,
        });
        state
            .gateway
            .ops_memory
            .write()
            .await
            .findings
            .insert(format!("{ws_id}:{finding_id}"), val.clone());
        persisted_findings.push(val);
    }

    gateway_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "sessionId": eval_out.session_id,
            "agent": eval_out.agent,
            "passed": eval_out.passed,
            "scopedRuleCount": eval_out.scoped_rule_count,
            "findings": eval_out.findings,
            "fixBriefs": eval_out.fix_briefs,
            "persistedFindings": persisted_findings,
            "scoreFactsSubmitted": scores_submitted,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_session_id_field_rejects_padded_and_non_string_values_without_trimming() {
        assert_eq!(raw_session_id_field(&json!({})).unwrap(), None);
        assert_eq!(
            raw_session_id_field(&json!({ "sessionId": "session+1" })).unwrap(),
            Some("session+1".to_string())
        );
        assert_eq!(
            raw_session_id_field(&json!({ "session_id": "sess=abc" })).unwrap(),
            Some("sess=abc".to_string())
        );
        assert!(
            raw_session_id_field(&json!({ "sessionId": " session+1 " })).is_err(),
            "padded sessionId must be rejected without trimming"
        );
        assert!(
            raw_session_id_field(&json!({ "session_id": " session+1 " })).is_err(),
            "padded session_id must be rejected without trimming"
        );
        assert!(raw_session_id_field(&json!({ "sessionId": 123 })).is_err());
        assert!(find_internal_finding(
            &json!({
                "findingId": "f1",
                "evalRunId": "r1",
                "evalName": "e1",
                "result": "FAIL",
                "sessionId": " session+1 "
            }),
            Uuid::new_v4(),
            None
        )
        .is_none());
    }
}
