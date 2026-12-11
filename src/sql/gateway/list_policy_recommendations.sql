SELECT recommendation_id, policy_id, workspace_id, text, citation, origin, status,
       created_at, rule_draft, approved_rule_id
FROM policy_recommendations
WHERE workspace_id = $1
  AND policy_id = $2
ORDER BY created_at ASC, recommendation_id ASC
