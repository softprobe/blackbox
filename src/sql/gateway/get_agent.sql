SELECT agent_id, workspace_id, name, framework, environment, capture, last_capture, slack_channel,
       ingestion_key_prefix, created_at, updated_at
FROM agents
WHERE workspace_id = $1
  AND agent_id = $2
LIMIT 1
