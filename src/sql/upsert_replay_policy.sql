INSERT INTO replay_policy (
    workspace_id,
    id,
    service_name,
    kind,
    operation_name,
    payload,
    updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    service_name = EXCLUDED.service_name,
    kind = EXCLUDED.kind,
    operation_name = EXCLUDED.operation_name,
    payload = EXCLUDED.payload,
    updated_at = NOW()
RETURNING
    workspace_id,
    id,
    service_name,
    kind,
    operation_name,
    payload,
    updated_at
