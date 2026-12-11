UPDATE eval_findings
SET status = $3,
    review_summary = COALESCE($4, review_summary),
    reviewed_by = COALESCE($5, reviewed_by),
    reviewed_at = COALESCE($6, reviewed_at),
    alerted_at = COALESCE($7, alerted_at),
    updated_at = now()
WHERE workspace_id = $1
  AND finding_id = $2
RETURNING finding_id, workspace_id, eval_run_id, eval_name, result, reason, session_id, trace_id, span_id,
          status, review_summary, reviewed_by, reviewed_at, alerted_at, occurred_at, created_at, updated_at,
          sop_id, sop_version, sop_rule_id, violation, issue, policy_id, rule_id, citation,
          implicated_steps, what_happened, why_wrong, expected_behavior, root_cause_hypothesis,
          confidence::double precision AS confidence, agent_id
