DELETE FROM rolling_case_index
WHERE workspace_id = $1
  AND ($2::text IS NULL OR service_name = $2)
  AND ($3::text IS NULL OR category = $3)
  AND ($4::text IS NULL OR trace_id = $4)
  AND ($5::text IS NULL OR record_id = $5)
  AND ($6::text IS NULL OR operation_name = $6);
