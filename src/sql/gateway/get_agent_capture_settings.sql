SELECT workspace_id, agent_id, name, environment, status, settings, created_at, updated_at
FROM agent_capture_settings
WHERE workspace_id = $1
  AND agent_id = $2
LIMIT 1
