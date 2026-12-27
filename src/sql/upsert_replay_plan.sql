INSERT INTO replay_plan (
    workspace_id,
    id,
    service_name,
    status,
    target_endpoint,
    config,
    created_at,
    updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    service_name = EXCLUDED.service_name,
    status = EXCLUDED.status,
    target_endpoint = EXCLUDED.target_endpoint,
    config = EXCLUDED.config,
    updated_at = NOW()
RETURNING
    workspace_id,
    id,
    service_name,
    status,
    target_endpoint,
    config,
    created_at,
    updated_at
