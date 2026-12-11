INSERT INTO policy_sources (
    workspace_id, policy_id, source_id, name, type, uploaded_by, uploaded_at, size, status, excerpt, raw_text, created_at
)
VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10, now())
RETURNING source_id, policy_id, workspace_id, name, type, uploaded_by, uploaded_at, size, status, excerpt, raw_text, created_at
