INSERT INTO workspaces (id, name, status, created_by, created_at, updated_at)
VALUES ($1, $2, 'active', $1, now(), now())
ON CONFLICT (id) DO NOTHING
