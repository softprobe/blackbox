#!/usr/bin/env bash
# Pin an injection-capable CI build until the next Java agent release.
set -euo pipefail

jar=${1:?Provide the destination path for sp-agent.jar}
build=32b481520c4867f19f75686248b24577e424b63f
sha256=ee1bcf808303aec99036fa85ce3994389e39644b2b54d9a0099c7d2a527f934d
curl -fsSL --retry 3 --max-time 240 \
  "https://storage.googleapis.com/softprobe-published-files/ci/artifacts/sp-agent-java/$build/sp-agent.jar" -o "$jar"
printf '%s  %s\n' "$sha256" "$jar" | shasum -a 256 -c -
chmod 644 "$jar"
