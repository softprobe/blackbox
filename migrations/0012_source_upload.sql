CREATE TABLE code_manifest_part (
    workspace_id uuid NOT NULL,
    service_name text NOT NULL,
    upload_id text NOT NULL,
    part_index integer NOT NULL,
    part_total integer NOT NULL,
    sha256 text NOT NULL,
    content bytea NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,service_name,upload_id,part_index)
);

CREATE TABLE code_manifest (
    workspace_id uuid NOT NULL,
    service_name text NOT NULL,
    code_version text NOT NULL,
    manifest bytea NOT NULL,
    class_hashes text[] NOT NULL,
    text_hashes text[] NOT NULL,
    PRIMARY KEY(workspace_id,service_name,code_version)
);

CREATE TABLE code_content (
    workspace_id uuid NOT NULL,
    service_name text NOT NULL,
    sha256 text NOT NULL,
    content bytea NOT NULL,
    PRIMARY KEY(workspace_id,service_name,sha256)
);
