INSERT INTO control_config (
    workspace_id, id, kind, service_name, item_key, version, payload, updated_at
)
VALUES ($1, $2, $3, $4, $5, 1, $6, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    kind = EXCLUDED.kind,
    service_name = EXCLUDED.service_name,
    item_key = EXCLUDED.item_key,
    version = control_config.version + 1,
    payload = EXCLUDED.payload,
    updated_at = NOW()
RETURNING workspace_id, id, kind, service_name, item_key, version, payload, updated_at
