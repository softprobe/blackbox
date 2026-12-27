SELECT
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
    updated_at
FROM rolling_case_index
WHERE workspace_id = $1
  AND ($2::text IS NULL OR service_name = $2)
  AND ($3::text IS NULL OR category = $3)
  AND ($4::text IS NULL OR trace_id = $4)
  AND ($5::text IS NULL OR operation_name = $5)
  AND ($6::bigint IS NULL OR creation_time >= $6)
  AND ($7::bigint IS NULL OR creation_time <= $7)
  AND ($8::jsonb IS NULL OR tags @> $8)
  AND (expiration_time IS NULL OR expiration_time > $9)
  AND ($12::text[] IS NULL OR trace_id = ANY($12) OR record_id = ANY($12))
ORDER BY creation_time DESC, record_id DESC
LIMIT $10 OFFSET $11;
