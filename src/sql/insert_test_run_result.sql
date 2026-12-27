INSERT INTO test_run_result (
    workspace_id, id, run_id, service_name, case_id, replay_id,
    kind, status, passed, failure_category, git_sha, duration_ms, payload, executed_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
RETURNING workspace_id, id, run_id, service_name, case_id, replay_id,
          kind, status, passed, failure_category, git_sha, duration_ms, payload, executed_at
