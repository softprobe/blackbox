UPDATE agents
SET ingestion_key_hash = $3,
    ingestion_key_prefix = $4,
    ingestion_key_ciphertext = $5,
    capture = CASE WHEN $6 THEN 'setup-required' ELSE capture END,
    updated_at = now()
WHERE workspace_id = $1
  AND agent_id = $2
RETURNING agent_id, workspace_id, name, framework, environment, capture, last_capture, slack_channel,
          ingestion_key_prefix, created_at, updated_at
