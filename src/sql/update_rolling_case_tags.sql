UPDATE rolling_case_index
SET tags = rolling_case_index.tags || $5,
    updated_at = NOW()
WHERE workspace_id = $1
  AND category = $2
  AND trace_id = $3
  AND ($4::text IS NULL OR span_id = $4)
  AND ($6::text IS NULL OR service_name = $6);
