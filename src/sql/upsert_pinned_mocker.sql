INSERT INTO pinned_mocker (
    workspace_id, id, provider, service_name, category, trace_id,
    operation_name, span_id, parent_span_id, creation_time, tags, payload, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    operation_name = EXCLUDED.operation_name,
    span_id = EXCLUDED.span_id,
    parent_span_id = EXCLUDED.parent_span_id,
    creation_time = EXCLUDED.creation_time,
    tags = EXCLUDED.tags,
    payload = EXCLUDED.payload,
    updated_at = NOW()
RETURNING workspace_id, id, provider, service_name, category, trace_id,
          operation_name, span_id, parent_span_id, creation_time, tags, payload, updated_at
