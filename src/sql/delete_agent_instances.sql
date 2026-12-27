DELETE FROM agent_instance
WHERE workspace_id = $1
  AND service_name = $2
  AND ($3::text IS NULL OR host = $3)
