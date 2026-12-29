# Verify Twright

Use this guide to check Twright's supported user paths and keep proof outside temporary test workspaces.

## Launch

Twright is a CLI and Node.js package. It has no long-running app server for verification. From the `twright/` package directory, install dependencies and build the CLI:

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

From the `twright/` package directory, run the full offline verification set:

```sh
npm run verify
```

This command runs type checking, Biome checks, Vitest behavior tests, a production build, a packed-package smoke run, and an MCP client smoke run. Consult [the feature map](./features/README.md) to run the focused check for one user path.

For a live Gemini ADC check, set `GOOGLE_VERTEX_PROJECT` and `GOOGLE_VERTEX_LOCATION`, confirm Google ADC is available, and run:

```sh
export TWRIGHT_LIVE_AI='{"provider":"gemini","geminiAuth":"adc"}'
npx vitest run tests/live-ai.test.ts
```

The live flow must pass and report positive compiler, navigation, and judgment call counts. This call uses the configured Google Cloud project and may incur model usage charges. Unset `TWRIGHT_LIVE_AI` before an offline run.

## Evidence

Capture the command and full output in a directory outside the checkout. Keep the transcript after cleanup:

```sh
evidence_dir="$(mktemp -d "${TMPDIR:-/tmp}/twright-verify.XXXXXX")"
set -o pipefail
npm run verify 2>&1 | tee "$evidence_dir/verify.log"
```

For Gemini ADC, append the live result to the same transcript:

```sh
npx vitest run tests/live-ai.test.ts 2>&1 | tee -a "$evidence_dir/verify.log"
```

The proof is the command output and exit code. The live tests assert per-role model calls. Do not copy credentials, ADC tokens, screenshots, or full traces into evidence.

## Cleanup

The test suites, package smoke, MCP smoke, and Gemini smoke close the processes and remove the temporary workspace they create. Do not kill processes by name. The evidence directory is outside the temporary workspace and must remain after cleanup.

If a run fails, preserve the evidence transcript, inspect the reported error, and rerun the cleanup-owning command before another attempt. Do not remove evidence while cleaning temporary state.
