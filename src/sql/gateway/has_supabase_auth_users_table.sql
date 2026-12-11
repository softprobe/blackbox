SELECT 1
FROM information_schema.tables
WHERE table_schema = 'auth'
  AND table_name = 'users'
LIMIT 1
