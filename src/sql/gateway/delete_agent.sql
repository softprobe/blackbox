DELETE FROM agents
WHERE workspace_id = $1
  AND agent_id = $2
RETURNING agent_id
