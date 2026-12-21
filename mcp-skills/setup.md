# setup skill

Use this skill to onboard a project to Blackbox MCP quickly and safely.

Recommended workflow:
- Call `bootstrap_project` to provision or select a workspace and reveal an ingestion key.
- Configure `INGESTION_KEY` in your runtime.
- Send telemetry to the `otlpEndpoint` returned by `bootstrap_project` and verify it with `search_traces`. The Managed Cloud traces endpoints are `https://blackbox-ingest.softprobe.ai/v1/traces` for production and `https://blackbox-ingest-staging.softprobe.ai/v1/traces` for staging.
- Validate session-level visibility with `search_sessions` and `get_session`.
