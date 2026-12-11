# Blackbox

Blackbox captures full application and AI agent sessions, exposes them through Explorer and MCP, and turns captured HTTP traces into portable replay cases. It embeds the Apache-2.0 [TheLake](https://github.com/softprobe/thelake) engine.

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
