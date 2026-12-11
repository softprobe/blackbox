SELECT recommendation_id, status, approved_rule_id
FROM policy_recommendations
WHERE workspace_id = $1
  AND policy_id = $2
  AND recommendation_id = $3
FOR UPDATE
