#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

commit=$(python3 - <<'PY'
import re
import tomllib
from pathlib import Path

repository = "https://github.com/softprobe/thelake.git"
manifest = tomllib.loads(Path("Cargo.toml").read_text())
dependency = manifest["dependencies"]["softprobe_runtime"]
expected = {"package": "thelake", "git": repository, "branch": "main"}
if dependency != expected:
    raise SystemExit("Declare TheLake main in Cargo.toml and lock the commit in Cargo.lock.")

lock = tomllib.loads(Path("Cargo.lock").read_text())
packages = [package for package in lock["package"] if package["name"] == "thelake"]
source = packages[0].get("source", "") if len(packages) == 1 else ""
match = re.fullmatch(rf"git\+{re.escape(repository)}\?branch=main#([0-9a-f]{{40}})", source)
if not match:
    raise SystemExit("Cargo.lock must resolve a single commit from TheLake main.")
print(match[1])
PY
)

repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
git -C "$repo" init --quiet
git -C "$repo" fetch --quiet --no-tags --filter=tree:0 \
  https://github.com/softprobe/thelake.git refs/heads/main
if ! git -C "$repo" merge-base --is-ancestor "$commit" FETCH_HEAD; then
  echo "TheLake commit $commit is missing from main. Merge the upstream change first." >&2
  exit 1
fi
