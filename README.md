# Blackbox

Blackbox captures full application and AI agent sessions, exposes them through Explorer and MCP, and turns captured HTTP traces into portable replay cases. It embeds the Apache-2.0 [TheLake](https://github.com/softprobe/thelake) engine.

## Run locally

Build the native bundle with `make bundle`, unpack it, and run `bin/blackbox up`. The local server uses a SQLite catalog and local Parquet files. Send OpenTelemetry to `http://127.0.0.1:4318` and open Explorer at `http://127.0.0.1:8090`.

The first start downloads DuckDB's HTTPFS and SQLite extensions over HTTPS. It needs a system CA certificate bundle and access to `extensions.duckdb.org`.

## Verification

`make test` runs the Rust suite. On Linux, `make e2e` builds the Blackbox image and runs the [capture suite](e2e/) against all three supported storage and workspace configurations. Use `make e2e STORAGE_MODE=postgres-shared` to run one mode or set `BLACKBOX_IMAGE` to test a specific image.

| Catalog | Workspace storage |
| --- | --- |
| SQLite | Isolated |
| PostgreSQL | Isolated |
| PostgreSQL | Shared |
