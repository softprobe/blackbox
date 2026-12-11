SELECT policy_id
FROM policies
WHERE workspace_id = $1
  AND policy_id = $2
FOR UPDATE
