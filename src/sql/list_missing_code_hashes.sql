SELECT h
FROM code_manifest m, unnest(m.class_hashes || m.text_hashes) AS h
WHERE workspace_id = $1
  AND service_name = $2
  AND code_version = $3
  AND NOT EXISTS (
      SELECT 1 FROM code_content c
      WHERE c.workspace_id = $1
        AND c.service_name = $2
        AND c.sha256 = h
  )
ORDER BY h;
