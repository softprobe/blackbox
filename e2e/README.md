# Blackbox capture E2E

This suite verifies browser SDK and OpenTelemetry eBPF Instrumentation (OBI) capture from the published Travel OTA demo. It checks the complete flight search, booking, payment, issuance, and order lookup in one persisted session. It verifies correlated traces and HTTP payloads in TheLake, browser replay, session queries through MCP, and the rendered Explorer graph. It also checks that stored traces survive a server restart and ingestion resumes with the persisted PostgreSQL key or the reissued SQLite local key.

| Mode | DuckLake catalog | Workspace storage |
| --- | --- | --- |
| `sqlite-isolated` | SQLite | Isolated |
| `postgres-isolated` | Disposable PostgreSQL | Isolated |
| `postgres-shared` | Disposable PostgreSQL | Shared |

All three modes use `AUTH_MODE=local` and local Parquet storage. The harness starts Blackbox and, for Postgres modes, a fresh Postgres container on a per-mode Docker network. It starts the demo and OBI on that network when capture tests need them. Browser-facing listeners are published on ephemeral loopback ports. The suite reveals a fresh workspace ingestion key from the disposable Blackbox instance and removes the stack and run data on exit.

The workspace invitation browser test runs the packaged Explorer with a disposable PostgreSQL database and test Supabase and EmailEngine endpoints. It checks the message received by the relay, follows the delivered link, verifies persisted membership, and confirms that inviting an existing member sends no additional email. Run it with `make e2e` or select `e2e/test_workspace_invitation.py` in pytest. The `gateway_and_blackbox_mcp` Rust integration test covers the invitation API through `make test`.

The mobile MCP test in `e2e/test_mcp_queries.py` submits synthetic Android actions for both host and in-app capture. It checks the bundle ID, masked input and linked HTTP calls in the persisted timeline. Both session queries return the app identity in `app_id`, including queries with an explicit time range.

The SQLite lane verifies the local single-workspace contract and the on-disk catalog. The PostgreSQL lanes provision a second workspace through the storage control API. They check that workspace storage is physically separate or shared as configured, and that trace and session queries return only the caller's own spans even when both workspaces write the same identifiers. The PostgreSQL isolated lane uses the metadata schema `telemetry` to cover the same name appearing inside telemetry attribute keys.

## Build contract

Run the commands below from the Blackbox repository root. With `BLACKBOX_IMAGE` unset, the harness runs `make image IMAGE=softprobe/blackbox:local` once per pytest run. The root `Cargo.toml` owns the Rust crate and pins TheLake as a Cargo Git dependency. The Explorer SPA lives at `./explorer` and must be built and embedded by the Blackbox build. The root `Dockerfile` must produce a runnable Linux Blackbox image. The current Dockerfile packages `dist/image/bin/` and `dist/image/lib/`. Run `make image` from the repository root to build the bundle and image.

Set `BLACKBOX_IMAGE` to use an existing local image or pull a registry image. The image must start `blackbox serve`, honor `CONFIG_FILE`, and include the DuckDB library, DuckLake extension at `/app/dist/ducklake.duckdb_extension`, and embedded Explorer SPA. It must support separate UI and TheLake HTTP listeners and all three catalog modes.

## Run the suite

Install Python 3.10+, `uv`, Node.js 22+, npm, Git, and Docker with Compose on a Linux Docker host with eBPF support. The Docker daemon needs to support privileged OBI with the demo's PID and network namespaces. Install Playwright Chromium and its system libraries before the live run.

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/e2e/.cache/playwright" \
  uv run --no-project --with-requirements e2e/requirements.txt playwright install chromium

python3 e2e/verify_target.py --target demo-ota-local --dry-run --json

PLAYWRIGHT_BROWSERS_PATH="$PWD/e2e/.cache/playwright" CI=true \
  python3 e2e/verify_target.py --target demo-ota-local
```

Both `make e2e` and the target runner execute the Python harness unit tests once and the live tests in each selected storage mode. Use `BLACKBOX_IMAGE=softprobe/blackbox:local` to reuse the image built by `make image`. Select a single lane with `make e2e STORAGE_MODE=postgres-shared`. For a quick check of the harness alone, run the following commands.

```sh
uv run --no-project --with-requirements e2e/requirements.txt python -m pytest e2e -m unit
node --test e2e/web-record-package.test.mjs
```

The live run pulls public Docker images when missing and downloads the official OBI v1.0.0 binary from GitHub. The release candidate builds `@softprobe/web-record` and `@softprobe/tracing` from the [pinned public SDK commit](https://github.com/softprobe/softprobe-js/commit/c0f3c62db83b40d47a6083279f54bd9bd07100cf) to exercise fast navigation and credential-free same-origin exports. Set `WEB_RECORD_VERSION` to test an npm release or `WEB_RECORD_TARBALL_DIR` to test local package tarballs. Node dependencies and capture caches are local to `e2e/`. Startup failures leave redacted Docker diagnostics under `e2e/.cache/diagnostics/`.

The automated fixture is the digest-pinned
`docker.io/softprobe/demo-ota:v3.0.0-classic` image. The browser test runs the
trip with the documented module initialization and again with the HTML script
and `data-softprobe-options`. Playwright adds the script to the test browser's
documents and serves the npm package's UMD artifact at the versioned script
URL. Both setups use synthetic traveler and payment values and the demo's
default NDC service. In the module run, Playwright drops the response after
Blackbox first accepts an order lookup telemetry packet and confirms that the browser
resends the same bytes. The stored session check requires one copy of each
span and retains the browser and backend order lookup payloads.

To rehearse an airline simulator change, start the [simulator at the release-candidate commit](https://github.com/softprobe/sp-airline-ndc/tree/a7a7e5169b0fb5ba65e7ef6b5fc13733642ad3a7) with its local state and wait for `GET /health` to return HTTP 200. Make it reachable from the demo container and set `AIRLINE_NDC_BASE_URL` to that address with the `/ndc/v21.3` suffix. The same demo image and capture checks then run against the candidate simulator.

```sh
AIRLINE_NDC_BASE_URL="$NDC_URL" CI=true \
  uv run --no-project --with-requirements e2e/requirements.txt python -m pytest \
  --storage-mode=sqlite-isolated e2e/test_session_ingest.py e2e/test_collector_grpc.py
