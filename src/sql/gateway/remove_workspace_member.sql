UPDATE workspace_members
SET status = 'removed', updated_at = now()
WHERE workspace_id = $1
  AND user_id = $2
  AND status = 'active'
  AND role = ANY($3)
RETURNING user_id
