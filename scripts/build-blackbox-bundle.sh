#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
EXPLORER="${ROOT}/explorer"

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${ROOT}/target}"
CARGO_REGISTRY_HOME="${CARGO_HOME:-${HOME}/.cargo}"
export DUCKDB_DOWNLOAD_LIB="${DUCKDB_DOWNLOAD_LIB:-1}"

detect_host_target() {
  local os arch
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="amd64" ;;
    *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;;
  esac
  echo "${os}-${arch}"
}

rust_triple_for_target() {
  case "$1" in
    darwin-arm64) echo "aarch64-apple-darwin" ;;
    darwin-amd64) echo "x86_64-apple-darwin" ;;
    linux-arm64) echo "aarch64-unknown-linux-gnu" ;;
    linux-amd64) echo "x86_64-unknown-linux-gnu" ;;
    *) echo "unsupported bundle target: $1" >&2; exit 1 ;;
  esac
}

ducklake_platform_for_target() {
  case "$1" in
    darwin-arm64) echo "osx_arm64" ;;
    darwin-amd64) echo "osx_amd64" ;;
    linux-arm64) echo "linux_arm64" ;;
    linux-amd64) echo "linux_amd64" ;;
    *) echo "unsupported bundle target: $1" >&2; exit 1 ;;
  esac
}

sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

VERSION=""
TARGET="$(detect_host_target)"
PROFILE="release"
OUT_DIR="${ROOT}/dist/blackbox"
CARGO_TARGET=""
SKIP_BUILD="0"

usage() {
  cat <<'EOF'
Usage: scripts/build-blackbox-bundle.sh [options]

Options:
  --version vX.Y.Z       Version label for output archive (default: v0.1.0 / Cargo.toml)
  --target TARGET        darwin-arm64 | darwin-amd64 | linux-arm64 | linux-amd64 (default: host)
  --profile release|debug Cargo profile (default: release)
  --cargo-target TRIPLE  Explicit Rust target triple for cross compilation
  --out-dir DIR          Output directory (default: dist/blackbox)
  --skip-build           Reuse existing compiled binary instead of running cargo build
  -h, --help             Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --target) TARGET="$2"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --cargo-target) CARGO_TARGET="$2"; shift 2 ;;
    --cargo-target=*) CARGO_TARGET="${1#*=}"; shift ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --out-dir=*) OUT_DIR="${1#*=}"; shift ;;
    --skip-build) SKIP_BUILD="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$VERSION" ]; then
  crate_ver="$(awk -F'"' '/^version =/{print $2; exit}' "${ROOT}/Cargo.toml")"
  VERSION="v${crate_ver:-0.1.0}"
fi
[[ "$VERSION" == v* ]] || VERSION="v${VERSION}"

case "$PROFILE" in
  release|debug) ;;
  *) echo "invalid --profile: $PROFILE (expected release or debug)" >&2; exit 2 ;;
esac

HOST_TARGET="$(detect_host_target)"
RUST_TRIPLE="${CARGO_TARGET:-$(rust_triple_for_target "$TARGET")}"
EXT_PLATFORM="$(ducklake_platform_for_target "$TARGET")"
IS_CROSS="0"
if [ "$TARGET" != "$HOST_TARGET" ] || [ -n "$CARGO_TARGET" ]; then
  if [ "$TARGET" != "$HOST_TARGET" ]; then
    IS_CROSS="1"
  fi
fi

# 1. Ensure embedded web UI assets exist
if [ "$SKIP_BUILD" != "1" ]; then
  echo ">> [bundle] building Explorer UI"
  "${ROOT}/scripts/build-blackbox-ui.sh" "${EXPLORER}" "${ROOT}/blackbox-ui-dist"
fi

