#!/usr/bin/env bash
set -euo pipefail

explorer="${1:?Explorer checkout required}"
output="${2:?output directory required}"
test -f "$explorer/package.json" || { echo "missing Explorer checkout: $explorer (run make setup)" >&2; exit 1; }
(
  cd "$explorer"
  npx --yes pnpm@9.15.9 install --frozen-lockfile
  VITE_SUPABASE_URL=https://blackbox-supabase.invalid \
    VITE_SUPABASE_ANON_KEY=blackbox-supabase-anon-key-placeholder \
    npx --yes pnpm@9.15.9 run build
)
test -f "$explorer/dist/client/index.html"
rm -rf "$output"
mkdir -p "$output"
cp -R "$explorer/dist/client/." "$output/"
