INSERT INTO workspace_members (
    workspace_id, user_id, role, status, invited_by, joined_at, created_at, updated_at
)
VALUES ($1, $2, $3, 'active', $4, now(), now(), now())
ON CONFLICT (workspace_id, user_id)
DO UPDATE SET role = EXCLUDED.role,
              status = 'active',
              invited_by = EXCLUDED.invited_by,
              joined_at = now(),
              updated_at = now()
RETURNING role
