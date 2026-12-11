# Blackbox

**Full-fidelity, end-to-end session tracing for AI agents, web apps, and backend services.**

When a user session goes wrong, start with what the user saw and follow it to the request that failed. In [Softprobe Explorer](https://explorer.softprobe.ai), replay the browser session, inspect model inputs and outputs, and follow tool calls into backend traces with full HTTP request and response bodies.

Send traces and logs from your existing OpenTelemetry-compatible instrumentation over OTLP, directly or through a Collector. Blackbox uses `session.id` to group a user journey and trace IDs to connect the calls across services in Session Graph.

The clue you need is often in a request body or a model response. Keeping that level of detail at scale can be expensive, so many tracing tools sample traces or drop payloads. Blackbox builds on [thelake](https://github.com/softprobe/thelake), an open-source real-time data lake that makes full-fidelity session storage practical with compressed Parquet.

The **Trajectory** shows what happened in order. The **Session Graph** connects browser actions, agent steps, and backend calls. Follow the evidence across every instrumented layer and open the exact response behind a failure, even when you revisit the session days later.

[Watch a flight search in Explorer](https://docs.softprobe.ai/en/blackbox/#watch-a-session-in-explorer) to see the browser replay, model and tool activity, and the airline's HTTP response in one session.

See the [Blackbox documentation](https://docs.softprobe.ai/en/blackbox/) for setup and investigation workflows. [Choose an instrumentation method](https://docs.softprobe.ai/en/blackbox/instrumentation/) for OpenTelemetry language SDKs, automatic instrumentation, OBI, browser capture, or AI frameworks.

## Use your existing tools

- **Keep your OpenTelemetry setup.** [Send OTLP directly](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-directly) · [Forward with a Collector](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-with-collector)
- **Keep using Grafana.** Explore Blackbox traces and logs with Grafana's Tempo and Loki data sources through the compatible query APIs. [Loki and Tempo compatibility](https://github.com/softprobe/thelake/tree/main/docs/compat)
- **Use your analytics stack.** With access to your DuckLake catalog, query session data in DuckDB. Export the results as Parquet for analysis in engines such as Apache Spark or Trino. [Query DuckLake with DuckDB](https://github.com/softprobe/thelake/blob/main/docs/how-to/adhoc-duckdb.md) · [Export to Parquet](https://duckdb.org/docs/stable/guides/file_formats/parquet_export)

## Run locally

Download the archive for your platform from [GitHub Releases](https://github.com/softprobe/blackbox/releases), or build it with `make bundle`. Unpack it and run `bin/blackbox up`. The local server uses a SQLite catalog and local Parquet files. Send OpenTelemetry to `http://127.0.0.1:4318` and open Explorer at `http://127.0.0.1:8090`.

The first start downloads DuckDB's HTTPFS and SQLite extensions over HTTPS. It needs a system CA certificate bundle and access to `extensions.duckdb.org`.

## Verification

`make test` runs the Rust suite. On Linux, `make e2e` builds the Blackbox image and runs the [capture suite](e2e/) against all three supported storage and workspace configurations. Use `make e2e STORAGE_MODE=postgres-shared` to run one mode or set `BLACKBOX_IMAGE` to test a specific image.

| Catalog | Workspace storage |
| --- | --- |
| SQLite | Isolated |
| PostgreSQL | Isolated |
| PostgreSQL | Shared |

## Download CI builds

Successful [Blackbox CI](https://github.com/softprobe/blackbox/actions/workflows/ci.yml) runs on `main` and manual runs publish two Linux amd64 artifacts with checksums. They expire after three days. The daily `main` run refreshes the artifacts for downstream CI.

- `blackbox-linux-amd64` contains the native archive.
- `blackbox-image-linux-amd64` contains a Docker archive. `docker load -i blackbox-image-linux-amd64.tar.gz` loads `softprobe/blackbox:sha-<commit>`.

Download either artifact from the workflow run, or use `gh run download <run-id> --repo softprobe/blackbox --name <artifact-name>`. Use a successful run for the exact commit. If it has expired, dispatch Blackbox CI on a branch or tag at that commit. Tagged releases keep versioned native archives and checksums on the release page.
