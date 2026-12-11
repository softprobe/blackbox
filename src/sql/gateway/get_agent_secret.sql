SELECT agent_id, name, ingestion_key_hash, ingestion_key_prefix, ingestion_key_ciphertext
FROM agents
WHERE workspace_id = $1
  AND agent_id = $2
LIMIT 1
