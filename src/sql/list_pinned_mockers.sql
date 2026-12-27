SELECT workspace_id, id, provider, service_name, category, trace_id,
       operation_name, span_id, parent_span_id, creation_time, tags, payload, updated_at
FROM pinned_mocker
WHERE workspace_id = $1
  AND ($2::text IS NULL OR provider = $2)
  AND ($3::text IS NULL OR service_name = $3)
  AND ($4::text IS NULL OR category = $4)
  AND ($5::text IS NULL OR trace_id = $5)
  AND ($6::text IS NULL OR operation_name = $6)
  AND ($7::bigint IS NULL OR creation_time >= $7)
  AND ($8::bigint IS NULL OR creation_time <= $8)
ORDER BY creation_time ASC, id ASC
LIMIT $9
