SELECT key_id, workspace_id, name, is_default, key_prefix, key_ciphertext
FROM workspace_ingestion_keys
WHERE workspace_id = $1
  AND key_id = $2
  AND revoked_at IS NULL
LIMIT 1
