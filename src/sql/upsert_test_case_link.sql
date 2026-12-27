INSERT INTO test_case_link (
    workspace_id, id, service_name, case_id, relation, provider,
    external_id, url, title, status, created_from_run_id, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    url = EXCLUDED.url,
    title = EXCLUDED.title,
    status = EXCLUDED.status,
    created_from_run_id = EXCLUDED.created_from_run_id,
    updated_at = NOW()
RETURNING workspace_id, id, service_name, case_id, relation, provider,
          external_id, url, title, status, created_from_run_id, updated_at
