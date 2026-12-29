---
name: verify-uwright
description: Verify Uwright's CLI, browser runtime, Watch UI, and MCP server after feature changes or before release.
---

# Verify Uwright

Use this skill to check Uwright's supported user paths and keep proof outside temporary test workspaces.

## Launch

Uwright is a CLI and Node.js package. It has no long-running app server for verification. From the repository root, install dependencies and build the CLI:

```sh
npm ci
npx playwright install chromium
npm run build
```

The automated checks start their own local HTTP pages, browser sessions, package installs, and MCP process. They use temporary directories and ephemeral ports.

## Doctor

Run the read-only CLI check after a build:

```sh
node dist/cli.js --help
```

Confirm that the output lists `init`, `validate`, `run`, `watch`, `lock`, and `mcp`. If it does not, rebuild before driving features.

## Drive

From the repository root, run the full offline verification set:

```sh
npm run verify
```

This command runs type checking, Biome checks, Vitest behavior tests, a production build, a packed-package smoke run, and an MCP client smoke run. Consult [the feature map](./features/README.md) to run the focused check for one user path.

For a live Gemini ADC check, set `GOOGLE_VERTEX_PROJECT` and `GOOGLE_VERTEX_LOCATION`, confirm Google ADC is available, and run:

```sh
npm run verify:gemini
```

The live flow must pass and report positive compiler, navigation, and judgment call counts. This call uses the configured Google Cloud project and may incur model usage charges. Standard `npm run verify` does not call an external model.

## Evidence

Capture the command and full output in a directory outside the checkout. Keep the transcript after cleanup:

```sh
evidence_dir="$(mktemp -d "${TMPDIR:-/tmp}/uwright-verify.XXXXXX")"
set -o pipefail
npm run verify 2>&1 | tee "$evidence_dir/verify.log"
```

For Gemini ADC, append the live result to the same transcript:

```sh
npm run verify:gemini 2>&1 | tee -a "$evidence_dir/verify.log"
```

The proof is the command output and exit code. The live Gemini report includes per-role call counts. Do not copy credentials, ADC tokens, screenshots, or full traces into evidence.

## Cleanup

The test suites, package smoke, MCP smoke, and Gemini smoke close the processes and remove the temporary workspace they create. Do not kill processes by name. The evidence directory is outside the temporary workspace and must remain after cleanup.

If a run fails, preserve the evidence transcript, inspect the reported error, and rerun the cleanup-owning command before another attempt. Do not remove evidence while cleaning temporary state.

## Helpers

`scripts/verify-gemini.mjs` runs a disposable browser flow using the compiled package and ADC. Run it with `npm run verify:gemini`; it removes its local test workspace and server when it exits.
