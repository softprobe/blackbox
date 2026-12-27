DELETE FROM code_manifest_part
WHERE workspace_id = $1
  AND service_name = $2;
