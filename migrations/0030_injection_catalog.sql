-- Operator-owned. Application configuration editors do not write this table.
CREATE TABLE injection_catalog (
    workspace_id UUID PRIMARY KEY,
    payload JSONB NOT NULL
);
