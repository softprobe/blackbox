# Test Authoring Setup and Reference

Load this reference only when the target repository is missing runner scaffolding, deterministic cache configuration, secret slot bindings, or downstream trace assertion setup.

## Web runner scaffolding (`@playwright/test` + `@softprobe/e2e`)

Install `@softprobe/e2e`, `@playwright/test`, and `zod`, then configure `use.softprobe` in `playwright.config.ts` so browser requests propagate W3C `traceparent` headers to the backend.

- Prefer `@playwright/test` with `@softprobe/e2e/playwright` (`test`, `expect`, `trace`, `agent`).
- Add `afterEach` cleanup so tests stay idempotent across repeated local and CI runs.

## Zero-LLM deterministic CI cache (`.e2e/cache/`)

When authoring plain-English `agent.act` steps:

- Run locally with `.e2e/cache/` in `read-write` mode to record deterministic selectors and actions.
- Commit `.e2e/cache/` and run CI in `read-only` mode so CI executes deterministically with zero LLM calls.
- Verify the test passes in `read-only` cache mode before finishing.

## Secret slots (`SP_SECRET_<SLOT>`)

- Bind any `{ kind: "secret", slot }` semantic action input (passwords, tokens, payment cards) to `process.env.SP_SECRET_<SLOT>`.
- Never hardcode credentials or ask the user to paste secrets into prompts or tests.
- Flag only the missing `SP_SECRET_<SLOT>` environment variable names needed to run the test locally.

## Downstream backend assertions (`trace.outboundHttp`)

- Assert expected downstream HTTP/webhook/payment calls with `trace.outboundHttp` and forbidden calls with `trace.expectNoOutboundHttp`.
- Export `SOFTPROBE_TOKEN` and `SOFTPROBE_WORKSPACE_ID` when querying `BlackboxSink` in local or CI verification.

## Optional mobile add-on (iOS / Android)

When the target repo uses mobile E2E testing:

- Use `@softprobe/e2e/mobile` or the repository's Maestro workflow.
- For recorded mobile sessions, call `get_session_semantic_actions(session_id)` and prune `[non-interactive]` taps and exploratory swipes before writing the test.
