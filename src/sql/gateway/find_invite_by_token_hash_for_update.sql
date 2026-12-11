SELECT id, workspace_id, email, email_normalized, role, invited_by, status, expires_at, accepted_by
FROM workspace_invites
WHERE token_hash = $1
LIMIT 1
FOR UPDATE
