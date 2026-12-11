SELECT k.key_id, k.name, k.workspace_id, k.created_by
FROM workspace_ingestion_keys k
JOIN workspaces w ON w.id = k.workspace_id
WHERE k.key_hash = $1
  AND k.revoked_at IS NULL
  AND w.status = 'active'
LIMIT 1
