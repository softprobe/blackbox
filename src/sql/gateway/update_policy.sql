UPDATE policies
SET name = COALESCE($3, name),
    description = COALESCE($4, description),
    version = COALESCE($5, version),
    status = COALESCE($6, status),
    snapshot_hash = COALESCE($7, snapshot_hash),
    updated_at = now()
WHERE workspace_id = $1
  AND policy_id = $2
RETURNING policy_id, workspace_id, name, description, version, status, snapshot_hash, created_at, updated_at
