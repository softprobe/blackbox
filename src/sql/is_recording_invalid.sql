SELECT EXISTS (
    SELECT 1 FROM invalid_recording
    WHERE workspace_id = $1
      AND service_name = $2
      AND trace_id = $3
      AND segment_id IN ('', $4)
);
