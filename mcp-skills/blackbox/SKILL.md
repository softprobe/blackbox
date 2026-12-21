---
name: blackbox
description: Investigate Softprobe Blackbox sessions, OpenTelemetry traces, spans, and logs in Explorer, and manage Workspace Ingestion Keys via hosted MCP at https://blackbox.softprobe.ai/mcp. Use when debugging agent runs, tool errors, LLM generations, trace latency, managing Lisa instances, or bootstrapping telemetry and ingestion keys.
when_to_use: Softprobe Blackbox, Explorer sessions, traces, spans, logs, TraceQL, ingestion key, bootstrap project, blackbox MCP, coding agent trajectory capture, lisa
---

# Softprobe Blackbox

Query recorded sessions, OpenTelemetry traces, spans, and correlated logs in [Softprobe Explorer](https://blackbox.softprobe.ai/explorer), manage Workspace Ingestion Keys and Lisa instances, and inspect observed services and `agent.name` agents via `https://blackbox.softprobe.ai/mcp` (server `blackbox`).

For staging, use `https://blackbox-staging.softprobe.ai/mcp` (server `blackbox-staging`). Link sessions under `/explorer` on the hostname for the selected environment.

If `blackbox` tools are unavailable, tell the user to add the server in their client and complete browser OAuth on first use. Never ask for a JWT or bearer token. For Playwright or mobile tests, use [ui-testing](../ui-testing/SKILL.md).

## Tool routing

| Need | Tool | Notes |
|---|---|---|
| Check auth and workspaces | `whoami`, `list_workspaces` | Run when auth or workspace context is unclear |
| Switch active workspace | `select_workspace` | Call when the API returns `workspace_picker_required` |
| Search sessions in a window | `search_sessions` | Requires UTC `from_time` and `to_time` |
| Inspect one session | `get_session`, `get_session_spans` | Pass `session_id`. Span lists omit screen recordings |
| Read the browser screen recording | `get_session_ui_recording` | Pass `session_id`. Playback batches and events, not spans or traces |
| Read UI semantic action timeline | `get_session_semantic_actions` | Pass `session_id`; used by `ui-testing` |
| Search spans in a window | `search_spans` | Requires UTC `from_time` and `to_time` |
| Inspect one span | `get_span` | Pass `span_id`; optional `from`, `to`, `session_id` |
| Search traces with TraceQL | `search_traces` | Includes unassigned traces without `session_id` |
| Discover TraceQL tag names and values | `list_trace_tags`, `list_trace_tag_values` | Inspect span/resource attributes before `search_traces` |
| Inspect one trace | `get_trace` | Pass `trace_id`. Add RFC 3339 `from` and `to` timestamps or `session_id` to scope the result. Use `limit` and `cursor` to page through spans. |
| Read correlated logs | `logs_by_session`, `logs_by_trace` | Bounded scan (`limit` 1 to 500, default 100) |
| List observed services and agents | `list_services`, `list_agents` | Read telemetry-discovered `service.name` and `agent.name` values |
| Manage Workspace Ingestion Keys | `list_ingestion_keys`, `create_ingestion_key`, `get_ingestion_key`, `rotate_ingestion_key` | Default key reveals without arguments; treat outputs as secrets |
| Bootstrap workspace telemetry setup | `bootstrap_project` | Reuses or creates workspace and reveals Default Ingestion Key |
| Manage Lisa AI QA instances | `list_lisa_instances`, `provision_lisa_instance`, `manage_lisa_instance` | List, create, wake/sleep, update schedules, or delete |

For full parameter schemas, defaults, and enum values, read [references/mcp-tools.md](references/mcp-tools.md).

## Investigation workflow

1. If workspace selection is required, call `list_workspaces` then `select_workspace`.
2. Start from the narrowest identifier available (`session_id`, `trace_id`, or `span_id`), or bound the query with `search_sessions` / `search_traces` in a UTC ISO-8601 window.
3. For a failing session, call `get_session` and `get_session_spans`, then check `logs_by_session` or `get_trace` for root-cause errors.
4. Cite exact `session_id`, `trace_id`, and `span_id` values in findings, and link sessions as `https://blackbox.softprobe.ai/explorer?session=<session_id>`.

## Guardrails and onboarding

- Treat `create_ingestion_key`, `get_ingestion_key`, `rotate_ingestion_key`, and `bootstrap_project` outputs as sensitive credentials; only call them when the user asks to bootstrap telemetry, enable trajectory capture, or manage a key.
- Use the MCP connection for workspace operations. Send telemetry to the separate ingest origin with the Workspace Ingestion Key and keep internal assertions server-side.
- Only read [references/trajectory-capture.md](references/trajectory-capture.md) when the user asks to capture their coding agent's own trajectory (Codex, Cursor, Claude Code, or OpenCode) into Explorer.
