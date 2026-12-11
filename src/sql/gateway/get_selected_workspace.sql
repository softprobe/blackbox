SELECT selected_workspace_id
FROM user_workspace_state
WHERE user_id = $1
LIMIT 1
