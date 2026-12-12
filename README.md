# Blackbox

**Full-fidelity, end-to-end session tracing for AI agents, web apps, and backend services.**

When a session goes wrong, start with what the user saw and follow the evidence to the exact call behind the problem.

- **Inspect the full session in [Softprobe Explorer](https://explorer.softprobe.ai).** Replay the browser session, read model inputs and outputs, and trace tool calls into backend traces with full HTTP request and response bodies. Trajectory shows what happened in order. Session Graph shows how the calls connect.
- **Work with your existing tools.** Send OpenTelemetry traces and logs over OTLP, directly or through a Collector. Analyze data in open Parquet with DuckDB, Spark, Trino, ClickHouse, Databricks, Athena, BigQuery, and Snowflake.
- **Keep the evidence that used to cost too much to store.** Teams sample traces and drop payloads to control storage costs, sometimes losing the exact details they need to debug. Blackbox uses [thelake](https://github.com/softprobe/thelake)’s compressed Parquet storage to make it affordable to retain full HTTP bodies, model messages, and tool results at scale.

[Watch a flight search in Explorer](https://docs.softprobe.ai/en/blackbox/#watch-a-session-in-explorer) to see the browser replay, model and tool activity, and the airline's HTTP response in one session.

See the [Blackbox documentation](https://docs.softprobe.ai/en/blackbox/) for setup and investigation workflows. [Choose an instrumentation method](https://docs.softprobe.ai/en/blackbox/instrumentation/) for OpenTelemetry language SDKs, automatic instrumentation, OBI, browser capture, or AI frameworks.

## Use your existing tools

- **Keep your OpenTelemetry setup.** [Send OTLP directly](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-directly) · [Forward with a Collector](https://docs.softprobe.ai/en/blackbox/how-to/send-otlp-with-collector)
- **Keep using Grafana.** Explore Blackbox traces and logs with Grafana's Tempo and Loki data sources through the compatible query APIs. [Loki and Tempo compatibility](https://github.com/softprobe/thelake/tree/main/docs/compat)
- **Analyze open Parquet.** Popular Parquet readers include Spark, Trino, Presto, Flink, Hive, Impala, ClickHouse, StarRocks, Dremio, Databricks, Amazon Athena, BigQuery, Snowflake, DataFusion, and Polars.
- **Connect to table snapshots.** Query snapshots directly in DuckDB through the DuckLake catalog. We can help connect your preferred engine to the catalog or publish hourly or nightly table snapshots to an Apache Iceberg catalog. [Query DuckLake with DuckDB](https://github.com/softprobe/thelake/blob/main/docs/how-to/adhoc-duckdb.md) · [Apache Iceberg engines](https://iceberg.apache.org/docs/latest/)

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
