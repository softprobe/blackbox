SELECT finding_id, workspace_id, eval_run_id, eval_name, result, reason, session_id, trace_id, span_id,
       status, review_summary, reviewed_by, reviewed_at, alerted_at, occurred_at, created_at, updated_at,
       sop_id, sop_version, sop_rule_id, violation, issue, policy_id, rule_id, citation,
       implicated_steps, what_happened, why_wrong, expected_behavior, root_cause_hypothesis,
       confidence::double precision AS confidence, agent_id
FROM eval_findings
WHERE workspace_id = $1
  AND ($2::text IS NULL OR status = $2)
  AND ($3::text IS NULL OR eval_name = $3)
ORDER BY occurred_at DESC
LIMIT $4
