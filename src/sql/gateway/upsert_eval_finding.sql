INSERT INTO eval_findings (
    workspace_id, finding_id, eval_run_id, eval_name, result, reason, session_id, trace_id, span_id,
    status, occurred_at, sop_id, sop_version, sop_rule_id, violation, issue, policy_id, rule_id,
    citation, implicated_steps, what_happened, why_wrong, expected_behavior, root_cause_hypothesis,
    confidence, agent_id
)
VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9,
    'open', COALESCE($10, now()), $11, $12, $13, $14, $15, $16, $17,
    $18, $19, $20, $21, $22, $23, $24, $25
)
ON CONFLICT (finding_id)
DO UPDATE SET eval_run_id = EXCLUDED.eval_run_id,
              eval_name = EXCLUDED.eval_name,
              result = EXCLUDED.result,
              reason = EXCLUDED.reason,
              session_id = EXCLUDED.session_id,
              trace_id = EXCLUDED.trace_id,
              span_id = EXCLUDED.span_id,
              sop_id = EXCLUDED.sop_id,
              sop_version = EXCLUDED.sop_version,
              sop_rule_id = EXCLUDED.sop_rule_id,
              violation = EXCLUDED.violation,
              issue = EXCLUDED.issue,
              policy_id = EXCLUDED.policy_id,
              rule_id = EXCLUDED.rule_id,
              citation = EXCLUDED.citation,
              implicated_steps = EXCLUDED.implicated_steps,
              what_happened = EXCLUDED.what_happened,
              why_wrong = EXCLUDED.why_wrong,
              expected_behavior = EXCLUDED.expected_behavior,
              root_cause_hypothesis = EXCLUDED.root_cause_hypothesis,
              confidence = EXCLUDED.confidence,
              agent_id = EXCLUDED.agent_id,
              updated_at = now()
WHERE eval_findings.workspace_id = $1
RETURNING finding_id, workspace_id, eval_run_id, eval_name, result, reason, session_id, trace_id, span_id,
          status, review_summary, reviewed_by, reviewed_at, alerted_at, occurred_at, created_at, updated_at,
          sop_id, sop_version, sop_rule_id, violation, issue, policy_id, rule_id, citation,
          implicated_steps, what_happened, why_wrong, expected_behavior, root_cause_hypothesis,
          confidence::double precision AS confidence, agent_id
