SELECT policy_id, workspace_id, name, description, version, status, snapshot_hash, created_at, updated_at
FROM policies
WHERE workspace_id = $1
ORDER BY updated_at DESC, policy_id ASC
