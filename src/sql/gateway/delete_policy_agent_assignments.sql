DELETE FROM policy_agent_assignments
WHERE workspace_id = $1
  AND policy_id = $2
