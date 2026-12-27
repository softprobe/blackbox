SELECT workspace_id, id, kind, service_name, item_key, version, payload, updated_at
FROM control_config
WHERE workspace_id = $1
  AND kind = $2
  AND ($3::text IS NULL OR service_name = $3)
ORDER BY updated_at DESC, id ASC
