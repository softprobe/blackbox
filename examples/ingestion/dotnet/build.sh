#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 ]]; then
  echo "Usage: $0 <demo-ota-source> <plain-demo-image> <capture-image>" >&2
  exit 2
fi

example_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source_dir="$1/services/travel-ota-dotnet"
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT

cp "$source_dir/"*.cs "$source_dir/TravelOta.csproj" "$example_dir/Capture.cs" "$context/"
(cd "$context" && git apply "$example_dir/demo-ota.patch")
docker build --build-arg "DEMO_IMAGE=$2" -f "$example_dir/Dockerfile" -t "$3" "$context"
