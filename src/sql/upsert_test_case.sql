INSERT INTO test_case (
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
)
VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW()
)
ON CONFLICT (workspace_id, id) DO UPDATE SET
    service_name = EXCLUDED.service_name,
    operation_name = EXCLUDED.operation_name,
    title = EXCLUDED.title,
    description = EXCLUDED.description,
    labels = EXCLUDED.labels,
    suite_name = EXCLUDED.suite_name,
    source = EXCLUDED.source,
    source_trace_id = EXCLUDED.source_trace_id,
    source_session_id = EXCLUDED.source_session_id,
    environment = EXCLUDED.environment,
    version = EXCLUDED.version,
    payload = EXCLUDED.payload,
    updated_at = NOW()
RETURNING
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
