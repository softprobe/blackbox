INSERT INTO agent_instance (
    workspace_id, id, service_name, host, agent_version, agent_status,
    health_state, tags, extend_field, filter_stats, mq_drivers, replay_principal, last_heartbeat, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    agent_version = COALESCE(EXCLUDED.agent_version, agent_instance.agent_version),
    agent_status = EXCLUDED.agent_status,
    health_state = EXCLUDED.health_state,
    tags = CASE WHEN EXCLUDED.tags = '{}'::jsonb THEN agent_instance.tags ELSE EXCLUDED.tags END,
    extend_field = CASE WHEN EXCLUDED.extend_field = '{}'::jsonb THEN agent_instance.extend_field ELSE EXCLUDED.extend_field END,
    filter_stats = CASE WHEN EXCLUDED.filter_stats = '[]'::jsonb THEN agent_instance.filter_stats ELSE EXCLUDED.filter_stats END,
    mq_drivers = EXCLUDED.mq_drivers,
    replay_principal = EXCLUDED.replay_principal,
    last_heartbeat = NOW(),
    updated_at = NOW()
RETURNING workspace_id, id, service_name, host, agent_version, agent_status,
          health_state, tags, extend_field, filter_stats, mq_drivers, replay_principal, last_heartbeat, updated_at
