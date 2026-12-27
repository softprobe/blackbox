SELECT payload FROM control_config
WHERE workspace_id = $1
  AND id = $2;
