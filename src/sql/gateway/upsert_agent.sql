INSERT INTO agents (
    workspace_id, agent_id, name, framework, environment, capture, last_capture, slack_channel,
    ingestion_key_hash, ingestion_key_prefix, ingestion_key_ciphertext, created_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now())
ON CONFLICT (workspace_id, agent_id)
DO UPDATE SET name = EXCLUDED.name,
              framework = EXCLUDED.framework,
              environment = EXCLUDED.environment,
              capture = EXCLUDED.capture,
              last_capture = COALESCE(EXCLUDED.last_capture, agents.last_capture),
              slack_channel = EXCLUDED.slack_channel,
              ingestion_key_hash = COALESCE(agents.ingestion_key_hash, EXCLUDED.ingestion_key_hash),
              ingestion_key_prefix = COALESCE(agents.ingestion_key_prefix, EXCLUDED.ingestion_key_prefix),
              ingestion_key_ciphertext = COALESCE(agents.ingestion_key_ciphertext, EXCLUDED.ingestion_key_ciphertext),
              updated_at = now()
RETURNING agent_id, workspace_id, name, framework, environment, capture, last_capture, slack_channel,
          ingestion_key_prefix, created_at, updated_at
