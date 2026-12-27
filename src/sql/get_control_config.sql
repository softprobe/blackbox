SELECT workspace_id, id, kind, service_name, item_key, version, payload, updated_at
FROM control_config
WHERE workspace_id = $1 AND id = $2
