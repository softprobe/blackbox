INSERT INTO agent_capture_settings (
    workspace_id, agent_id, name, environment, settings, created_by, created_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, now(), now())
ON CONFLICT (workspace_id, agent_id)
DO UPDATE SET name = EXCLUDED.name,
              environment = EXCLUDED.environment,
              settings = EXCLUDED.settings,
              updated_at = now()
RETURNING workspace_id, agent_id, name, environment, status, settings, created_at, updated_at
