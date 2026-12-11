UPDATE agents
SET name = COALESCE($3, name),
    framework = COALESCE($4, framework),
    environment = COALESCE($5, environment),
    capture = COALESCE($6, capture),
    last_capture = COALESCE($7, last_capture),
    slack_channel = CASE WHEN $8 THEN $9 ELSE slack_channel END,
    updated_at = now()
WHERE workspace_id = $1
  AND agent_id = $2
RETURNING agent_id, workspace_id, name, framework, environment, capture, last_capture, slack_channel,
          ingestion_key_prefix, created_at, updated_at
