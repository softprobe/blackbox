DELETE FROM control_config
WHERE workspace_id = $1
  AND ($2::text IS NULL OR id = $2)
  AND ($3::text IS NULL OR service_name = $3)
