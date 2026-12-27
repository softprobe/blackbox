INSERT INTO recording_pseudonym_key(workspace_id, key_bytes)
VALUES ($1, $2)
ON CONFLICT (workspace_id) DO NOTHING;
