UPDATE policy_recommendations
SET status = 'dismissed'
WHERE workspace_id = $1
  AND policy_id = $2
  AND recommendation_id = $3
