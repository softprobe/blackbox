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
  AND id = $2
