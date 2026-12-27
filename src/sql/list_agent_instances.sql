SELECT workspace_id, id, service_name, host, agent_version, agent_status,
       health_state, tags, extend_field, filter_stats, mq_drivers, replay_principal, last_heartbeat, updated_at
FROM agent_instance
WHERE workspace_id = $1 AND service_name = $2
ORDER BY id ASC
