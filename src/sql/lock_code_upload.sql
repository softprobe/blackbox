SELECT pg_advisory_xact_lock(hashtextextended('code:' || workspace_id::text || ':' || $2::text, 0))
FROM (SELECT $1::uuid AS workspace_id) AS scope;
