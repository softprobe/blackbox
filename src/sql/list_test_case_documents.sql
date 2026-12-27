SELECT workspace_id, id, service_name, suite_path, kind, origin, parent_case_id,
       status, priority, title, description_md, tags, payload, updated_at
FROM test_case_document
WHERE workspace_id = $1
  AND service_name = $2
  AND ($3::text IS NULL OR suite_path = $3 OR suite_path LIKE ($3 || '/%'))
  AND ($4::text IS NULL OR kind = $4)
  AND ($5::text IS NULL OR status = $5)
  AND ($6::jsonb IS NULL OR tags @> $6::jsonb)
ORDER BY updated_at DESC, id ASC
