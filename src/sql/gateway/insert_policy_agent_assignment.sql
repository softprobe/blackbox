INSERT INTO policy_agent_assignments (workspace_id, policy_id, agent_id, created_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (workspace_id, policy_id, agent_id) DO NOTHING
