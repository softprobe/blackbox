WITH prev AS (
    SELECT key_id, name, is_default
    FROM workspace_ingestion_keys
    WHERE workspace_id = $1
      AND key_id = $2
      AND revoked_at IS NULL
    FOR UPDATE
)
UPDATE workspace_ingestion_keys AS k
SET revoked_at = now(), is_default = false
FROM prev
WHERE k.workspace_id = $1
  AND k.key_id = prev.key_id
RETURNING prev.key_id, prev.name, prev.is_default
