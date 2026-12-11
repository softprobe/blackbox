DELETE FROM policy_rules
WHERE workspace_id = $1
  AND policy_id = $2
  AND rule_id = $3
RETURNING rule_id
