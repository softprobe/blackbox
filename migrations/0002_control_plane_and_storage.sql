-- Control-plane registry, agent instances, versioned configuration, pinned mockers,
-- replay audit events, and unified arex.test-case/v1 tables.
-- Every table uses composite PRIMARY KEY (workspace_id, id) and service_name (never legacy app_id).

CREATE TABLE IF NOT EXISTS service_registry (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    display_name VARCHAR(255) NOT NULL,
    status INTEGER NOT NULL DEFAULT 7,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS service_registry_workspace_updated_idx
    ON service_registry (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_instance (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    host VARCHAR(255) NOT NULL,
    agent_version VARCHAR(128),
    agent_status VARCHAR(64) NOT NULL,
    health_state INTEGER NOT NULL DEFAULT 0,
    tags JSONB NOT NULL DEFAULT '{}'::jsonb,
    extend_field JSONB NOT NULL DEFAULT '{}'::jsonb,
    filter_stats JSONB NOT NULL DEFAULT '[]'::jsonb,
    mq_drivers JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS agent_instance_workspace_service_idx
    ON agent_instance (workspace_id, service_name, updated_at ASC);

CREATE TABLE IF NOT EXISTS control_config (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    kind VARCHAR(64) NOT NULL,
    service_name VARCHAR(255),
    item_key VARCHAR(512),
    version BIGINT NOT NULL DEFAULT 1,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS control_config_workspace_kind_service_idx
    ON control_config (workspace_id, kind, service_name);

CREATE TABLE IF NOT EXISTS pinned_mocker (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    provider VARCHAR(32) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    category VARCHAR(128) NOT NULL,
    trace_id VARCHAR(255) NOT NULL,
    operation_name VARCHAR(512) NOT NULL,
    span_id VARCHAR(255),
    parent_span_id VARCHAR(255),
    creation_time BIGINT NOT NULL DEFAULT 0,
    tags JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS pinned_mocker_workspace_trace_idx
    ON pinned_mocker (workspace_id, provider, trace_id);

CREATE INDEX IF NOT EXISTS pinned_mocker_workspace_service_op_idx
    ON pinned_mocker (workspace_id, provider, service_name, category, operation_name);

CREATE TABLE IF NOT EXISTS replay_audit_event (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    kind VARCHAR(64) NOT NULL,
    service_name VARCHAR(255),
    replay_id VARCHAR(255),
    trace_id VARCHAR(255),
    payload JSONB NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS replay_audit_event_workspace_replay_idx
    ON replay_audit_event (workspace_id, kind, replay_id, recorded_at ASC);

CREATE TABLE IF NOT EXISTS test_case_document (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    suite_path VARCHAR(512),
    kind VARCHAR(64) NOT NULL,
    origin VARCHAR(64),
    parent_case_id VARCHAR(255),
    status VARCHAR(32) NOT NULL,
    priority VARCHAR(16),
    title VARCHAR(512) NOT NULL,
    description_md TEXT NOT NULL DEFAULT '',
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS test_case_document_workspace_service_idx
    ON test_case_document (workspace_id, service_name, kind, status);

CREATE INDEX IF NOT EXISTS test_case_document_tags_gin_idx
    ON test_case_document USING GIN (tags);

CREATE TABLE IF NOT EXISTS test_case_link (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    case_id VARCHAR(255) NOT NULL,
    relation VARCHAR(32) NOT NULL,
    provider VARCHAR(32) NOT NULL,
    external_id VARCHAR(255) NOT NULL,
    url TEXT,
    title TEXT,
    status VARCHAR(64),
    created_from_run_id VARCHAR(255),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS test_case_link_workspace_service_idx
    ON test_case_link (workspace_id, service_name, relation, provider);

CREATE TABLE IF NOT EXISTS test_run_result (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    run_id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    case_id VARCHAR(255) NOT NULL,
    replay_id VARCHAR(255),
    kind VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL,
    passed BOOLEAN NOT NULL,
    failure_category VARCHAR(64) NOT NULL,
    git_sha VARCHAR(128),
    duration_ms BIGINT NOT NULL DEFAULT 0,
    payload JSONB NOT NULL,
    executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS test_run_result_workspace_run_idx
    ON test_run_result (workspace_id, run_id, executed_at ASC);

CREATE INDEX IF NOT EXISTS test_run_result_workspace_service_case_idx
    ON test_run_result (workspace_id, service_name, case_id, executed_at DESC);
