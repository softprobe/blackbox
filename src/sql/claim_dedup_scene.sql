INSERT INTO control_config (workspace_id, id, kind, service_name, item_key, payload)
VALUES ($1, $2, 'dedup_scene', $3, $4, $5)
ON CONFLICT (workspace_id, id) DO UPDATE SET
    payload = EXCLUDED.payload
WHERE control_config.payload->>'traceId' = EXCLUDED.payload->>'traceId';
