SELECT workspace_id, team_id, team_name, enterprise_id, bot_user_id, bot_token_ciphertext,
       bot_token_prefix, scopes, default_channel_id, default_channel_name, installed_by,
       status, installed_at, updated_at
FROM workspace_slack_installations
WHERE workspace_id = $1
  AND status = 'active'
LIMIT 1
