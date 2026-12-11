---
name: ui-testing
description: Author and verify deterministic Playwright or optional mobile E2E and regression tests using Softprobe @softprobe/e2e and Blackbox MCP. Use when writing new E2E tests from plain-English goals, turning recorded Explorer sessions into tests, or converting failing traces into regression tests.
when_to_use: UI testing, E2E test, Playwright, @softprobe/e2e, semantic actions, regression test, .e2e/cache, Maestro, generate_e2e_test
---

# Softprobe UI Testing

Author and locally verify deterministic E2E and regression tests across web (`@playwright/test` + `@softprobe/e2e`) and optional mobile (`@softprobe/e2e/mobile` or Maestro).

## Workflow routing

Inspect the target repo's existing test setup first, then route by input:

1. **Zero-instrumentation UI-only (web or mobile)** (a goal or setup request with no session URL and no backend check requested):
   - Do **not** require Explorer login, Blackbox MCP auth, or an `INGESTION_KEY`.
   - Inspect the target repo's runner (`@softprobe/e2e`, `@playwright/test`, or `@softprobe/e2e/mobile` / Maestro) and routes/screens. If the user did not name a specific flow (for example, `"Test this web app with Softprobe"`), do not ask them to pick one; automatically choose the primary user journey from the codebase.
   - Never stop at empty config or a trivial title-check smoke test: scaffold missing config, write and run a real starter test for that user journey (using `agent.act` + `.e2e/cache/` or Playwright locators), and end by listing 3 concrete next capabilities for their repo (add another plain-English flow, add backend `trace.outboundHttp` checks via `/blackbox:setup`, or generate from a recorded Explorer session).
2. **UI + backend API validation** (plain-English spec with `trace.outboundHttp` or `trace.expectNoOutboundHttp`):
   - Inspect the runner, ensure `BlackboxSink` and backend tracing are configured (or run `/blackbox:setup`), write the test, and verify both UI and backend assertions locally.
3. **Recorded session** (`session_id` or Explorer session URL):
   - Call `get_session_semantic_actions(session_id)` (`include_passive: false` unless scroll/resize assertions are needed) to read flow segments, CSS/ARIA locators, and caused `trace_id`s.
   - Prune `[non-interactive]` clicks and retried failed attempts that do not belong in the flow.
   - Call `get_trace(trace_id)` on key caused traces to inspect HTTP bodies and downstream `CLIENT` calls, then write the test with stable locators and backend assertions.
4. **Failing-trace regression** (`trace_id` or trace URL):
   - Call `get_trace(trace_id)` to inspect failed statuses, error payloads, or dropped downstream HTTP calls.
   - If the trace has `session.id`, call `get_session_semantic_actions` to recover the UI steps leading to the failure.
   - Write a minimal deterministic regression test reproducing the failure and asserting the expected UI + backend outcome.

Run the test locally until it passes, and add `afterEach` cleanup so repeated runs stay idempotent.

## On-demand setup reference

Only read [references/test-authoring.md](references/test-authoring.md) when the target repo is missing runner scaffolding (`playwright.config.ts` / `@softprobe/e2e`), `.e2e/cache/` zero-LLM CI replay setup, `SP_SECRET_<SLOT>` secret bindings, `BlackboxSink` trace assertion config, or mobile Maestro wiring.
