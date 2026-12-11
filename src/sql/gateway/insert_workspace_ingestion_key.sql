INSERT INTO workspace_ingestion_keys (
    workspace_id, key_id, name, is_default, key_hash, key_prefix, key_ciphertext, created_by, created_at, revoked_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), NULL)
RETURNING key_id, workspace_id, name, is_default, key_prefix, created_at, revoked_at
