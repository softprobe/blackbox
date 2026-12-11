SELECT user_id, role, status, joined_at
FROM workspace_members
WHERE workspace_id = $1
  AND user_id = $2
LIMIT 1
