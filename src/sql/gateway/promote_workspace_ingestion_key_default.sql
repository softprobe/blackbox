UPDATE workspace_ingestion_keys
SET is_default = true
WHERE workspace_id = $1
  AND key_id = $2
  AND revoked_at IS NULL
