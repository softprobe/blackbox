# Twright feature verification map

Use this map to choose the user path and its focused regression checks. The full offline suite is `npm run verify`. The live Gemini ADC flow is separate because it calls Google services.

## Baseline

- Run commands from the `twright/` package directory.
- Use Node.js `^22.22.3 || >=24.8.0` and install project dependencies with `npm ci`.
- Install Chromium with `npx playwright install chromium` before the first browser check.
- Tests start local pages and temporary workspaces. Do not point them at a customer's app or data.
- Most model behavior tests stub the provider boundary. Follow the [live AI instructions](../README.md#drive) when you need a real ADC request through all three e2e model roles.

## Driving conventions

- Start with `npm run verify` after changes that cross more than one feature.
- Use the focused Vitest command in a feature file when iterating on one area.
- Keep the exact command, stdout, stderr, and exit code in the evidence transcript.
- A passing mock-backed test does not prove external credentials or provider availability.
- The Gemini ADC smoke must report nonzero compiler, navigation, and judgment calls.
- Keep evidence outside temporary test workspaces and retain it after cleanup.

## Features

- [Independent install and release](../../RELEASING.md) uses `twright/package-lock.json`, the `twright` npm package and `twright-v*` tags. Run `npm run build && node tests/package-smoke.mjs` to check the actual tarball in a fresh project without Blackbox.
- [Upgrade from Uwright](../../README.md#install-or-upgrade) keeps existing workspace layouts and rejects ambiguous configurations. Run `npx vitest run tests/workspace-layout.test.ts tests/reviewed-checks.test.ts` to verify paths, pending reviews and approval requirements.
- [Suites](../../SUITES.md) support folder selection, explicit outcome review and saved plans. Run `npm run build && node tests/suite-ui.mjs` to inspect the browser experience and `npx vitest run tests/suite-core.test.ts tests/independent-outcomes.test.ts` for execution and verdicts.
- [Coding agent plans](../../AGENT.md) support Playwright, e2e and Maestro. Run `npm run build && node tests/agent-native.mjs && node tests/agent-watch.mjs` for web driver execution and generated code. Run `npx vitest run tests/agent-maestro.test.ts` for the Maestro adapter.

- [Flow authoring and runs](./flow-authoring-and-runs.md) covers initialization, validation, compilation, browser actions, checks, execution modes, lifecycle hooks and Playwright bindings.
- [Recordings and locks](./recordings-and-locks.md) covers strict replay, healing, lock status, diff, migration, and recovery.
- [Watch](./watch.md) covers the live browser view, pause and resume, manual actions, edits, and reruns.
- [CLI and MCP](./cli-and-mcp.md) covers the installed package, workspace commands, and MCP client integration.
- [Secrets and browser inputs](./secrets-and-browser-inputs.md) covers secret redaction, semantic input, taps, and replay safety.