# 2. Ensure target DuckLake extension is available
EXT_TARGET_DIR="${OUT_DIR}/.cache/${EXT_PLATFORM}/ducklake-extension"
THELAKE="$(cargo metadata --locked --format-version 1 | python3 -c '
import json, sys
from pathlib import Path
packages = json.load(sys.stdin)["packages"]
print(Path(next(pkg["manifest_path"] for pkg in packages if pkg["name"] == "thelake")).parent)
')"
mkdir -p "$EXT_TARGET_DIR"
EXT_PATH=""
if [ "$TARGET" = "$HOST_TARGET" ]; then
  if [ -f "${THELAKE}/dist/ducklake.duckdb_extension" ]; then
    EXT_PATH="${THELAKE}/dist/ducklake.duckdb_extension"
  elif [ -f "${THELAKE}/target/ducklake-extension/ducklake.duckdb_extension" ]; then
    EXT_PATH="${THELAKE}/target/ducklake-extension/ducklake.duckdb_extension"
  fi
fi
if [ -z "$EXT_PATH" ]; then
  echo ">> [bundle] fetching pinned ducklake extension for ${EXT_PLATFORM}"
  DUCKLAKE_EXTENSION_PLATFORM="${EXT_PLATFORM}" \
  DUCKLAKE_EXTENSION_TARGET_DIR="${EXT_TARGET_DIR}" \
    bash "${THELAKE}/scripts/download-ducklake-extension.sh"
  EXT_PATH="${EXT_TARGET_DIR}/ducklake.duckdb_extension"
fi
test -f "$EXT_PATH" || { echo "missing ducklake extension at $EXT_PATH" >&2; exit 1; }

CORE_LOCK="${ROOT}/scripts/duckdb-core-extensions.lock"
CORE_DUCKDB_VERSION="$(awk '/^duckdb_version / { print $2; exit }' "$CORE_LOCK")"
PINNED_DUCKDB_VERSION="$(awk '/^duckdb_version / { print $2; exit }' "${THELAKE}/scripts/ducklake-extension.lock")"
if [[ -z "$CORE_DUCKDB_VERSION" || "$CORE_DUCKDB_VERSION" != "$PINNED_DUCKDB_VERSION" ]]; then
  echo "bundled DuckDB core extensions must match the DuckLake DuckDB version" >&2
  exit 1
fi

# 3. Compile blackbox binary
TARGET_OUTPUT_DIR="${CARGO_TARGET_DIR}/${PROFILE}"
if [ -n "$CARGO_TARGET" ]; then
  TARGET_OUTPUT_DIR="${CARGO_TARGET_DIR}/${CARGO_TARGET}/${PROFILE}"
fi
BIN_PATH="${TARGET_OUTPUT_DIR}/blackbox"

if [ "$SKIP_BUILD" != "1" ]; then
  cargo_args=(build --locked --bin blackbox)
  if [ "$PROFILE" = "release" ]; then
    cargo_args+=(--release)
  fi
  if [ -n "$CARGO_TARGET" ]; then
    cargo_args+=(--target "$CARGO_TARGET")
  fi
  echo ">> [bundle] compiling blackbox (${PROFILE}, target=${RUST_TRIPLE})"
  cargo "${cargo_args[@]}"
fi
test -x "$BIN_PATH" || { echo "missing compiled binary: $BIN_PATH" >&2; exit 1; }

# 4. Locate libduckdb.{so,dylib} for target architecture
LIB_EXT="so"
case "$TARGET" in
  darwin-*) LIB_EXT="dylib" ;;
esac

