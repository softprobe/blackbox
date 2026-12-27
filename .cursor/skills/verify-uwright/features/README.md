# Uwright feature verification map

Use this map to choose the user path and its focused regression checks. The full offline suite is `npm run verify`. The live Gemini ADC flow is separate because it calls Google services.

## Baseline

- Run commands from the repository root.
- Use Node.js 22.22.3 or newer and install project dependencies with `npm ci`.
- Install Chromium with `npx playwright install chromium` before the first browser check.
- Tests start local pages and temporary workspaces. Do not point them at a customer's app or data.
- Most model behavior tests stub the provider boundary. Use `npm run verify:gemini` when you need a real ADC request through all three e2e model roles.

## Driving conventions

- Start with `npm run verify` after changes that cross more than one feature.
- Use the focused Vitest command in a feature file when iterating on one area.
- Keep the exact command, stdout, stderr, and exit code in the evidence transcript.
- A passing mock-backed test does not prove external credentials or provider availability.
- The Gemini ADC smoke must report nonzero compiler, navigation, and judgment calls.
- Keep evidence outside temporary test workspaces and retain it after cleanup.

## Features

- [Flow authoring and runs](./flow-authoring-and-runs.md) covers initialization, validation, compilation, browser actions, checks, execution modes, lifecycle hooks and Playwright bindings.
- [Recordings and locks](./recordings-and-locks.md) covers strict replay, healing, lock status, diff, migration, and recovery.
- [Watch](./watch.md) covers the live browser view, pause and resume, manual actions, edits, and reruns.
- [CLI and MCP](./cli-and-mcp.md) covers the installed package, workspace commands, and MCP client integration.
- [Secrets and browser inputs](./secrets-and-browser-inputs.md) covers secret redaction, semantic input, taps, and replay safety.
