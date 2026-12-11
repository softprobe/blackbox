SELECT rule_id, policy_id, workspace_id, version, title, description, tier,
       applicability, preconditions, negative_constraints, exceptions, citation, origin, status,
       created_at, updated_at
FROM policy_rules
WHERE workspace_id = $1
  AND policy_id = $2
ORDER BY rule_id ASC
