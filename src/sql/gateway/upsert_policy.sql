INSERT INTO policies (
    workspace_id, policy_id, name, description, version, status, snapshot_hash, created_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now())
ON CONFLICT (workspace_id, policy_id)
DO UPDATE SET name = EXCLUDED.name,
              description = EXCLUDED.description,
              version = EXCLUDED.version,
              status = EXCLUDED.status,
              snapshot_hash = EXCLUDED.snapshot_hash,
              updated_at = now()
RETURNING policy_id, workspace_id, name, description, version, status, snapshot_hash, created_at, updated_at
