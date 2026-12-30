#!/usr/bin/env bash
# Check the shipped Node runtime, dashboard and private data API without issuing
# external requests or allocating a cloud workspace.
set -euo pipefail
image=${1:?pass a Blackbox image}
docker run --rm -i --network none --read-only --cap-drop ALL \
  --tmpfs /private:rw,uid=1000,gid=1000,mode=0700 \
  --tmpfs /data:rw,uid=1000,gid=1000,mode=0700 \
  --tmpfs /tmp:rw,uid=1000,gid=1000,mode=0700 \
  "$image" sh -eu <<'SMOKE'
test "$(id -u)" = 1000
blackbox --version
umask 077
cat >/private/travel.json <<'JSON'
{"repository":"owner/example","revision":"head","roots":["app"],"source":["app/main.js"],
 "command":["node","/private/dispatch.mjs"],"guide":"Test a reviewed change."}
JSON
node --input-type=module <<'JS'
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const viewer = createHash('sha256').update('Basic ' + Buffer.from('user:test').toString('base64')).digest('hex');
writeFileSync('/private/server.json', JSON.stringify({
  data: '/data', profile: '/private/travel.json', credentials: '/private/app.json',
  origin: 'https://qa.example.org', dispatchRepository: 'owner/runner',
  viewerHashes: [viewer], operatorHashes: [viewer], goal: 'Check service startup.',
  cursorApiKey: randomBytes(32).toString('hex'), webhookSecret: randomBytes(32).toString('hex')
}));
JS
node /app/twright/dist/qa-server.js --config /private/server.json &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
url=http://127.0.0.1:8787
test "$(curl -fs --retry 12 --retry-delay 1 --retry-connrefused "$url/healthz")" = ok
curl -fsS "$url/" | grep -q 'Twright'
test "$(curl -sS -o /dev/null -w '%{http_code}' "$url/api/runs")" = 401
test "$(curl -sS -o /dev/null -w '%{http_code}' "$url/api/qa")" = 403
test "$(curl -fsS --user user:test "$url/api/runs")" = '[]'
test -s /data/qa.sqlite
kill "$server"
wait "$server"
trap - EXIT
echo 'Twright dashboard, access checks and database startup passed.'
SMOKE
