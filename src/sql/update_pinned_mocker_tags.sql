UPDATE pinned_mocker
SET tags = COALESCE(pinned_mocker.tags, '{}'::jsonb) || $5::jsonb,
    payload = jsonb_set(
        pinned_mocker.payload,
        '{tags}',
        COALESCE(pinned_mocker.tags, '{}'::jsonb) || $5::jsonb,
        true
    ),
    updated_at = NOW()
WHERE workspace_id = $1
  AND provider = $2
  AND category = $3
  AND trace_id = $4
  AND ($6::text IS NULL OR span_id = $6)
  AND ($7::text IS NULL OR service_name = $7)
