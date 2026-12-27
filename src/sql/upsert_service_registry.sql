INSERT INTO service_registry (
    workspace_id, id, service_name, display_name, status, metadata, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    display_name = EXCLUDED.display_name,
    status = EXCLUDED.status,
    metadata = EXCLUDED.metadata,
    updated_at = NOW()
RETURNING workspace_id, id, service_name, display_name, status, metadata, updated_at
