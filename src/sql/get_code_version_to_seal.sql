SELECT payload FROM control_config c JOIN code_manifest m USING(workspace_id, service_name)
WHERE c.workspace_id = $1
  AND c.service_name = $2
  AND c.kind = 'code_version'
  AND c.item_key = $3
  AND m.code_version = $3;
