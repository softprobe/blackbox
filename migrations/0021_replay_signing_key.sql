CREATE TABLE replay_signing_key (
    workspace_id UUID PRIMARY KEY,
    pkcs8 BYTEA NOT NULL
);
REVOKE ALL ON replay_signing_key FROM PUBLIC;
