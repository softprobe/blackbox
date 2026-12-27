DELETE FROM code_content
WHERE workspace_id = $1
  AND service_name = $2;
