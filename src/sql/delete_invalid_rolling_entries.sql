DELETE FROM rolling_case_index
WHERE workspace_id = $1
  AND service_name = $2
  AND trace_id = $3
  AND ($4 = '' OR COALESCE(segment_id, span_id) = $4);
