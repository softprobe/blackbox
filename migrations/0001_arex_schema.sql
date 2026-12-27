-- Lives in its own PostgreSQL schema (`arex` in production, isolated per-test schema in tests)
-- so DuckLake blue/green metadata schema swaps never drop curated test cases or replay policies.

CREATE TABLE IF NOT EXISTS test_case (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    operation_name VARCHAR(512),
    title VARCHAR(512) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    labels JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(labels) = 'array'),
    suite_name VARCHAR(255),
    source VARCHAR(32) NOT NULL
        CHECK (source IN ('pinned', 'synthetic')),
    source_trace_id VARCHAR(255),
    source_session_id VARCHAR(255),
    environment INTEGER,
    version VARCHAR(128),
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS test_case_workspace_service_suite_idx
    ON test_case (workspace_id, service_name, suite_name);

CREATE INDEX IF NOT EXISTS test_case_workspace_service_operation_idx
    ON test_case (workspace_id, service_name, operation_name);

CREATE INDEX IF NOT EXISTS test_case_labels_gin_idx
    ON test_case USING GIN (labels);

CREATE INDEX IF NOT EXISTS test_case_workspace_source_trace_idx
    ON test_case (workspace_id, source_trace_id)
    WHERE source_trace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS replay_plan (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL
        CHECK (status IN ('pending', 'running', 'completed', 'failed', 'stopped')),
    target_endpoint TEXT NOT NULL,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS replay_plan_workspace_service_created_idx
    ON replay_plan (workspace_id, service_name, created_at DESC);

CREATE TABLE IF NOT EXISTS replay_plan_item (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    plan_id VARCHAR(255) NOT NULL,
    case_id VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL
        CHECK (status IN ('pending', 'running', 'passed', 'diff_failed', 'error')),
    replay_trace_id VARCHAR(255),
    error_message TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, plan_id)
        REFERENCES replay_plan (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, case_id)
        REFERENCES test_case (workspace_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS replay_plan_item_workspace_plan_idx
    ON replay_plan_item (workspace_id, plan_id);

CREATE TABLE IF NOT EXISTS compare_result (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    plan_id VARCHAR(255) NOT NULL,
    item_id VARCHAR(255) NOT NULL,
    case_id VARCHAR(255) NOT NULL,
    diff_status VARCHAR(32) NOT NULL
        CHECK (diff_status IN ('match', 'mismatch', 'error')),
    diffs JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, plan_id)
        REFERENCES replay_plan (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, item_id)
        REFERENCES replay_plan_item (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS compare_result_workspace_plan_idx
    ON compare_result (workspace_id, plan_id);

CREATE INDEX IF NOT EXISTS compare_result_workspace_case_idx
    ON compare_result (workspace_id, case_id);

CREATE TABLE IF NOT EXISTS replay_policy (
    workspace_id UUID NOT NULL,
    id VARCHAR(255) NOT NULL,
    service_name VARCHAR(255) NOT NULL,
    kind VARCHAR(64) NOT NULL
        CHECK (kind IN ('ignore_rule', 'time_tolerance', 'mock_rule', 'recording_fallback')),
    operation_name VARCHAR(512),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS replay_policy_workspace_service_kind_idx
    ON replay_policy (workspace_id, service_name, kind);
