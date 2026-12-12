#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: $0 <demo-ota-source> <fixture-image>" >&2
  exit 2
fi

example_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT

cp "$example_dir/Package.swift" "$example_dir/Package.resolved" "$context/"
cp -R "$example_dir/Sources" "$context/"
cp "$1/apps/mobile/native-ios/Sources/"{TravelAPIClient,TravelModels}.swift "$context/Sources/TravelFixture/"
(cd "$context" && git apply "$example_dir/travel-client.patch")
docker build -f "$example_dir/Dockerfile" -t "$2" "$context"
