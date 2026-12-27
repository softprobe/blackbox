INSERT INTO code_content(workspace_id, service_name, sha256, content)
VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING;
