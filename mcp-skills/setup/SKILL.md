---
name: setup
description: MCP-first onboarding for workspace and telemetry setup.
---

# setup skill

Use this skill to onboard a project to Blackbox MCP quickly and safely.

Recommended workflow:
- Call `bootstrap_project` to provision or select a workspace and reveal an ingestion key.
- Configure `INGESTION_KEY` in your runtime.
- Send telemetry to `/v1/traces` (or `/api/thelake/v1/traces` on the Cloudflare Explorer edge) and verify data lands with `search_traces`.
- Validate session-level visibility with `search_sessions` and `get_session`.
