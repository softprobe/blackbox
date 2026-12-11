UPDATE workspace_invites
SET email = $3,
    role = $4,
    invited_by = $5,
    token_hash = $6,
    expires_at = $7,
    last_sent_at = NULL,
    last_send_status = 'pending',
    last_send_error = NULL,
    updated_at = now()
WHERE workspace_id = $1
  AND id = $2
RETURNING id, workspace_id, email, role, status, expires_at, last_sent_at, last_send_status, last_send_error, created_at
