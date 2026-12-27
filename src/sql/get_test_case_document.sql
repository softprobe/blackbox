SELECT workspace_id, id, service_name, suite_path, kind, origin, parent_case_id,
       status, priority, title, description_md, tags, payload, updated_at
FROM test_case_document
WHERE workspace_id = $1
  AND id = $2
  AND ($3::text IS NULL OR service_name = $3)
