INSERT INTO test_case_document (
    workspace_id, id, service_name, suite_path, kind, origin, parent_case_id,
    status, priority, title, description_md, tags, payload, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    service_name = EXCLUDED.service_name,
    suite_path = EXCLUDED.suite_path,
    kind = EXCLUDED.kind,
    origin = EXCLUDED.origin,
    parent_case_id = EXCLUDED.parent_case_id,
    status = EXCLUDED.status,
    priority = EXCLUDED.priority,
    title = EXCLUDED.title,
    description_md = EXCLUDED.description_md,
    tags = EXCLUDED.tags,
    payload = EXCLUDED.payload,
    updated_at = NOW()
RETURNING workspace_id, id, service_name, suite_path, kind, origin, parent_case_id,
          status, priority, title, description_md, tags, payload, updated_at
