SELECT string_agg(content, ''::bytea ORDER BY part_index)
FROM code_manifest_part
WHERE workspace_id = $1
  AND service_name = $2
  AND upload_id = $3;
