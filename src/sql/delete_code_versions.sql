DELETE FROM control_config
WHERE workspace_id = $1
  AND service_name = $2
  AND kind = 'code_version';
