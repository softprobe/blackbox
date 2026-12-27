SELECT workspace_id, id, service_name, display_name, status, metadata, updated_at
FROM service_registry
WHERE workspace_id = $1 AND id = $2
