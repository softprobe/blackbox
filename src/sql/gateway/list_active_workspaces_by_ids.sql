SELECT id, name, status
FROM workspaces
WHERE id = ANY($1)
  AND status = 'active'
ORDER BY name ASC
