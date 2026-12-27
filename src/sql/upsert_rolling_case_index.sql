INSERT INTO rolling_case_index (
    workspace_id,
    record_id,
    service_name,
    trace_id,
    span_id,
    session_id,
    category,
    operation_name,
    record_environment,
    record_version,
    creation_time,
    end_time,
    expiration_time,
    tags,
    segment_id,
    updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
ON CONFLICT (workspace_id, record_id) DO UPDATE SET
    service_name = EXCLUDED.service_name,
    trace_id = EXCLUDED.trace_id,
    span_id = EXCLUDED.span_id,
    segment_id = EXCLUDED.segment_id,
    session_id = COALESCE(EXCLUDED.session_id, rolling_case_index.session_id),
    category = EXCLUDED.category,
    operation_name = EXCLUDED.operation_name,
    record_environment = EXCLUDED.record_environment,
    record_version = COALESCE(EXCLUDED.record_version, rolling_case_index.record_version),
    creation_time = EXCLUDED.creation_time,
    end_time = GREATEST(EXCLUDED.end_time, rolling_case_index.end_time),
    expiration_time = EXCLUDED.expiration_time,
    tags = CASE
        WHEN EXCLUDED.tags = '{}'::jsonb THEN rolling_case_index.tags
        ELSE rolling_case_index.tags || EXCLUDED.tags
    END,
    updated_at = NOW()
RETURNING
    workspace_id,
    record_id,
    service_name,
    trace_id,
    span_id,
    session_id,
    category,
    operation_name,
    record_environment,
    record_version,
    creation_time,
    end_time,
    expiration_time,
    tags,
    updated_at;
