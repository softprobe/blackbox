SELECT 1
FROM auth.users u
JOIN workspace_members m ON m.user_id = u.id
WHERE m.workspace_id = $1
  AND m.status = 'active'
  AND lower(u.email) = $2
LIMIT 1
