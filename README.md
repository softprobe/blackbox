# Blackbox

Your business runs on software. How much of what happens inside it can you go back and see?

**Blackbox is a full-fidelity, end-to-end session tracing tool for AI agents, web apps, and backend services.**

It’s the flight recorder for your business. It keeps a record of what customers do, what models see and generate, which tools agents call, and what your services send back. Keep that record affordably at scale and learn which workflows succeed, where customers get stuck, and how your agents handle real requests.

For Markdown end-to-end tests, see [Twright](twright/README.md). The standalone Twright executable includes the editor and Live view. It can use Blackbox sessions and Arex injection when a test needs them. You can install and run either product on its own.

[![Blackbox Explorer follows a flight search from browser replay through the agent’s travel_search tool to the airline’s HTTP response.](docs/images/flight-search.gif)](https://docs.softprobe.ai/en/blackbox/#watch-a-session-in-explorer)

- **Inspect the full session in [Softprobe Explorer](https://blackbox.softprobe.ai/explorer).** Replay the browser session, read model inputs and outputs, and trace tool calls into backend traces with full HTTP request and response bodies. Trajectory shows what happened in order. Session Graph shows how the calls connect.
- **Work with your existing tools.** Send OpenTelemetry traces and logs over OTLP, directly or through a Collector. Query sessions in the built-in Explorer, explore traces and logs in Grafana with TraceQL and LogQL, or analyze open Parquet with DuckDB, Spark, Trino, ClickHouse, Databricks, Athena, BigQuery, and Snowflake.
- **Keep the evidence that used to cost too much to store.** Teams sample traces and drop payloads to control storage costs. Blackbox uses compressed Parquet to make it practical to retain full HTTP bodies, model messages, and tool results at scale. When you self-host, you choose where the evidence lives. [Redaction and encryption](#redaction-and-encryption)
- **Speed up recurring queries.** Promote frequently queried attributes such as `user.id` or `order.id` to typed columns. TheLake’s benchmark measured **about 3× to 6× faster** workflow aggregations using a promoted column. [Column promotion](https://docs.softprobe.ai/en/blackbox/query/column-promotion) · [Benchmark](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#2-workspace-column-promotion-promoted-vs-variant-sql--sml-read-scaling)

[Watch a flight search in Explorer](https://docs.softprobe.ai/en/blackbox/#watch-a-session-in-explorer) to see the browser replay, model and tool activity, and the airline's HTTP response in one session.

See the [Blackbox documentation](https://docs.softprobe.ai/en/blackbox/) for setup and investigation workflows. [Choose an instrumentation method](https://docs.softprobe.ai/en/blackbox/instrumentation/) for OpenTelemetry language SDKs, automatic instrumentation, OBI, browser capture, or AI frameworks.

For conversational agents, the [optional agent memory gateway](memory/README.md) derives source-linked knowledge from OTLP events. Try its Python client or MCP tools to resume a conversation, recall a preference and inspect its evidence.

## Observability from first principles

**Capture the whole session. Query on demand.** Blackbox keeps the full record in low-cost object storage. Looking up a session by ID and time range keeps the read focused as your archive grows.

S3 Standard storage costs 2.3¢ per GB-month for the first 50 TB in US East (N. Virginia). [Amazon S3 pricing](https://aws.amazon.com/s3/pricing/)

**What a gigabyte buys.** [TheLake](https://github.com/softprobe/thelake) is the open-source data lake that stores Blackbox sessions. In its December 8, 2026 benchmark, 32 writers stored 29,175,360 full-payload spans in 196.37 GB of compressed Parquet on Google Cloud Storage. At 160 spans per session, that’s about 1.1 MB per benchmark session. At the same density, 50 sessions would take about 54 MB. One gigabyte is more than 10 times that footprint. [TheLake benchmark and workload](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#1-sustained-full-payload-ingestion--single-session-read-1w-to-32w)

**What a lookup reads.** In the same benchmark, a session lookup skipped more than 99% of Parquet files and returned all 160 spans in 396 ms at warm p50. [TheLake session-read benchmark](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#1-sustained-full-payload-ingestion--single-session-read-1w-to-32w)

## Full payloads at scale

### Perfect linear horizontal scaling

In [TheLake’s December 8, 2026 benchmark](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#1-sustained-full-payload-ingestion--single-session-read-1w-to-32w), **doubling the writers from 16 to 32 doubled sustained HTTP ingest from 1.83 GB/s to 3.65 GB/s**. Both runs averaged **114.1 MB/s per writer**.

![TheLake write throughput scales from 99.6 MB/s with one writer to 3.65 GB/s with 32 writers. Median warm reads stay under 400 ms at all six sizes.](docs/images/writer-linear-scaling.png)

At 32 writers, TheLake ingested **195,605 spans per second** in one workspace. Each simulated AI session carried 2.50 MiB of payloads across 160 spans.

| Writers | HTTP ingest | Committed flush | Parquet size | Warm read (p50) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 99.6 MB/s | 99.6 MB/s | 2.82 GB | 229 ms |
| 2 | 216.1 MB/s | 204.6 MB/s | 5.44 GB | 228 ms |
| 4 | 459.1 MB/s | 444.4 MB/s | 11.17 GB | 159 ms |
| 8 | 863.7 MB/s | 829.7 MB/s | 37.71 GB | 283 ms |
| 16 | 1.83 GB/s | 1.77 GB/s | 85.59 GB | 312 ms |
| 32 | 3.65 GB/s | 3.54 GB/s | 196.37 GB | 396 ms |

TheLake ran on GKE with Google Cloud Storage and PostgreSQL. Each writer had 4 vCPUs and 8 GiB of memory. Ingest and flush rates cover 30 seconds. After ingestion, one 2-vCPU reader fetched a session by ID and time range. The first lookup in the 32-writer dataset took 603 ms. Each median covers 10 warm reads.

[Reproduce the benchmark](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#3-reproduce) · [Writer sizing and delivery failures](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#4-writer-sizing-and-catalog-tuning)

### Read scaling and column promotion

In [TheLake’s read benchmark](https://github.com/softprobe/thelake/blob/main/docs/benchmarks/report.md#2-workspace-column-promotion-promoted-vs-variant-sql--sml-read-scaling), warm read throughput rose from **5.09 MB/s** on the small cluster to **32.87 MB/s** on the large cluster. On the large cluster, promoting the workflow attribute to a typed column made `GROUP BY` **6.12× faster**. Median query time fell from 597.6 ms to 97.7 ms.

![Warm read throughput across three cluster sizes and GROUP BY latency for a typed workflow column versus a VARIANT attribute.](docs/images/sml-read-scaling.png)

## Query your sessions

Open [Blackbox’s built-in Explorer](https://docs.softprobe.ai/en/blackbox/query/explorer) to find sessions and run SQL. Ask your coding agent to query sessions with [MCP](https://docs.softprobe.ai/en/blackbox/query/mcp), or connect scripts and internal tools with the [HTTP API](https://docs.softprobe.ai/en/blackbox/query/http-api).

For traces and logs, use Grafana with TraceQL and LogQL. Query the live DuckLake catalog directly from DuckDB. Check the connector, table types and catalog versions before using another direct reader. For Iceberg engines, follow the [Iceberg catalog guide](https://docs.softprobe.ai/en/blackbox/query/iceberg) to query existing files through a catalog integration. See [Query your sessions](https://docs.softprobe.ai/en/blackbox/query/) for engine-specific paths.

Already instrumented? [Send OTLP directly](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-directly) or [forward with a Collector](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-with-collector).

## Redaction and encryption

**Redact before export.** The [browser SDK](https://docs.softprobe.ai/en/blackbox/reference/web-record#configure-capture) captures same-origin JSON bodies by default. Set `redactJsonPaths: ["$.traveler"]` on the flight search route to replace passenger details in recorded requests and responses while keeping the offer ID and fare.

```json
{
  "offerId": "A1",
  "priceUsd": 330,
  "traveler": "[REDACTED]"
}
```

Mask private fields in browser replay separately. For structured tool inputs and outputs, extend the default redaction keys in [JavaScript](https://docs.softprobe.ai/en/blackbox/reference/tracing) or [Python](https://docs.softprobe.ai/en/blackbox/reference/softprobe-py). Filter or omit sensitive free text in prompts and responses. Test with synthetic data and check both **Replay** and **Graph** in Explorer.

**Encrypt in transit.** Keep local mode private because it allows access without sign-in. For [team deployments](deploy/helm/blackbox/README.md#access), require authentication and HTTPS for ingestion, Explorer and MCP. If you use an OpenTelemetry Collector, [configure TLS](https://opentelemetry.io/docs/collector/configuration/#using-certificates-in-the-collector) on both its receiver and exporter.

**Encrypt at rest.** Use encrypted storage for Parquet files, the catalog and backups. [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingServerSideEncryption.html) and [Google Cloud Storage](https://cloud.google.com/storage/docs/encryption) encrypt new objects by default. For local files, use an encrypted volume.

## Run locally

Download the archive for your platform from [GitHub Releases](https://github.com/softprobe/blackbox/releases), or build it with `make bundle`. Unpack it and run `bin/blackbox up`. The local server uses a SQLite catalog and local Parquet files. Send OpenTelemetry to `http://127.0.0.1:4318` and open Explorer at `http://127.0.0.1:8090`.

The native archive includes the signed DuckDB extensions for SQLite and local Parquet. You can start the local server and ingest and query traces without an internet connection.

The [Explorer SPA and telemetry contracts](explorer/) live in this repository. For frontend development, run `pnpm install --frozen-lockfile` and `pnpm dev` in `explorer/` with a local Blackbox server on port 8090. Use `pnpm typecheck` and `pnpm test` for frontend checks, then run `make e2e` at the repository root to verify the embedded UI in the Blackbox image.

### Install SDKs on disconnected Linux hosts

On a connected machine, download the native archive for your server and `blackbox-offline-sdks-linux.tar.gz` from the same Blackbox release. Verify each archive against its `.sha256` file before transferring it. Start the server from its native archive with `bin/blackbox up`. Extract the SDK archive on the agent machines or serve the extracted `offline/` directory from your intranet mirror.

The SDK archive includes npm tarballs with bundled runtime dependencies, Python 3.10–3.12 wheels, and verified OpenTelemetry OBI archives for Linux amd64 and arm64. Install a JavaScript SDK with `npm install --offline ./softprobe-js-packages/<package>.tgz` or the Python SDK with `python -m pip install --no-index --find-links ./softprobe-py-wheels 'softprobe[langchain]' opentelemetry-exporter-otlp-proto-grpc` after unpacking the corresponding archive under `offline/`. Bring the framework and other application dependencies with your application. Point the SDK's OTLP exporter at the Blackbox server on your network.

For zero-code capture, extract `obi` from the archive for the agent host and point `SP_OBI_BIN` at that executable when you run `blackbox run --agent obi --offline`.

## Verification

`make test` runs the Rust suite. On Linux, `make e2e` builds the Blackbox image and runs the [capture suite](e2e/) against all three supported storage and workspace configurations. Use `make e2e STORAGE_MODE=postgres-shared` to run one mode or set `BLACKBOX_IMAGE` to test a specific image.

The [Blackbox CI workflow](https://github.com/softprobe/blackbox/actions/workflows/ci.yml) runs the same storage matrix on pushes to `feat/rc`. Open the run for the candidate commit to find the tested image and native archive when the checks pass.

Pull request CI reuses Rust build outputs from successful runs of the same PR. Direct CI runs on `feat/rc` and `main` build Rust from scratch.

| Catalog | Workspace storage |
| --- | --- |
| SQLite | Isolated |
| PostgreSQL | Isolated |
| PostgreSQL | Shared |

## Build and release each product

| Product | Build from source | Install | Release |
| --- | --- | --- | --- |
| Blackbox | Run `make bundle` at the repository root. It builds Explorer and the Rust server. | Unpack the [native archive](https://github.com/softprobe/blackbox/releases) and run `bin/blackbox up`. | [Blackbox release](.github/workflows/release.yml) handles `v*` tags and publishes GitHub Releases. |
| [Twright](twright/README.md) | Run `npm ci` and `npm run build:binary` in `twright/` with the [Node.js version for your platform](twright/RELEASING.md#build-locally). | Unpack the [Twright archive](twright/RELEASING.md) for your platform. Put `twright` on your PATH and run `twright init`. | [Twright release](.github/workflows/twright-release.yml) publishes `twright-vX.Y.Z` archives with checksums. Blackbox keeps the default latest release. |

Twright includes its own runtime. Running the executable requires no separate Node.js or npm installation. The optional [JavaScript SDKs](https://github.com/softprobe/softprobe-js) provide test lifecycle hooks and Arex injection for programmatic tests.

[Twright CI](.github/workflows/twright-ci.yml) checks changes under `twright/` and its workflows. Blackbox and Arex CI skip changes confined to those paths. A pull request that changes both products runs both sets of checks.

## Run the Twright dashboard in Blackbox

The Linux Blackbox image includes Explorer and the [Twright QA server](twright/recordings/README.md).
The image starts Blackbox by default. To host the dashboard, run another container
from that same image with `node /app/twright/dist/qa-server.js --config /private/server.json`.
The [Helm chart](deploy/helm/blackbox/README.md#run-twright-qa) mounts the controller's private
configuration and recordings separately from telemetry storage.

Build with `make image` on Linux, or load the Linux amd64 image archive from a
Blackbox release after verifying its checksum. Blackbox release tags include
the chart package and image. Twright tags publish the standalone executable.

## Download CI builds

Successful [Blackbox CI](https://github.com/softprobe/blackbox/actions/workflows/ci.yml) runs on `main` and manual runs publish two Linux amd64 artifacts with checksums. They expire after three days. The daily `main` run refreshes the artifacts for downstream CI.

- `blackbox-linux-amd64` contains the native archive.
- `blackbox-image-linux-amd64` contains a Docker archive. `docker load -i blackbox-image-linux-amd64.tar.gz` loads `softprobe/blackbox:sha-<commit>`.

Download either artifact from the workflow run, or use `gh run download <run-id> --repo softprobe/blackbox --name <artifact-name>`. Use a successful run for the exact commit. If it has expired, dispatch Blackbox CI on a branch or tag at that commit. Tagged releases keep versioned native archives and checksums on the release page.

### Rehearse a native release

For a candidate branch, run `gh workflow run release.yml --ref feat/rc`. The [native release workflow](https://github.com/softprobe/blackbox/actions/workflows/release.yml) builds the Linux and macOS archives on arm64 and amd64. Each job unpacks its archive with a fresh home, checks Explorer and MCP, and queries an ingested OTLP span after restarting the server. The Linux jobs run the archive in a network namespace with loopback only. Download the checksum and archive for each platform from the rehearsal run. Pushing a version tag starts the release publication job after the platform checks pass. A tag such as `v0.1.0-rc.1` publishes an explicitly versioned GitHub prerelease for candidate verification.

## Design proposals

[Agent storage in Blackbox](docs/agent-storage.md) describes how agents could resume conversations, recall preferences and trace them to OpenTelemetry evidence. The proposal uses published ontologies, SHACL validation and independently versioned memory algorithms.
