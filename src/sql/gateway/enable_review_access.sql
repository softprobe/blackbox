INSERT INTO workspace_review_access (workspace_id)
SELECT m.workspace_id FROM workspace_members AS m
JOIN workspaces AS w ON w.id = m.workspace_id
WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.role = 'owner'
  AND m.status = 'active' AND w.status = 'active'
ON CONFLICT (workspace_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id
RETURNING workspace_id
