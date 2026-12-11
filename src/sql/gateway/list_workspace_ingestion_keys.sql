SELECT key_id, workspace_id, name, is_default, key_prefix, created_at, revoked_at
FROM workspace_ingestion_keys
WHERE workspace_id = $1
  AND revoked_at IS NULL
ORDER BY is_default DESC, created_at ASC
