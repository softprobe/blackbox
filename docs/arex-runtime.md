# Arex on the Blackbox listener

The Blackbox binary supplies case storage, agent configuration, recording,
replay plans, mock lookup, tunnels, comparisons and reports. It uses the
same workspace identity and TheLake runtime as the trace APIs.

For local YAML replay use `blackbox up`. For a persistent deployment use
`blackbox serve` with `AREX_DATABASE_URL` set to a PostgreSQL connection
string. The server migrates its `arex` schema at startup. Set
`AREX_DATABASE_SCHEMA` to choose a separate schema for another deployment.
The query role serves the persisted Arex API on the primary listener only.
The standalone Explorer and TheLake listeners do not mount the PostgreSQL
control or case-management APIs. The ingest role indexes recorded entries.
Give the two roles the same database and schema.

Send authorized recording traffic to `POST /v1/traces/recording` with a
dedicated recording credential. The normal `/v1/traces` observation route
does not create replay cases. Use [live injection](injection.md) to run a
local test driver.

## Recording a Java service

For `sp-agent-java` with the existing endpoint override, configure a dedicated
`SOFTPROBE_RECORDING_INGEST_TOKEN` on Blackbox. Set
`SOFTPROBE_RECORDING_WORKSPACE_ID` for hosted token authentication. Local
authentication uses the local workspace by default. Provide the same token to
the service as `SP_INGESTION_KEY` through its secret manager. The agent sends
it as a bearer token. A JVM `-Dsp.ingestion.key` setting takes precedence.

Use the same origin for the agent API and the recording exporter. For example,
given a listener origin in `BLACKBOX_URL` and a configured Java service, add
these JVM options before its main class or `-jar` argument.

```sh
-javaagent:"$AGENT_JAR" \
-Dsp.api.url="$BLACKBOX_URL" \
-Dsp.otel.exporter.otlp.traces.endpoint="$BLACKBOX_URL/v1/traces/recording"
```

The agent defaults to `/v1/traces` without the override and withholds the
credential across origins. If query and ingest run separately, expose them
under the same origin. Only give the recording token to trusted agents.
An ordinary observation upload never authorizes a recording.

## Verification

Run `make test-arex` from the repository root with a Rust toolchain, Node
and Docker. The Arex CI workflow builds the PR source and runs the same
native suite. This includes ordinary Rust tests and all PostgreSQL cases
that plain `cargo test` leaves out. The script starts an isolated PostgreSQL
17 container on an available loopback port, checks readiness and removes
the container on exit.

The hosted injection test registers the same session in two workspaces.
It verifies that an agent cannot open a driver socket, that a second
driver cannot claim the same session in one workspace and that each
original driver still returns its own response.

If the bundle and Explorer are already built, run
`DUCKLAKE_EXTENSION_PATH="$PWD/dist/image/lib/ducklake.duckdb_extension" scripts/test-arex.sh`
with the corresponding DuckDB library on the loader path.
