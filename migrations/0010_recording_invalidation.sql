CREATE TABLE invalid_recording (
    workspace_id uuid NOT NULL,
    service_name text NOT NULL,
    trace_id text NOT NULL,
    segment_id text NOT NULL,
    invalidated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, trace_id, service_name, segment_id)
);

ALTER TABLE rolling_case_index ADD COLUMN segment_id text;
