CREATE TABLE recording_pseudonym_key (
    workspace_id uuid PRIMARY KEY,
    key_bytes bytea NOT NULL CHECK (octet_length(key_bytes) = 32)
);

INSERT INTO recording_pseudonym_key(workspace_id,key_bytes)
SELECT workspace_id, uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())
FROM control_config
WHERE id='sys:pseudonymize' AND payload->'enabled' = 'true'::jsonb;
