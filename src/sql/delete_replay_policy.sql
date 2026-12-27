DELETE FROM replay_policy
WHERE workspace_id = $1
  AND id = $2
