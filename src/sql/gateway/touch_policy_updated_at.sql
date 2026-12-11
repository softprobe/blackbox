UPDATE policies
SET updated_at = now()
WHERE workspace_id = $1
  AND policy_id = $2
