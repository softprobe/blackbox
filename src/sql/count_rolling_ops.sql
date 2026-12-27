SELECT
    category,
    operation_name,
    COUNT(*)::bigint AS case_count
FROM rolling_case_index
WHERE workspace_id = $1
  AND service_name = $2
  AND ($3::bigint IS NULL OR creation_time >= $3)
  AND ($4::bigint IS NULL OR creation_time <= $4)
  AND (expiration_time IS NULL OR expiration_time > $5)
GROUP BY category, operation_name
ORDER BY category ASC, operation_name ASC;
