#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
: "${DUCKLAKE_EXTENSION_PATH:?Set the DuckLake extension path or run make test-arex}"
test -f "$DUCKLAKE_EXTENSION_PATH" || { echo "Missing DuckLake extension" >&2; exit 1; }

password="$(openssl rand -hex 20)"
container="$(docker run --rm -d -p 127.0.0.1::5432 \
  -e POSTGRES_USER=arex -e POSTGRES_PASSWORD="$password" postgres:17)"
trap 'docker stop -t 2 "$container" >/dev/null' EXIT
port="$(docker port "$container" 5432/tcp)"
port="${port##*:}"
until docker exec "$container" pg_isready -q -h 127.0.0.1 -U arex; do
  if (( SECONDS > 90 )); then
    echo "PostgreSQL did not become ready" >&2
    exit 1
  fi
  sleep 0.2
done
export AREX_TEST_DATABASE_URL="host=127.0.0.1 port=$port user=arex password=$password dbname=arex sslmode=disable"
cargo test --locked --no-fail-fast \
  --test agent_and_storage_parity --test compare_and_policy_parity \
  --test control_and_storage_ext_parity --test live_otlp_rolling_and_rbac \
  --test otlp_ingest_and_async_replay_isolation --test report_and_triage_parity \
  --test schedule_and_tunnel_parity --test schema_isolation \
  --test testcase_v1_parity --test unified_engine_e2e \
  -- --include-ignored --test-threads=1
