SELECT id
FROM workspaces
WHERE created_by = $1
LIMIT 1
