SELECT workspace_id, id, kind, service_name, replay_id, trace_id, payload, recorded_at
FROM replay_audit_event
WHERE workspace_id = $1
  AND kind = $2
  AND ($3::text IS NULL OR replay_id = $3)
  AND ($4::text IS NULL OR service_name = $4)
ORDER BY recorded_at ASC, id ASC
LIMIT $5
