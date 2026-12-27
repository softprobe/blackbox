INSERT INTO replay_audit_event (
    workspace_id, id, kind, service_name, replay_id, trace_id, payload, recorded_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    payload = EXCLUDED.payload,
    recorded_at = NOW()
RETURNING workspace_id, id, kind, service_name, replay_id, trace_id, payload, recorded_at
