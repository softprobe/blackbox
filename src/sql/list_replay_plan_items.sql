SELECT
    workspace_id,
    id,
    plan_id,
    case_id,
    status,
    replay_trace_id,
    error_message,
    updated_at
FROM replay_plan_item
WHERE workspace_id = $1
  AND plan_id = $2
ORDER BY id ASC
