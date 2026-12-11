INSERT INTO policy_rules (
    workspace_id, policy_id, rule_id, version, title, description, tier,
    applicability, preconditions, negative_constraints, exceptions, citation, origin, status,
    created_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now(), now())
ON CONFLICT (workspace_id, policy_id, rule_id)
DO UPDATE SET version = EXCLUDED.version,
              title = EXCLUDED.title,
              description = EXCLUDED.description,
              tier = EXCLUDED.tier,
              applicability = EXCLUDED.applicability,
              preconditions = EXCLUDED.preconditions,
              negative_constraints = EXCLUDED.negative_constraints,
              exceptions = EXCLUDED.exceptions,
              citation = EXCLUDED.citation,
              origin = EXCLUDED.origin,
              status = EXCLUDED.status,
              updated_at = now()
RETURNING rule_id, policy_id, workspace_id, version, title, description, tier,
          applicability, preconditions, negative_constraints, exceptions, citation, origin, status,
          created_at, updated_at
