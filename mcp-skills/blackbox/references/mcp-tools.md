# Blackbox MCP tool reference

Use `tools/list` to discover the tools available to your workspace at `https://explorer.softprobe.ai/mcp`. Blackbox defines its built-in tools in `src/blackbox_mcp/tools.rs`.

## Auth and workspaces

- `whoami`. No parameters. Checks Explorer login and lists workspaces.
- `list_workspaces`. No parameters. Lists workspaces for the signed-in user.
- `select_workspace` — `workspace_id` (string, required). Sets the active workspace when the API returns `workspace_picker_required`.

## Sessions

- `search_sessions`
  - Required: `from_time` (ISO-8601 UTC), `to_time` (ISO-8601 UTC). `from` and `to` are aliases.
  - Optional: `limit` (integer, default 50, max 100), `cursor` (string, supported when `order_by` is `start_time`), `agent_name` (string; `agent_id` is an alias), `model_name` (string), `user_id` (string), `has_errors` (boolean), `order_by` (`start_time` | `error_count` | `duration` | `total_tokens` | `total_cost`), `order` (`asc` | `desc`)
- `get_session`
  - Required: `session_id` (string)
  - Optional: `from` (ISO-8601 UTC), `to` (ISO-8601 UTC)
  - There is no `limit` argument. When the session payload already includes spans, the result keeps those spans.
- `get_session_spans`
  - Required: `session_id` (string)
  - Omits screen recordings
- `get_session_ui_recording`
  - Required: `session_id` (string)
  - Optional: `limit` (integer `1..200`, default 50)
  - Returns the browser screen recording for that session (`batches` and `events`). A screen recording is not a span or a trace.
- `get_session_semantic_actions`
  - Required: `session_id` (string)
  - Optional: `include_passive` (boolean, default `false`), `format` (`"text"` | `"json"`, default `"text"`)
  - Returns a compact semantic action timeline (flow segments, CSS/ARIA locators, `[non-interactive]` noise tags, and caused `trace_id`s with HTTP status and 1-line downstream summaries).

## Spans

- `search_spans`
  - Required: `from_time` (ISO-8601 UTC), `to_time` (ISO-8601 UTC)
  - Optional: `session_id` (string), `trace_id` (string), `span_types` (comma-separated string), `model_name` (string), `user_id` (string), `limit` (integer), `cursor` (string)
  - Omits screen recordings. Use `get_session_ui_recording` for the browser recording.
  - The Blackbox server's MCP endpoint also accepts `name` (exact stored span name), `service` (exact service name), and `status` (`unset`, `ok`, or `error`). Pass the same filters when following a cursor.
- `get_span`
  - Required: `span_id` (string)
  - Optional: `from` (ISO-8601 UTC, defaults to 90-day lookback), `to` (ISO-8601 UTC, defaults to now), `session_id` (string)

## Traces

- `search_traces`
  - Optional: `query` (TraceQL selector, e.g. `{}` or `{ status = error && .sp.session.id !~ ".+" }`), `from_time` (ISO-8601 UTC), `to_time` (ISO-8601 UTC), `min_duration` (string, e.g. `100ms`), `max_duration` (string, e.g. `5s`), `limit` (integer, default 20)
- `list_trace_tags`
  - Lists available span and resource attribute tag names for TraceQL queries.
  - Optional: `from_time` (ISO-8601 UTC), `to_time` (ISO-8601 UTC)
- `list_trace_tag_values`
  - Lists observed values for a TraceQL attribute tag.
  - Required: `tag` (string)
  - Optional: `from_time` (ISO-8601 UTC), `to_time` (ISO-8601 UTC)
- `get_trace`
  - Required: `trace_id` (string)
  - Optional: `from` (ISO-8601 UTC, defaults to 90-day lookback), `to` (ISO-8601 UTC, defaults to now), `session_id` (string), `limit` (integer), `cursor` (string)

## Logs

- `logs_by_session`
  - Required: `session_id` (string)
  - Optional: `from` (ISO-8601 UTC), `to` (ISO-8601 UTC), `limit` (integer `1..500`, default 100)
- `logs_by_trace`
  - Required: `trace_id` (string)
  - Optional: `from` (ISO-8601 UTC), `to` (ISO-8601 UTC), `limit` (integer `1..500`, default 100)

## Services, agents, and Workspace Ingestion Keys

- `list_services`. No parameters. Lists observed `service.name` values from telemetry in the selected workspace.
- `list_agents`. No parameters. Lists observed `agent.name` values from telemetry in the selected workspace.
- `list_ingestion_keys`. No parameters. Lists Workspace Ingestion Keys (metadata only) for the selected workspace.
- `create_ingestion_key`
  - Required: `name` (non-empty string)
  - Returns the created Workspace Ingestion Key and its secret credential.
- `get_ingestion_key`
  - Optional: `key_id` (non-empty string; defaults to the workspace Default Ingestion Key)
  - Reveals the Workspace Ingestion Key credential.
- `rotate_ingestion_key`
  - Required: `key_id` (non-empty string)
  - Rotates the Workspace Ingestion Key and returns the replacement credential.
- `bootstrap_project`
  - Optional: `project_name` (non-empty string), `framework` (non-empty string), `environment` (non-empty string)
  - Provisions or reuses a workspace and reveals its Default Workspace Ingestion Key in one call for telemetry setup.

## Lisa AI QA instances

- `list_lisa_instances`. No parameters. Lists persistent Lisa AI QA computer instances for the active workspace.
- `provision_lisa_instance`
  - Required: `name` (non-empty string)
  - Optional: `idle_timeout_sec` (non-negative integer), `schedules` (array of `{ id, cron, path, method?, body?, enabled? }`)
  - Provisions a persistent Lisa AI QA computer instance pre-wired with Blackbox MCP access.
- `manage_lisa_instance`
  - Required: `instance_id` (non-empty string), `action` (`"wake"` | `"sleep"` | `"update_schedule"` | `"delete"`)
  - Optional: `idle_timeout_sec` (non-negative integer), `schedules` (array of schedules, used with `"update_schedule"`)
