SELECT user_id, role, joined_at
FROM workspace_members
WHERE workspace_id = $1
  AND status = 'active'
ORDER BY joined_at ASC NULLS LAST
