UPDATE workspace_invites
SET status = 'revoked', revoked_at = now(), updated_at = now()
WHERE workspace_id = $1
  AND id = $2
  AND status = 'pending'
RETURNING id
