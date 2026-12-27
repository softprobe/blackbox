DELETE FROM pinned_mocker
WHERE workspace_id = $1
  AND service_name = $2
  AND trace_id = $3
  AND ($4 = '' OR COALESCE(NULLIF(payload->>'segmentId', ''), span_id) = $4);
