CREATE TABLE IF NOT EXISTS workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'deleted')),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id uuid NOT NULL,
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'removed')),
    invited_by uuid,
    joined_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS workspace_members_user_active_idx
    ON workspace_members (user_id)
    WHERE status = 'active';

CREATE TABLE IF NOT EXISTS user_workspace_state (
    user_id uuid PRIMARY KEY,
    selected_workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_ingestion_keys (
    key_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name text NOT NULL DEFAULT 'Default',
    is_default boolean NOT NULL DEFAULT false,
    key_hash text NOT NULL,
    key_prefix text NOT NULL,
    key_ciphertext text,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS workspace_ingestion_keys_hash_active_uidx
    ON workspace_ingestion_keys (key_hash)
    WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS workspace_ingestion_keys_default_uidx
    ON workspace_ingestion_keys (workspace_id)
    WHERE is_default AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS workspace_ingestion_keys_ws_created_idx
    ON workspace_ingestion_keys (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_invites (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email text NOT NULL,
    email_normalized text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
    invited_by uuid NOT NULL,
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    accepted_by uuid,
    revoked_at timestamptz,
    last_sent_at timestamptz,
    last_send_status text NOT NULL DEFAULT 'pending' CHECK (last_send_status IN ('pending', 'sent', 'failed')),
    last_send_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (email_normalized = lower(btrim(email_normalized)))
);

CREATE UNIQUE INDEX IF NOT EXISTS workspace_invites_pending_email_uidx
    ON workspace_invites (workspace_id, email_normalized)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS workspace_invites_pending_expiry_idx
    ON workspace_invites (workspace_id, expires_at)
    WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS agents (
    agent_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name text NOT NULL,
    framework text NOT NULL DEFAULT 'OpenCode',
    environment text NOT NULL DEFAULT 'Production',
    capture text NOT NULL DEFAULT 'setup-required' CHECK (capture IN ('receiving', 'disconnected', 'setup-required')),
    last_capture text,
    slack_channel text,
    ingestion_key_hash text,
    ingestion_key_prefix text,
    ingestion_key_ciphertext text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, agent_id)
);

ALTER TABLE agents
    ADD COLUMN IF NOT EXISTS ingestion_key_hash text,
    ADD COLUMN IF NOT EXISTS ingestion_key_prefix text,
    ADD COLUMN IF NOT EXISTS ingestion_key_ciphertext text;

CREATE UNIQUE INDEX IF NOT EXISTS agents_ingestion_key_hash_uidx
    ON agents (ingestion_key_hash)
    WHERE ingestion_key_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_capture_settings (
    workspace_id uuid NOT NULL,
    agent_id text NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    environment text NOT NULL CHECK (char_length(environment) BETWEEN 1 AND 80),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
    settings jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, agent_id),
    FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, agent_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS agent_capture_settings_updated_idx
    ON agent_capture_settings (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS eval_findings (
    finding_id text PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    eval_run_id text NOT NULL,
    eval_name text NOT NULL,
    result text NOT NULL,
    reason text NOT NULL DEFAULT '',
    session_id text,
    trace_id text,
    span_id text,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'alerted', 'dismissed', 'alert_failed')),
    review_summary text,
    reviewed_by text,
    reviewed_at timestamptz,
    alerted_at timestamptz,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    sop_id text,
    sop_version text,
    sop_rule_id text,
    violation text,
    issue text,
    policy_id text,
    rule_id text,
    citation jsonb,
    implicated_steps jsonb,
    what_happened text,
    why_wrong text,
    expected_behavior text,
    root_cause_hypothesis text,
    confidence numeric,
    agent_id text,
    CONSTRAINT eval_findings_has_trace_ref CHECK (
        session_id IS NOT NULL OR trace_id IS NOT NULL OR span_id IS NOT NULL
    )
);

CREATE TABLE IF NOT EXISTS slack_alerts (
    alert_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    finding_id text NOT NULL REFERENCES eval_findings(finding_id),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    team_id text NOT NULL,
    channel_id text NOT NULL,
    message_ts text,
    thread_url text,
    summary text NOT NULL DEFAULT '',
    actor_type text NOT NULL DEFAULT 'operator' CHECK (actor_type IN ('operator', 'agent')),
    actor_id text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz
);

CREATE TABLE IF NOT EXISTS operator_users (
    user_id uuid PRIMARY KEY,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS policies (
    policy_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    version text NOT NULL DEFAULT 'v1.0',
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
    snapshot_hash text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, policy_id)
);

CREATE TABLE IF NOT EXISTS policy_sources (
    source_id text NOT NULL,
    policy_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name text NOT NULL,
    type text NOT NULL DEFAULT 'PDF',
    uploaded_by text,
    uploaded_at timestamptz NOT NULL DEFAULT now(),
    size integer,
    status text NOT NULL DEFAULT 'ready' CHECK (status IN ('processing', 'ready', 'failed')),
    excerpt text,
    raw_text text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, policy_id, source_id),
    FOREIGN KEY (workspace_id, policy_id) REFERENCES policies(workspace_id, policy_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS policy_rules (
    rule_id text NOT NULL,
    policy_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    version text NOT NULL DEFAULT 'v1.0',
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    tier text NOT NULL DEFAULT 'effect_anchor' CHECK (tier IN ('universal_invariant', 'effect_anchor', 'semantic_promise')),
    applicability jsonb NOT NULL DEFAULT '{}'::jsonb,
    preconditions jsonb,
    negative_constraints jsonb,
    exceptions jsonb,
    citation jsonb NOT NULL DEFAULT '{}'::jsonb,
    origin text NOT NULL DEFAULT 'Manually added',
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, policy_id, rule_id),
    FOREIGN KEY (workspace_id, policy_id) REFERENCES policies(workspace_id, policy_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS policy_agent_assignments (
    policy_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, policy_id, agent_id),
    FOREIGN KEY (workspace_id, policy_id) REFERENCES policies(workspace_id, policy_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS policy_recommendations (
    recommendation_id text NOT NULL,
    policy_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    text text NOT NULL,
    citation text NOT NULL DEFAULT '',
    origin text NOT NULL DEFAULT 'Source-derived',
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    rule_draft jsonb,
    approved_rule_id text,
    PRIMARY KEY (workspace_id, policy_id, recommendation_id),
    FOREIGN KEY (workspace_id, policy_id) REFERENCES policies(workspace_id, policy_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workspace_slack_installations (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    team_id text NOT NULL,
    team_name text,
    enterprise_id text,
    bot_user_id text,
    bot_token_ciphertext text NOT NULL,
    bot_token_prefix text,
    scopes text,
    default_channel_id text,
    default_channel_name text,
    installed_by uuid,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'disconnected')),
    installed_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT workspace_slack_installations_team_uidx UNIQUE (team_id)
);

CREATE TABLE IF NOT EXISTS workspace_review_access (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE
);