find_libduckdb() {
  local candidates=()
  local dl_dir="${CARGO_TARGET_DIR}/duckdb-download/${RUST_TRIPLE}"
  local pinned_duckdb_ver=""
  if [ -f "${THELAKE}/scripts/ducklake-extension.lock" ]; then
    pinned_duckdb_ver="$(awk '/^duckdb_version /{print $2; exit}' "${THELAKE}/scripts/ducklake-extension.lock")"
  fi
  if [ -n "$pinned_duckdb_ver" ] && [ -d "${dl_dir}/v${pinned_duckdb_ver}" ]; then
    while IFS= read -r line; do
      candidates+=("$line")
    done < <(find "${dl_dir}/v${pinned_duckdb_ver}" \( -type f -o -type l \) -name "libduckdb.${LIB_EXT}*" 2>/dev/null | sort -Vr)
  fi
  if [ -d "$dl_dir" ]; then
    while IFS= read -r line; do
      candidates+=("$line")
    done < <(find "$dl_dir" \( -type f -o -type l \) -name "libduckdb.${LIB_EXT}*" 2>/dev/null | sort -Vr)
  fi
  if [ "$TARGET" = "$HOST_TARGET" ]; then
    if [ -f "${THELAKE}/dist/libduckdb.${LIB_EXT}" ]; then
      candidates+=("${THELAKE}/dist/libduckdb.${LIB_EXT}")
    fi
    if [ -f "${ROOT}/dist/libduckdb.${LIB_EXT}" ]; then
      candidates+=("${ROOT}/dist/libduckdb.${LIB_EXT}")
    fi
  fi
  local deps_dir="${TARGET_OUTPUT_DIR}/deps"
  if [ -d "$deps_dir" ]; then
    while IFS= read -r line; do
      candidates+=("$line")
    done < <(find "$deps_dir" -maxdepth 1 \( -type f -o -type l \) -name "libduckdb.${LIB_EXT}" 2>/dev/null)
  fi
  for c in "${candidates[@]}"; do
    if [ -e "$c" ]; then
      readlink -f "$c" 2>/dev/null || echo "$c"
      return 0
    fi
  done
  return 1
}

LIB_PATH="$(find_libduckdb || true)"
test -n "$LIB_PATH" && test -f "$LIB_PATH" || {
  echo "missing libduckdb.${LIB_EXT} for ${RUST_TRIPLE} under ${CARGO_TARGET_DIR}" >&2
  exit 1
}

# 5. Assemble bundle tree (bin/blackbox, lib/libduckdb.{so,dylib}, lib/ducklake.duckdb_extension)
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT
BUNDLE_ROOT="${STAGE_DIR}/bundle"
mkdir -p "${BUNDLE_ROOT}/bin" "${BUNDLE_ROOT}/lib"

cp -L "$BIN_PATH" "${BUNDLE_ROOT}/bin/blackbox"
chmod 0755 "${BUNDLE_ROOT}/bin/blackbox"
cp -L "$LIB_PATH" "${BUNDLE_ROOT}/lib/libduckdb.${LIB_EXT}"
chmod 0755 "${BUNDLE_ROOT}/lib/libduckdb.${LIB_EXT}"
cp -L "$EXT_PATH" "${BUNDLE_ROOT}/lib/ducklake.duckdb_extension"
chmod 0644 "${BUNDLE_ROOT}/lib/ducklake.duckdb_extension"

mkdir -p "${BUNDLE_ROOT}/lib/duckdb-core"
for extension in httpfs sqlite_scanner; do
  digest="$(awk -v platform="$EXT_PLATFORM" -v extension="$extension" \
    '$1 == platform && $2 == extension { print $3; exit }' "$CORE_LOCK")"
  if [[ ! "$digest" =~ ^[0-9a-f]{64}$ ]]; then
    echo "missing checksum for DuckDB extension ${EXT_PLATFORM}/${extension}" >&2
    exit 1
  fi
  compressed="${STAGE_DIR}/${extension}.duckdb_extension.gz"
  curl --fail --silent --show-error --location --retry 2 \
    "https://extensions.duckdb.org/v${CORE_DUCKDB_VERSION}/${EXT_PLATFORM}/${extension}.duckdb_extension.gz" \
    -o "$compressed"
  if [[ "$(sha256_hex "$compressed")" != "$digest" ]]; then
    echo "unexpected checksum for DuckDB extension ${EXT_PLATFORM}/${extension}" >&2
    exit 1
  fi
  gzip -dc "$compressed" > "${BUNDLE_ROOT}/lib/duckdb-core/${extension}.duckdb_extension"
done

