DELETE FROM control_config
WHERE workspace_id = $1
  AND service_name = $2
  AND kind = 'dedup_scene'
  AND payload->>'traceId' = $3
  AND ($4 = '' OR payload->>'segmentId' = $4);
