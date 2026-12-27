INSERT INTO code_manifest_part (
    workspace_id, service_name, upload_id, part_index, part_total, sha256, content
)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (workspace_id, service_name, upload_id, part_index) DO UPDATE SET
    updated_at = now()
WHERE code_manifest_part.content = EXCLUDED.content
  AND code_manifest_part.sha256 = EXCLUDED.sha256
  AND code_manifest_part.part_total = EXCLUDED.part_total;
