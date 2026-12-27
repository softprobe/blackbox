DELETE FROM test_case_document
WHERE workspace_id = $1 AND service_name = $2 AND id = $3
