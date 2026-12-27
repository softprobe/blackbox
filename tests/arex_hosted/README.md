# Verify direct Arex injection

The Arex workflow runs the [88 public Travel OTA Playwright tests](../arex_injection/README.md)
against the Blackbox binary built from the pull request. Each test registers
its own session using the published npm driver. The runner downloads the
unmodified classic image and mounts a checksum-pinned Java agent externally.

The driver connects to the Blackbox listener on loopback. The containerized
agent connects directly to the same port via Docker's host gateway. They use
distinct signed credentials for one disposable workspace. The provider fixture
only handles the three downstream services. The demo creates its tables
in a separate PostgreSQL database using its standard `SPRING_DATASOURCE_URL`
setting. Playwright reads that database directly. No TCP relay is involved.

## Run on a Docker host

Use an isolated test machine with Docker, uv, Node.js 24.15 or newer, npm and
curl. Use a local Docker daemon. The test API binds an ephemeral port on
all interfaces. Keep the port off public networks.

Build Blackbox and its matching DuckLake extension as in the
[Arex CI job](../../.github/workflows/arex-rust.yml), then run the test script.

```sh
export BLACKBOX="$PWD/target/debug/blackbox"
export DUCKLAKE_EXTENSION_PATH="$PWD/dist/image/lib/ducklake.duckdb_extension"
export LD_LIBRARY_PATH="$PWD/dist/image/lib"
bash scripts/test-arex-injection.sh
```

The runner performs a clean npm install and checks the test sources and
TypeScript types. The app can start before the Java agent registers its
clients. A separate readiness check registers all targets with the published
driver and closes that session without issuing any application calls.

The runner starts Chromium with one worker and zero retries. It fails if
a case is missing, duplicated, skipped or retried. The check
compares each delivered response digest to the selected response, validates
the expected operation and outcome, and verifies every case has a browser
journey and a database snapshot. Across 90 test sessions the runner checks
174 root traces and 268 receipts for 13 operations. The routing controls
require exactly three ordinary searches to reach the provider. X02 verifies
that session baggage alone leaves the first injection attempt available.

The report records the tested binary and agent hashes, installed npm
versions and integrity values, direct API addresses, test outcomes, and
redacted delivery receipts. The workflow uploads only that report.
