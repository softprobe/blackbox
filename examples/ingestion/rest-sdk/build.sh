#!/usr/bin/env bash
set -euo pipefail

flavor="${1:?Usage: build.sh cpp|go|rust IMAGE}"
image="${2:?Usage: build.sh cpp|go|rust IMAGE}"
case "$flavor" in
  cpp) telemetry_file=telemetry.h ;;
  go) telemetry_file=telemetry.go ;;
  rust) telemetry_file=telemetry.rs ;;
  *) printf 'Unsupported backend: %s\n' "$flavor" >&2; exit 2 ;;
esac
example_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source_dir="$(mktemp -d)"
trap 'rm -rf -- "$source_dir"' EXIT
revision=32e0ceafd412095b317390d6a566930ea1f269d3

git -C "$source_dir" init --quiet
git -C "$source_dir" fetch --quiet --depth=1 https://github.com/softprobe/demo-ota.git "$revision"
git -C "$source_dir" checkout --quiet --detach "$revision"
git -C "$source_dir" apply "$example_dir/$flavor/demo-ota.patch"
backend_dir="$source_dir/services/travel-ota-$flavor"
if [[ "$flavor" == rust ]]; then
  backend_dir="$backend_dir/src"
fi
cp -- "$example_dir/$flavor/$telemetry_file" "$backend_dir/$telemetry_file"

docker build --tag "$image" --label "org.opencontainers.image.revision=$revision" \
  --file "$source_dir/docker/Dockerfile.classic-$flavor" "$source_dir"
