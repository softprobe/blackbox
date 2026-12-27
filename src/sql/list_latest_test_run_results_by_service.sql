SELECT DISTINCT ON (case_id)
       workspace_id, id, run_id, service_name, case_id, replay_id,
       kind, status, passed, failure_category, git_sha, duration_ms, payload, executed_at
FROM test_run_result
WHERE workspace_id = $1 AND service_name = $2
ORDER BY case_id, executed_at DESC, id DESC
