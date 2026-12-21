#!/usr/bin/env bash
set -euo pipefail

archive="$(realpath "${1:?Path to the offline SDK archive is required}")"
(
  cd "$(dirname "$archive")"
  sha256sum --check "$(basename "$archive").sha256"
)

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
tar -xzf "$archive" -C "$scratch"
cd "$scratch/offline"
for arch in amd64 arm64; do
  test -s "obi-v1.0.0-linux-${arch}.tar.gz"
done
sha256sum --check --ignore-missing SHA256SUMS

tar -xzf softprobe-py-offline.tar.gz
python3 -m venv "$scratch/python"
"$scratch/python/bin/python" -m pip install --isolated --no-index --no-cache-dir \
  --find-links "$PWD/softprobe-py-wheels" 'softprobe[langchain]' opentelemetry-exporter-otlp-proto-grpc
"$scratch/python/bin/python" -c 'from softprobe import SoftprobeClient; from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter'

tar -xzf softprobe-js-offline.tar.gz
for package in tracing langchain vercel-ai-sdk opencode-plugin opencode-blackbox pi blackbox react-native web-record e2e; do
  tarballs=("$PWD/softprobe-js-packages/softprobe-${package}-"[0-9]*.tgz)
  test "${#tarballs[@]}" -eq 1 && test -f "${tarballs[0]}"
  project="$scratch/npm/$package"
  mkdir -p "$project"
  npm install --offline --no-audit --no-fund --no-package-lock --cache "$scratch/cache" \
    --prefix "$project" "${tarballs[0]}"
  test -f "$project/node_modules/@softprobe/$package/package.json"
done

echo "Installed all SDKs without a registry on $(uname -m)"
