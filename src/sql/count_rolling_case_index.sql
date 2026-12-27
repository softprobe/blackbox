SELECT COUNT(*)::bigint AS total_count
FROM rolling_case_index
WHERE workspace_id = $1
  AND ($2::text IS NULL OR service_name = $2)
  AND ($3::text IS NULL OR category = $3)
  AND ($4::text IS NULL OR trace_id = $4)
  AND ($5::text IS NULL OR operation_name = $5)
  AND ($6::bigint IS NULL OR creation_time >= $6)
  AND ($7::bigint IS NULL OR creation_time <= $7)
  AND ($8::jsonb IS NULL OR tags @> $8)
  AND (expiration_time IS NULL OR expiration_time > $9)
  AND ($10::text[] IS NULL OR trace_id = ANY($10) OR record_id = ANY($10));
