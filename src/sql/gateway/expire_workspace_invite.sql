UPDATE workspace_invites
SET status = 'expired', updated_at = now()
WHERE workspace_id = $1
  AND id = $2