# 6. Verify / normalize relative RPATH and run zero-env smoke check on host target
case "$TARGET" in
  linux-*)
    rpath_dump="$(readelf -d "${BUNDLE_ROOT}/bin/blackbox" 2>/dev/null | grep -E 'RPATH|RUNPATH' || true)"
    if [[ "$rpath_dump" != *'$ORIGIN/../lib'* ]]; then
      if command -v patchelf >/dev/null 2>&1; then
        patchelf --set-rpath '$ORIGIN/../lib:$ORIGIN' "${BUNDLE_ROOT}/bin/blackbox"
      else
        echo "error: ${BUNDLE_ROOT}/bin/blackbox lacks \$ORIGIN/../lib RUNPATH and patchelf is unavailable" >&2
        exit 1
      fi
    fi
    if [ "$IS_CROSS" = "0" ]; then
      resolved_ldd="$(env -u LD_LIBRARY_PATH ldd "${BUNDLE_ROOT}/bin/blackbox" 2>&1)"
      resolved_duckdb="$(echo "$resolved_ldd" | awk '/libduckdb\.so =>/{print $3; exit}')"
      expected_duckdb="$(readlink -f "${BUNDLE_ROOT}/lib/libduckdb.so")"
      actual_duckdb="$(readlink -f "$resolved_duckdb" 2>/dev/null || true)"
      if [ -z "$actual_duckdb" ] || [ "$actual_duckdb" != "$expected_duckdb" ]; then
        echo "error: staged binary did not resolve staged libduckdb.so via RPATH:" >&2
        echo "$resolved_ldd" >&2
        exit 1
      fi
      env -u LD_LIBRARY_PATH -u DUCKLAKE_EXTENSION_PATH "${BUNDLE_ROOT}/bin/blackbox" --version >/dev/null
    fi
    ;;
  darwin-*)
    install_name_tool -id "@rpath/libduckdb.dylib" "${BUNDLE_ROOT}/lib/libduckdb.dylib"
    cur_dep="$(otool -L "${BUNDLE_ROOT}/bin/blackbox" | awk '/libduckdb/{print $1; exit}')"
    if [ -n "$cur_dep" ] && [ "$cur_dep" != "@rpath/libduckdb.dylib" ]; then
      install_name_tool -change "$cur_dep" "@rpath/libduckdb.dylib" "${BUNDLE_ROOT}/bin/blackbox"
    fi
    if ! otool -l "${BUNDLE_ROOT}/bin/blackbox" | grep -Fq '@loader_path/../lib'; then
      install_name_tool -add_rpath "@loader_path/../lib" "${BUNDLE_ROOT}/bin/blackbox"
    fi
    if [ "$IS_CROSS" = "0" ]; then
      env -u DYLD_LIBRARY_PATH -u DYLD_FALLBACK_LIBRARY_PATH -u DUCKLAKE_EXTENSION_PATH \
        "${BUNDLE_ROOT}/bin/blackbox" --version >/dev/null
    fi
    ;;
esac

# 7. Package tarballs + sha256 checksums
mkdir -p "$OUT_DIR"
VERSIONED_TAR="${OUT_DIR}/blackbox-${VERSION}-${TARGET}.tar.gz"
CANONICAL_TAR="${OUT_DIR}/blackbox-${TARGET}.tar.gz"

cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$BUNDLE_ROOT/"
tar -C "$BUNDLE_ROOT" -czf "${VERSIONED_TAR}.tmp" bin lib LICENSE NOTICE
mv -f "${VERSIONED_TAR}.tmp" "${VERSIONED_TAR}"
cp -f "${VERSIONED_TAR}" "${CANONICAL_TAR}"

v_sha="$(sha256_hex "$VERSIONED_TAR")"
printf '%s  %s\n' "$v_sha" "$(basename "$VERSIONED_TAR")" > "${VERSIONED_TAR}.sha256"
printf '%s  %s\n' "$v_sha" "$(basename "$CANONICAL_TAR")" > "${CANONICAL_TAR}.sha256"

echo ">> [bundle] created ${VERSIONED_TAR} (sha256=${v_sha})"
echo ">> [bundle] created ${CANONICAL_TAR}"
