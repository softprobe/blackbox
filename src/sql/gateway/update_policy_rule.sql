UPDATE policy_rules
SET version = COALESCE($4, version),
    title = COALESCE($5, title),
    description = COALESCE($6, description),
    tier = COALESCE($7, tier),
    applicability = COALESCE($8, applicability),
    preconditions = COALESCE($9, preconditions),
    negative_constraints = COALESCE($10, negative_constraints),
    exceptions = COALESCE($11, exceptions),
    citation = COALESCE($12, citation),
    origin = COALESCE($13, origin),
    status = COALESCE($14, status),
    updated_at = now()
WHERE workspace_id = $1
  AND policy_id = $2
  AND rule_id = $3
RETURNING rule_id, policy_id, workspace_id, version, title, description, tier,
          applicability, preconditions, negative_constraints, exceptions, citation, origin, status,
          created_at, updated_at
