SELECT workspace_id, role
FROM workspace_members
WHERE user_id = $1
  AND status = 'active'
ORDER BY workspace_id ASC
