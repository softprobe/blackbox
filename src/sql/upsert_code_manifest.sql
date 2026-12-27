INSERT INTO code_manifest (
    workspace_id, service_name, code_version, manifest, class_hashes, text_hashes
)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (workspace_id, service_name, code_version) DO UPDATE SET
    manifest = EXCLUDED.manifest,
    class_hashes = EXCLUDED.class_hashes,
    text_hashes = EXCLUDED.text_hashes;
