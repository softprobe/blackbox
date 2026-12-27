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
  AND ($2::varchar IS NULL OR service_name = $2)
  AND ($3::varchar IS NULL OR suite_name = $3)
  AND ($4::varchar IS NULL OR operation_name = $4)
  AND ($5::varchar IS NULL OR source = $5)
  AND ($6::varchar IS NULL OR source_trace_id = $6)
  AND ($7::jsonb IS NULL OR labels @> $7::jsonb)
  AND ($8::varchar IS NULL OR (
       id ILIKE '%' || $8 || '%'
       OR title ILIKE '%' || $8 || '%'
       OR description ILIKE '%' || $8 || '%'
       OR COALESCE(operation_name, '') ILIKE '%' || $8 || '%'
  ))
ORDER BY updated_at DESC, id ASC
LIMIT $9
