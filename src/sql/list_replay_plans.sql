SELECT
    workspace_id,
    id,
    service_name,
    status,
    target_endpoint,
    config,
    created_at,
    updated_at
FROM replay_plan
WHERE workspace_id = $1
  AND ($2::varchar IS NULL OR service_name = $2)
ORDER BY created_at DESC, id ASC
LIMIT $3
