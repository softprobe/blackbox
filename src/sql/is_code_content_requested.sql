SELECT EXISTS (
    SELECT 1 FROM code_manifest
    WHERE workspace_id = $1
      AND service_name = $2
      AND (
          ($3::text IS NULL AND $4 = ANY(class_hashes))
          OR (code_version = $3 AND $4 = ANY(text_hashes))
      )
);
