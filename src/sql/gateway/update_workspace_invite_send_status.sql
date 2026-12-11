UPDATE workspace_invites
SET last_send_status = $3,
    last_send_error = $4,
    last_sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE last_sent_at END,
    updated_at = now()
WHERE workspace_id = $1
  AND id = $2
