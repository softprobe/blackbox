SELECT COUNT(*)::bigint
FROM policy_sources
WHERE workspace_id = $1
  AND policy_id = $2
