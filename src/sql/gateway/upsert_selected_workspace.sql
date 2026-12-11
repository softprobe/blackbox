INSERT INTO user_workspace_state (user_id, selected_workspace_id, updated_at)
VALUES ($1, $2, now())
ON CONFLICT (user_id)
DO UPDATE SET selected_workspace_id = EXCLUDED.selected_workspace_id, updated_at = now()
