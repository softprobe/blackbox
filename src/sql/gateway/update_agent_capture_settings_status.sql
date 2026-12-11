UPDATE agent_capture_settings
SET status = $3, updated_at = now()
WHERE workspace_id = $1
  AND agent_id = $2
RETURNING workspace_id, agent_id, name, environment, status, settings, created_at, updated_at
