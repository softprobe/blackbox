SELECT CASE WHEN r.workspace_id IS NOT NULL AND m.role = 'viewer'
            THEN 'report' ELSE m.role END AS capture_role
FROM workspace_members AS m
JOIN workspaces AS w ON w.id = m.workspace_id
LEFT JOIN workspace_review_access AS r ON r.workspace_id = m.workspace_id
WHERE m.workspace_id = $1 AND m.user_id = $2
  AND m.status = 'active' AND w.status = 'active'
