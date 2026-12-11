INSERT INTO workspace_slack_installations (
    workspace_id, team_id, team_name, enterprise_id, bot_user_id, bot_token_ciphertext,
    bot_token_prefix, scopes, default_channel_id, default_channel_name, installed_by,
    status, installed_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', now(), now())
ON CONFLICT (workspace_id)
DO UPDATE SET team_id = EXCLUDED.team_id,
              team_name = EXCLUDED.team_name,
              enterprise_id = EXCLUDED.enterprise_id,
              bot_user_id = EXCLUDED.bot_user_id,
              bot_token_ciphertext = EXCLUDED.bot_token_ciphertext,
              bot_token_prefix = EXCLUDED.bot_token_prefix,
              scopes = EXCLUDED.scopes,
              default_channel_id = COALESCE(EXCLUDED.default_channel_id, workspace_slack_installations.default_channel_id),
              default_channel_name = COALESCE(EXCLUDED.default_channel_name, workspace_slack_installations.default_channel_name),
              installed_by = EXCLUDED.installed_by,
              status = 'active',
              updated_at = now()
RETURNING workspace_id, team_id, team_name, enterprise_id, bot_user_id, bot_token_ciphertext,
          bot_token_prefix, scopes, default_channel_id, default_channel_name, installed_by,
          status, installed_at, updated_at
