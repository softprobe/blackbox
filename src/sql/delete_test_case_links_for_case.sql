DELETE FROM test_case_link
WHERE workspace_id = $1
  AND service_name = $2
  AND case_id = $3
  AND ($4::text IS NULL OR relation = $4)
