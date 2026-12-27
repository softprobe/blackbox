SELECT service_name, trace_id, segment_id FROM invalid_recording
WHERE workspace_id = $1
  AND trace_id = ANY($2);
