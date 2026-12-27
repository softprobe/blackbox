INSERT INTO replay_plan_item (
    workspace_id,
    id,
    plan_id,
    case_id,
    status,
    replay_trace_id,
    error_message,
    updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    status = EXCLUDED.status,
    replay_trace_id = EXCLUDED.replay_trace_id,
    error_message = EXCLUDED.error_message,
    updated_at = NOW()
RETURNING
    workspace_id,
    id,
    plan_id,
    case_id,
    status,
    replay_trace_id,
    error_message,
    updated_at
