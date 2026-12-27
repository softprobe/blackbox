SELECT
    workspace_id,
    id,
    service_name,
    kind,
    operation_name,
    payload,
    updated_at
FROM replay_policy
WHERE workspace_id = $1
  AND ($2::varchar IS NULL OR service_name = $2)
  AND ($3::varchar IS NULL OR kind = $3)
ORDER BY id ASC
