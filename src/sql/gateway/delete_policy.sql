DELETE FROM policies
WHERE workspace_id = $1
  AND policy_id = $2
RETURNING policy_id
