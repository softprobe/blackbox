UPDATE workspace_slack_installations
SET status = 'disconnected',
    bot_token_ciphertext = '',
    bot_token_prefix = NULL,
    updated_at = now()
WHERE workspace_id = $1
