-- Rolling recording entry-point index for DuckLake traces.
-- Composite PRIMARY KEY (workspace_id, record_id) scopes visibility and delete tombstones per workspace.

CREATE TABLE IF NOT EXISTS rolling_case_index (
    workspace_id UUID NOT NULL,
    record_id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    trace_id VARCHAR(255) NOT NULL,
    span_id VARCHAR(255),
    session_id VARCHAR(255),
    category VARCHAR(128) NOT NULL,
    operation_name VARCHAR(512) NOT NULL,
    record_environment INTEGER NOT NULL DEFAULT 0,
    record_version VARCHAR(128),
    creation_time BIGINT NOT NULL,
    end_time BIGINT NOT NULL,
    expiration_time BIGINT,
    tags JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, record_id)
);

CREATE INDEX IF NOT EXISTS rolling_case_index_ws_svc_cat_time_idx
    ON rolling_case_index (workspace_id, service_name, category, creation_time DESC, record_id DESC);

CREATE INDEX IF NOT EXISTS rolling_case_index_ws_trace_idx
    ON rolling_case_index (workspace_id, trace_id);

CREATE INDEX IF NOT EXISTS rolling_case_index_tags_gin_idx
    ON rolling_case_index USING GIN (tags);
