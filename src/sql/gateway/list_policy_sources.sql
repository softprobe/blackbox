SELECT source_id, policy_id, workspace_id, name, type, uploaded_by, uploaded_at, size, status, excerpt, raw_text, created_at
FROM policy_sources
WHERE workspace_id = $1
  AND policy_id = $2
ORDER BY created_at ASC, source_id ASC
