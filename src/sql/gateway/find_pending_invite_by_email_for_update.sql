SELECT id, workspace_id, email, role, status, expires_at, last_sent_at, last_send_status, last_send_error, created_at
FROM workspace_invites
WHERE workspace_id = $1
  AND email_normalized = $2
  AND status = 'pending'
LIMIT 1
FOR UPDATE
