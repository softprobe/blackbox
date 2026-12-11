SELECT id, name, status
FROM workspaces
WHERE id = $1
  AND status = 'active'
LIMIT 1
