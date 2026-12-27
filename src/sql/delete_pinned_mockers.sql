DELETE FROM pinned_mocker
WHERE workspace_id = $1
  AND ($2::text IS NULL OR provider = $2)
  AND ($3::text IS NULL OR service_name = $3)
  AND ($4::text IS NULL OR category = $4)
  AND ($5::text IS NULL OR trace_id = $5)
  AND ($6::text IS NULL OR id = $6)
  AND ($7::text IS NULL OR operation_name = $7)