```

The session test reports the demo image, SDK source and version, browser setup, UTC bounds, session ID, and trace IDs
for search, booking, payment, and order lookup in `e2e/.cache/session-verification/`. It compares browser and REST
payloads to the fields observed in the actual demo, verifies payment masking in
browser telemetry, and looks for a linked sandbox authorization and a
`TICKET_ISSUED` notification for the same booking. HTTP traces unrelated to the
business journey, including health checks, status polls, and ingest traffic,
fail the evidence check.

## Verify a standard OpenTelemetry browser session

This example runs the published demo-ota v3.0.0-rc.1 classic image with the traditional Java service. Playwright initializes the standard OpenTelemetry browser SDK in the test browser. The browser uses `@opentelemetry/sdk-trace` 3.1.2 and the OTLP/HTTP protobuf exporter 0.302.0. A loopback OpenTelemetry Collector allows the demo origin and adds the workspace credential when forwarding telemetry to Blackbox.

Provide the Java capture agent JAR through `E2E_AGENT_JAR`. After installing Playwright Chromium as above, use Node.js 22.15 or later and run:

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python e2e/verify_otel_browser.py
```

The readback compares all four browser CLIENT spans with their Java SERVER children and checks scoped request and response fields, payment masking, authorization, and ticket issuance. This setup supplies HTTP traces and approved bodies. Use [Blackbox browser recording](https://docs.softprobe.ai/en/blackbox/reference/web-record) when you also need semantic actions and DOM replay.

## Verify a Managed Cloud session

Provide a test workspace's `INGESTION_KEY` and a separate authenticated `BLACKBOX_API_KEY` for queries. Pass the environment's OTLP origin as `--ingest-url` and the Explorer origin as `--query-url`. The registered staging target drives synthetic classic trips through `https://blackbox-staging.softprobe.ai` directly and via an OpenTelemetry Collector, then queries committed business payloads, correlation, masked browser actions and replay through `https://blackbox-staging.softprobe.ai`.

```sh
CI=true python3 e2e/verify_target.py --target demo-ota-managed-staging --dry-run --json
CI=true python3 e2e/verify_target.py --target demo-ota-managed-staging
```

Each trip prints its session ID, UTC bounds, browser acknowledgement statuses and the shared verifier's evidence errors. Use `--transport direct` or `--transport collector` with `e2e/verify_managed_session.py` to repeat one path.

## Verify a captured session

The verification command waits for the same committed span, payload, and replay checks used by the automated classic capture test. To repeat the classic verification while the captured session is still available, use its JSON result from `e2e/.cache/session-verification/`. The result carries the synthetic journey expectations recorded by the browser driver.

```sh
uv run --no-project --with-requirements e2e/requirements.txt python e2e/verify_session.py \
  --url "$QUERY_URL" --flavor classic --journey-file "$JOURNEY_RESULT"
```

### Verify an agent flavor

Launch the [v3.0.0 agent image recipe](https://github.com/softprobe/demo-ota/releases/tag/v3.0.0)
with its model provider and a Blackbox overlay that captures approval and payment. Drive search,
offer selection, booking approval, and pay-and-issue in the browser. Use the
session ID and booking outcomes observed in the app or Explorer. Supply the
query base URL for the same workspace and the UTC window for that session. For
an authenticated deployment, the command reads a query credential from
`BLACKBOX_API_KEY`.

```sh
uv run --no-project --with-requirements e2e/requirements.txt python e2e/verify_session.py \
  --url "$QUERY_URL" --flavor vercel-ai --session-id "$SESSION_ID" \
  --from "$START_UTC" --to "$END_UTC" --booking-id "$BOOKING_ID" \
  --confirmation "$CONFIRMATION" --from-airport LHR --to-airport CDG
```

Use `langgraph-py` or `google-adk-py` for the corresponding image. Pass the image and digest with `--image` to identify the artifact in the JSON result. Add
`--expect-reasoning` when the model exposes reasoning for the run. For a Vercel
AI provider that returns visible reasoning, use `--expect-reasoning-span` to
require a committed `vercel-ai.generation.reasoning` child for each recorded
assistant reasoning part under its generating model span in the same trace and
session. The legacy joined reasoning attribute requires one child. Omit
the reasoning flags when the provider returns no visible reasoning. The verifier
queries committed spans and replay and requires causal browser, agent, and REST
paths, tool inputs and outputs, model messages, and business payloads. Each
successful approval or payment needs an agent HTTP server span with the browser's
review request ID, the approved booking outcome, and the relevant REST operation
and order verification beneath it. The payment trace must contain the linked sandbox authorization and ticket issuance for the same booking. The command verifies an existing session.
The automated local target drives the classic flavor.
