SELECT workspace_id, id, service_name, case_id, relation, provider,
       external_id, url, title, status, created_from_run_id, updated_at
FROM test_case_link
WHERE workspace_id = $1
  AND service_name = $2
  AND ($3::text IS NULL OR relation = $3)
  AND ($4::text IS NULL OR provider = $4)
ORDER BY external_id ASC, case_id ASC
