INSERT INTO slack_alerts (
    workspace_id, finding_id, team_id, channel_id, summary, actor_type, actor_id, status, created_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', now())
RETURNING alert_id, finding_id, workspace_id, team_id, channel_id, message_ts, thread_url,
          summary, actor_type, actor_id, status, error_message, created_at, sent_at
