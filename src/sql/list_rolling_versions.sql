SELECT
    COALESCE(record_version, '') AS record_version,
    COUNT(*)::bigint AS case_count
FROM rolling_case_index
WHERE workspace_id = $1
  AND service_name = $2
  AND category = ANY($3)
  AND creation_time >= $4
  AND creation_time <= $5
  AND (expiration_time IS NULL OR expiration_time > $6)
GROUP BY COALESCE(record_version, '')
ORDER BY record_version ASC;
