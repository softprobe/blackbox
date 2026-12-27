UPDATE replay_plan
SET status = $3,
    updated_at = NOW()
WHERE workspace_id = $1
  AND id = $2
  AND (status <> 'stopped' OR $3 = 'stopped' OR target_endpoint !~ '^(mq|agent|inproc)://')
RETURNING
    workspace_id,
    id,
    service_name,
    status,
    target_endpoint,
    config,
    created_at,
    updated_at
