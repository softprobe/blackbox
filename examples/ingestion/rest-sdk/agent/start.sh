#!/usr/bin/env bash
set -euo pipefail

: "${TRAVEL_OTA_BASE_URL:?Set the URL of the selected demo-ota REST container}"
mkdir -p /etc/nginx/demo-ota.d /etc/nginx/demo-ota-web.d /etc/nginx/demo-ota-chat.d /run
export BLACKBOX_JAVA_CAPTURE=none
source /etc/demo-ota/init.d/10-blackbox.sh
sed 's/${LISTEN_PORT}/8080/g' /etc/nginx/nginx.conf.template >/etc/nginx/nginx.conf

(
  cd "$AGENT_WORKDIR"
  exec bash -lc "$AGENT_CMD"
) &
agent_pid=$!
nginx -g 'daemon off;' &
proxy_pid=$!
trap 'kill "$agent_pid" "$proxy_pid" 2>/dev/null || true' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
wait -n "$agent_pid" "$proxy_pid"
