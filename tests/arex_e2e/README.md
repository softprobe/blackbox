# Arex end-to-end tests

The Arex PR job runs 39 tests against the Blackbox binary built in the same
job. A Java agent records the unmodified Travel OTA demo. The tests use
Blackbox HTTP endpoints to replay the recorded calls and check stored cases,
mock decisions, comparisons, reports and logs.

Run from the Blackbox checkout after building the binary and its matching
DuckLake extension. The test host needs Docker Compose, uv and network
access to the published artifacts and demo airline service.

```sh
export BLACKBOX="$PWD/target/debug/blackbox"
export DUCKLAKE_EXTENSION_PATH="$PWD/dist/image/lib/ducklake.duckdb_extension"
export LD_LIBRARY_PATH="$PWD/dist/image/lib"
bash scripts/test-arex-e2e.sh
```

The script starts PostgreSQL 17, Blackbox and the stock
`docker.io/softprobe/demo-ota:v1.3.1` image with temporary credentials and
ephemeral ports. The runner checks the public Java agent `v4.3.64` against
SHA-256 `680a44012694c4652fa15589b1d6cf7f1b510d0018a0d0484133fb83b16dc78a`.
For local testing only, set `SP_AGENT_JAR` to an absolute path to a different
build. Linux uses Docker host networking for the isolated CI runner. Docker
Desktop on macOS uses its host gateway and forwards only the demo HTTP port.

## What the tests require

- Record a search, booking and payment with real HTTP dependencies, then
  read the stored cases and check the incoming W3C trace ID.
- Replay with recorded mocks, check the dependency tree for hits and
  compare all endpoints. Force real calls and verify that the original
  trace survives unchanged.
- Exercise recording deduplication, HTTP failures, a missing mock,
  an invalid replay destination and repeated OTLP uploads.
- Check policy selection, pinned cases, report filters, log correlation,
  privacy, access control, retention and diagnostics.

The source suite is `products/arex/e2e` from workspace revision
`f68ef8174cd99cc47b417d2f950a43534988166e`, with the recording endpoint
fixture from `c30ec839`. The public runner sends API requests directly so
forks need no private repositories or CI secrets. CLI command contracts,
test-probe unit tests, the workspace history audit, Azure readiness and
Go/OBI tests stay in the workspace. The Playwright injection suite is a
separate check.
