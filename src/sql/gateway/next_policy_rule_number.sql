SELECT COALESCE(MAX(substring(rule_id FROM '^R-([0-9]+)$')::bigint), 0) + 1
FROM policy_rules
WHERE workspace_id = $1
  AND policy_id = $2
  AND rule_id ~ '^R-[0-9]+$'
