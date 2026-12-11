SELECT agent_id, workspace_id, name, framework, environment, capture, last_capture, slack_channel,
       ingestion_key_prefix, created_at, updated_at
FROM agents
WHERE workspace_id = $1
ORDER BY created_at DESC, agent_id ASC
