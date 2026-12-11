INSERT INTO workspace_members (
    workspace_id, user_id, role, status, invited_by, joined_at, created_at, updated_at
)
VALUES ($1, $2, 'owner', 'active', $2, now(), now(), now())
ON CONFLICT (workspace_id, user_id)
DO UPDATE SET role = 'owner', status = 'active', updated_at = now()
