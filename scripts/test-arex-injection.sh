#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(dirname "$0")/.."
test -x "${BLACKBOX:?Set BLACKBOX to the PR binary}"
test -f "${DUCKLAKE_EXTENSION_PATH:?Set DUCKLAKE_EXTENSION_PATH to the matching extension}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
suite="$tmp/suite"
mkdir "$suite"
cp tests/arex_hosted/wait-agent.mjs "$suite/"
cp tests/arex_injection/{fetch-suite.mjs,suite.sha256,package.json,package-lock.json,verify-sdk.mjs} "$suite/"
(
  cd "$suite"
  node fetch-suite.mjs
  npm ci --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund
  npm run verify-sdk -- "$suite/installed.json"
  npm run typecheck
  node_modules/.bin/playwright install --with-deps chromium
)
export SP_AGENT_JAR="$tmp/sp-agent.jar"
bash tests/arex_hosted/download-agent.sh "$SP_AGENT_JAR"

uv run --no-project --python 3.12 --with requests==2.34.2 \
  python -B tests/arex_hosted/hosted.py "$suite" "${1:-$PWD/target/arex-injection.json}"
