#!/usr/bin/env bash
# For the disposable Apple silicon planner only. Never run this step with the API key.
set -euo pipefail
version=2026.12.23-045d656
sha256=9bc6d9a99fe771015175a198dc2fd727d5d782ebc12cb1b4642ad3a2ec74189a
work=$(mktemp -d "${RUNNER_TEMP:?}/cursor.XXXXXXXX")
cd "$work"
curl --fail --silent --show-error --location --retry 3 \
  "https://downloads.cursor.com/lab/$version/darwin/arm64/agent-cli-package.tar.gz" -o cli.tgz
echo "$sha256  cli.tgz" | shasum -a 256 -c -
tar -xzf cli.tgz
dist-package/cursor-agent --version
echo "$work/dist-package" >>"${GITHUB_PATH:?}"
