DELETE FROM test_case
WHERE workspace_id = $1
  AND id = $2
