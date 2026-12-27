SELECT count(*),
       sum(octet_length(content)),
       bool_and(part_total = $4 AND sha256 = $5)
FROM code_manifest_part
WHERE workspace_id = $1
  AND service_name = $2
  AND upload_id = $3;
