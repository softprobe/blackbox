INSERT INTO invalid_recording(workspace_id, service_name, trace_id, segment_id)
VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING;
