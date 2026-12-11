SELECT agent_id
FROM policy_agent_assignments
WHERE workspace_id = $1
  AND policy_id = $2
ORDER BY created_at ASC, agent_id ASC
