INSERT INTO workspace_invites (
    workspace_id, email, email_normalized, role, invited_by, token_hash, expires_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING id, workspace_id, email, role, status, expires_at, last_sent_at, last_send_status, last_send_error, created_at
