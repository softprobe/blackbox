UPDATE slack_alerts
SET status = $3,
    message_ts = $4,
    thread_url = $5,
    error_message = $6,
    sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE sent_at END
WHERE workspace_id = $1
  AND alert_id = $2
RETURNING alert_id, finding_id, workspace_id, team_id, channel_id, message_ts, thread_url,
          summary, actor_type, actor_id, status, error_message, created_at, sent_at
