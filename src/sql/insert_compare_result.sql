INSERT INTO compare_result (
    workspace_id,
    id,
    plan_id,
    item_id,
    case_id,
    diff_status,
    diffs,
    created_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
ON CONFLICT (workspace_id, id) DO UPDATE SET
    diff_status = EXCLUDED.diff_status,
    diffs = EXCLUDED.diffs
RETURNING
    workspace_id,
    id,
    plan_id,
    item_id,
    case_id,
    diff_status,
    diffs,
    created_at
