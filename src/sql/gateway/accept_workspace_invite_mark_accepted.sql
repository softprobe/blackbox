UPDATE workspace_invites
SET status = 'accepted', accepted_at = now(), accepted_by = $3, updated_at = now()
WHERE workspace_id = $1
  AND id = $2
