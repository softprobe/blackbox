SELECT
    workspace_id,
    id,
    plan_id,
    item_id,
    case_id,
    diff_status,
    diffs,
    created_at
FROM compare_result
WHERE workspace_id = $1
  AND ($2::varchar IS NULL OR plan_id = $2)
  AND ($3::varchar IS NULL OR case_id = $3)
ORDER BY created_at DESC, id ASC
LIMIT $4
