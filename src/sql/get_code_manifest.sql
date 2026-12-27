SELECT manifest FROM code_manifest
WHERE workspace_id = $1
  AND service_name = $2
  AND code_version = $3;
