UPDATE policy_recommendations
SET status = 'approved',
    approved_rule_id = $4
WHERE workspace_id = $1
  AND policy_id = $2
  AND recommendation_id = $3
