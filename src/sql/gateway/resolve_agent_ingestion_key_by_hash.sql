SELECT a.agent_id, a.name, a.workspace_id
FROM agents a
JOIN workspaces w ON w.id = a.workspace_id
WHERE a.ingestion_key_hash = $1
  AND w.status = 'active'
LIMIT 1
