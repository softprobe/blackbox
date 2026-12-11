INSERT INTO workspaces (id, name, status, created_by, created_at, updated_at)
VALUES ($1, $2, 'active', $3, now(), now())
RETURNING id, name, status
