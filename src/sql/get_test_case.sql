SELECT
    workspace_id,
    id,
    service_name,
    operation_name,
    title,
    description,
    labels,
    suite_name,
    source,
    source_trace_id,
    source_session_id,
    environment,
    version,
    payload,
    created_at,
    updated_at
FROM test_case
WHERE workspace_id = $1
  AND id = $2
