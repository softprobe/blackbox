#!/usr/bin/env bash
# Test the caller's Blackbox binary with an independent Java agent.
set -euo pipefail
umask 077

cd "$(dirname "$0")/../tests/arex_e2e"
: "${BLACKBOX:?Set BLACKBOX to an absolute path to the PR binary}"
: "${DUCKLAKE_EXTENSION_PATH:?Set DUCKLAKE_EXTENSION_PATH to the matching extension}"
test -x "$BLACKBOX"
test -f "$DUCKLAKE_EXTENSION_PATH"
tmp=$(mktemp -d)
export COMPOSE_PROJECT_NAME="arex-$(openssl rand -hex 8)"
export COMPOSE_FILE="$PWD/compose.yaml"
export SP_E2E_OTA_CONTAINER="$COMPOSE_PROJECT_NAME-ota"

cleanup() {
  if [[ -n ${server:-} ]]; then
    docker compose down --volumes >/dev/null || true
    kill -TERM "$server" 2>/dev/null || true
    wait "$server" || true
  fi
  if [[ -n ${pg:-} ]]; then docker stop -t 2 "$pg" >/dev/null; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

fetch() {
  curl -fsSL --retry 3 --max-time 240 \
    "https://storage.googleapis.com/softprobe-published-files/$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | shasum -a 256 -c -
}
if [[ -z ${SP_AGENT_JAR:-} ]]; then
  export SP_AGENT_JAR="$tmp/sp-agent.jar"
  fetch artifacts/agent/v4.3.64/sp-agent.jar "$SP_AGENT_JAR" \
    680a44012694c4652fa15589b1d6cf7f1b510d0018a0d0484133fb83b16dc78a
  chmod 644 "$SP_AGENT_JAR"
fi
test -f "$SP_AGENT_JAR"
shasum -a 256 "$BLACKBOX" "$SP_AGENT_JAR"

password=$(openssl rand -hex 20)
pg=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_USER=arex \
  -e POSTGRES_PASSWORD="$password" postgres:17)
port=$(docker port "$pg" 5432/tcp)
deadline=$((SECONDS + 90))
until docker exec "$pg" pg_isready -q -h 127.0.0.1 -U arex; do
  ((SECONDS < deadline)) || { echo "PostgreSQL did not become ready" >&2; exit 1; }
  sleep 0.25
done
export AREX_DATABASE_URL="host=127.0.0.1 port=${port##*:} user=arex password=$password dbname=arex sslmode=disable"
read -r api lake ui ota < <(python3 - <<'PY'
import socket
ports = [socket.socket() for _ in range(4)]
for port in ports:
    port.bind(("127.0.0.1", 0))
print(*(port.getsockname()[1] for port in ports))
PY
)
export SOFTPROBE_LISTEN_ADDR="127.0.0.1:$api"
export SOFTPROBE_THELAKE_LISTEN_ADDR="127.0.0.1:$lake"
export SOFTPROBE_BLACKBOX_UI_LISTEN_ADDR="127.0.0.1:$ui"
export SP_API_URL="http://$SOFTPROBE_LISTEN_ADDR"
export SP_OTA_PORT="$ota"
export OTA_BASE_URL="http://127.0.0.1:$ota"
export SP_E2E_REPLAY_ENV="$OTA_BASE_URL"
export AGENT_API="$SP_API_URL"
if [[ "$(uname -s)" == Darwin ]]; then
  export COMPOSE_FILE="$COMPOSE_FILE:$PWD/compose.desktop.yaml"
  export AGENT_API="http://host.docker.internal:$api"
fi

export AUTH_MODE=local SOFTPROBE_GRPC_DISABLE=1
export SP_INGESTION_KEY="$(openssl rand -hex 32)"
export SOFTPROBE_RECORDING_INGEST_TOKEN="$SP_INGESTION_KEY"
export SOFTPROBE_ADMIN_API_KEY="$(openssl rand -hex 24)"
export ASSERTION_HMAC_SECRET="$(openssl rand -hex 32)"
export INGESTION_KEY_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export CONFIG_FILE="$tmp/blackbox.yaml"
mkdir "$tmp/data" "$tmp/cache"
cat > "$CONFIG_FILE" <<YAML
server:
  host: "127.0.0.1"
  port: $api
query:
  max_connections: 4
  cache_dir: "$tmp/cache"
maintenance:
  enabled: false
  metadata_enabled: false
ingest:
  flush_interval_seconds: 0
ducklake:
  metadata_path: "$AREX_DATABASE_URL"
  data_path: "$tmp/data/"
  extension_path: "$DUCKLAKE_EXTENSION_PATH"
  workspace_scope_mode: isolated
  data_inlining_row_limit: 0
  writer_pool_size: 1
YAML
"$BLACKBOX" serve --roles api >"$tmp/server.log" 2>&1 &
server=$!
deadline=$((SECONDS + 90))
until curl -fs --max-time 2 "$SP_API_URL/vi/health" >/dev/null; do
  kill -0 "$server" && ((SECONDS < deadline)) || { echo "Blackbox did not become ready" >&2; exit 1; }
  sleep 0.25
done
# Avoid dropping recordings during CPU-intensive JVM initialization.
curl -fsS -H 'content-type: application/json' \
  -d '{"systemConfig":{"key":"cpu_memory_threshold","cpuThreshold":"1.0","memoryThreshold":"1.0"}}' \
  "$SP_API_URL/api/system/config/save" |
  python3 -c 'import json,sys; assert json.load(sys.stdin)["responseStatusType"]["responseCode"] == 0'
docker compose up -d travel-ota
deadline=$((SECONDS + 120))
until curl -fs --max-time 2 "$OTA_BASE_URL/agent/api/status" | grep -Eq '"travel"[[:space:]]*:[[:space:]]*true'; do
  ((SECONDS < deadline)) || { echo "Travel OTA did not become ready" >&2; exit 1; }
  sleep 0.5
done
export PYTHONDONTWRITEBYTECODE=1
uv run --no-project --python 3.12 --with-requirements requirements.txt \
  python -m pytest -o cache_dir="$tmp/cache/pytest" --tb=short -v --strict-markers
