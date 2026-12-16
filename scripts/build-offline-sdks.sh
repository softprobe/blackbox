#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 OUTPUT_DIRECTORY" >&2
  exit 2
fi

mkdir -p "$1"
DEST_DIR="$(cd "$1" && pwd)"
WORK_TMP="$(mktemp -d)"
trap 'rm -rf "${WORK_TMP}"' EXIT
OUT_DIR="${WORK_TMP}/offline"
NPM_BUILD_CACHE="${WORK_TMP}/npm-build-cache"
mkdir -p "${OUT_DIR}" "${NPM_BUILD_CACHE}"

retry() {
  local max_attempts="$1"
  shift
  local attempt=1
  local rc=0
  while true; do
    if "$@"; then
      return 0
    else
      rc=$?
    fi
    if [ "${attempt}" -ge "${max_attempts}" ]; then
      echo "[offline-assets] ERROR: command failed after ${max_attempts} attempts (exit ${rc}): $*" >&2
      return "${rc}"
    fi
    echo "[offline-assets] WARN: attempt ${attempt}/${max_attempts} failed (exit ${rc}); retrying in $((attempt * 3))s..." >&2
    sleep "$((attempt * 3))"
    attempt=$((attempt + 1))
  done
}

verify_sha256_entry() {
  local sums_file="$1"
  local expected_name="$2"
  local actual_file="$3"
  local expected_sha
  expected_sha="$(awk -v f="${expected_name}" 'NF == 2 && $2 == f { print $1; found++ } END { exit (found != 1) }' "${sums_file}")" || return 1
  [ -n "${expected_sha}" ] || return 1
  printf '%s  %s\n' "${expected_sha}" "$(basename -- "${actual_file}")" | (cd "$(dirname -- "${actual_file}")" && sha256sum --strict -c -)
}

download_verified_file() {
  local url="$1"
  local out_file="$2"
  local sums_file="$3"
  local expected_name="$4"
  local max_time="$5"
  local tmp_file
  tmp_file="$(mktemp "${WORK_TMP}/dl.XXXXXX")" || return 1
  local rc=0
  if curl -fsSL --connect-timeout 20 --speed-time 25 --speed-limit 10240 --max-time "${max_time}" "${url}" -o "${tmp_file}"; then
    :
  else
    rc=$?
    rm -f "${tmp_file}"
    return "${rc}"
  fi
  if [ -n "${sums_file}" ]; then
    if verify_sha256_entry "${sums_file}" "${expected_name}" "${tmp_file}"; then
      :
    else
      rc=$?
      rm -f "${tmp_file}"
      return "${rc}"
    fi
  fi
  if mv -f "${tmp_file}" "${out_file}"; then
    return 0
  else
    rc=$?
    rm -f "${tmp_file}"
    return "${rc}"
  fi
}

pack_npm_package() {
  local pkg="$1"
  local dest_dir="$2"
  local pkg_tmp
  pkg_tmp="$(mktemp -d "${WORK_TMP}/npm-pack.XXXXXX")" || return 1
  if ! (cd "${pkg_tmp}" && npm pack --loglevel=error --fetch-retries=2 --fetch-timeout=60000 --cache "${NPM_BUILD_CACHE}" "${pkg}@latest"); then
    rm -rf "${pkg_tmp}"
    return 1
  fi
  local packed_count=0
  local matched_tgz=""
  for tgz in "${pkg_tmp}"/*.tgz; do
    if [ -f "${tgz}" ]; then
      matched_tgz="${tgz}"
      packed_count=$((packed_count + 1))
    fi
  done
  if [ "${packed_count}" -ne 1 ]; then
    rm -rf "${pkg_tmp}"
    return 1
  fi

  local tgz_name
  tgz_name="$(basename -- "${matched_tgz}")"
  mkdir -p "${pkg_tmp}/extract" "${pkg_tmp}/bundled"
  if ! tar -xzf "${matched_tgz}" -C "${pkg_tmp}/extract"; then
    rm -rf "${pkg_tmp}"
    return 1
  fi

  local pkg_dir="${pkg_tmp}/extract/package"
  if [ ! -f "${pkg_dir}/package.json" ]; then
    echo "[offline-assets] ERROR: ${tgz_name} missing package/package.json" >&2
    rm -rf "${pkg_tmp}"
    return 1
  fi

  # Preserve packages that have neither runtime dependencies nor required peers.
  local dep_flags
  dep_flags="$(node -e '
    const fs = require("node:fs");
    const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const deps = Object.keys(meta.dependencies || {}).length;
    const optDeps = Object.keys(meta.optionalDependencies || {}).length;
    const peerMeta = meta.peerDependenciesMeta || {};
    const nonOptPeers = Object.keys(meta.peerDependencies || {}).filter((p) => !peerMeta[p]?.optional).length;
    process.stdout.write(`${deps + optDeps > 0 ? "1" : "0"}:${nonOptPeers > 0 ? "1" : "0"}`);
  ' "${pkg_dir}/package.json")" || {
    rm -rf "${pkg_tmp}"
    return 1
  }
  local has_deps="${dep_flags%%:*}"
  local has_peers="${dep_flags##*:}"

  if [ "${has_deps}" = "0" ] && [ "${has_peers}" = "0" ]; then
    if ! mv -f "${matched_tgz}" "${dest_dir}/${tgz_name}"; then
      rm -rf "${pkg_tmp}"
      return 1
    fi
    rm -rf "${pkg_tmp}"
    return 0
  fi

  if [ "${has_deps}" = "1" ]; then
    # Install runtime dependencies for Linux x64 (covers all pure-JS packages plus x64 native bindings).
    # Use --legacy-peer-deps (not --omit=peer) so npm 10 skips external peers (e.g. openai, pi-coding-agent)
    # while still hoisting transitive regular dependencies (e.g. @e2e-dev/core) cleanly to top-level node_modules.
    if ! (
      cd "${pkg_dir}" && npm install \
        --omit=dev \
        --legacy-peer-deps \
        --ignore-scripts \
        --no-audit \
        --no-fund \
        --fetch-retries=3 \
        --fetch-retry-mintimeout=5000 \
        --fetch-timeout=60000 \
        --os=linux \
        --cpu=x64 \
        --libc=glibc \
        --cache "${NPM_BUILD_CACHE}" \
        --loglevel=error
    ); then
      rm -rf "${pkg_tmp}"
      return 1
    fi

    # If this package pulls any native .node bindings or CPU-constrained packages (e.g. @softprobe/e2e,
    # esbuild, ripgrep), also bundle Linux arm64 bindings using the exact same lockfile so the single
    # offline tarball installs cleanly on both amd64 and arm64 Linux hosts.
    local needs_arm64
    needs_arm64="$(node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      function hasArchSpecific(dir) {
        if (!fs.existsSync(dir)) return false;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) {
            if (entry.name.endsWith(".node")) return true;
            continue;
          }
          if (entry.isFile()) {
            if (entry.name.endsWith(".node")) return true;
            if (entry.name === "package.json") {
              try {
                const m = JSON.parse(fs.readFileSync(full, "utf8"));
                if (Array.isArray(m.cpu) && m.cpu.length > 0) return true;
              } catch {}
            }
          } else if (entry.isDirectory()) {
            if (hasArchSpecific(full)) return true;
          }
        }
        return false;
      }
      process.stdout.write(hasArchSpecific(process.argv[1]) ? "1" : "0");
    ' "${pkg_dir}/node_modules")" || {
      rm -rf "${pkg_tmp}"
      return 1
    }

    if [ "${needs_arm64}" = "1" ]; then
      mkdir -p "${pkg_tmp}/arm64"
      if ! tar -xzf "${matched_tgz}" -C "${pkg_tmp}/arm64"; then
        rm -rf "${pkg_tmp}"
        return 1
      fi
      if [ -f "${pkg_dir}/package-lock.json" ]; then
        cp -f "${pkg_dir}/package-lock.json" "${pkg_tmp}/arm64/package/package-lock.json"
      fi
      if ! (
        cd "${pkg_tmp}/arm64/package" && npm install \
          --omit=dev \
          --legacy-peer-deps \
          --ignore-scripts \
          --no-audit \
          --no-fund \
          --prefer-offline \
          --fetch-retries=3 \
          --fetch-retry-mintimeout=5000 \
          --fetch-timeout=60000 \
          --os=linux \
          --cpu=arm64 \
          --libc=glibc \
          --cache "${NPM_BUILD_CACHE}" \
          --loglevel=error
      ); then
        rm -rf "${pkg_tmp}"
        return 1
      fi
      if ! node -e '
        const fs = require("node:fs");
        const path = require("node:path");
        function pathExists(p) {
          try {
            fs.lstatSync(p);
            return true;
          } catch {
            return false;
          }
        }
        function mergeMissing(srcDir, dstDir) {
          if (!fs.existsSync(srcDir)) return;
          fs.mkdirSync(dstDir, { recursive: true });
          for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
            if (entry.name === ".bin" || entry.name === ".package-lock.json") continue;
            const src = path.join(srcDir, entry.name);
            const dst = path.join(dstDir, entry.name);
            if (entry.name.startsWith("@") && entry.isDirectory()) {
              mergeMissing(src, dst);
            } else if (!pathExists(dst)) {
              fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
            } else if (entry.isDirectory() && fs.existsSync(path.join(src, "node_modules"))) {
              mergeMissing(path.join(src, "node_modules"), path.join(dst, "node_modules"));
            }
          }
        }
        mergeMissing(process.argv[1], process.argv[2]);
      ' "${pkg_tmp}/arm64/package/node_modules" "${pkg_dir}/node_modules"; then
        rm -rf "${pkg_tmp}"
        return 1
      fi
    fi

    rm -rf \
      "${pkg_dir}/package-lock.json" \
      "${pkg_dir}/node_modules/.package-lock.json" \
      "${pkg_dir}/node_modules/.bin"
  fi

  # Mark all runtime dependencies as bundleDependencies so `npm install --offline`
  # unpacks package/node_modules directly with zero registry access.
  local has_bundled
  has_bundled="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const pkgDir = process.argv[1];
    const pkgPath = path.join(pkgDir, "package.json");
    const nmDir = path.join(pkgDir, "node_modules");
    const meta = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(meta.dependencies || {});
    for (const dep of deps) {
      if (!fs.existsSync(path.join(nmDir, ...dep.split("/")))) {
        throw new Error(`Missing bundled dependency ${dep} in ${nmDir}`);
      }
    }
    const existing = Array.isArray(meta.bundleDependencies)
      ? meta.bundleDependencies
      : Array.isArray(meta.bundledDependencies)
        ? meta.bundledDependencies
        : [];
    const optInstalled = Object.keys(meta.optionalDependencies || {}).filter((dep) =>
      fs.existsSync(path.join(nmDir, ...dep.split("/")))
    );
    const bundled = Array.from(new Set([...existing, ...deps, ...optInstalled])).sort();
    delete meta.bundledDependencies;
    if (bundled.length > 0) {
      meta.bundleDependencies = bundled;
    }
    // Host applications supply peers. Avoid contacting the registry to install them.
    const peerKeys = Object.keys(meta.peerDependencies || {});
    if (peerKeys.length > 0) {
      meta.peerDependenciesMeta = { ...(meta.peerDependenciesMeta || {}) };
      for (const peer of peerKeys) {
        meta.peerDependenciesMeta[peer] = { ...(meta.peerDependenciesMeta[peer] || {}), optional: true };
      }
    }
    fs.writeFileSync(pkgPath, JSON.stringify(meta, null, 2) + "\n");
    process.stdout.write(bundled.length > 0 ? "1" : "0");
  ' "${pkg_dir}")" || {
    rm -rf "${pkg_tmp}"
    return 1
  }

  local repacked="${pkg_tmp}/bundled/${tgz_name}"
  if ! COPYFILE_DISABLE=1 tar -czf "${repacked}" -C "${pkg_tmp}/extract" package; then
    rm -rf "${pkg_tmp}"
    return 1
  fi
  local tar_list="${pkg_tmp}/tar-list.txt"
  if ! tar -tzf "${repacked}" > "${tar_list}" || \
     ! grep -qx 'package/package.json' "${tar_list}" || \
     { [ "${has_bundled}" = "1" ] && ! grep -q '^package/node_modules/' "${tar_list}"; }; then
    echo "[offline-assets] ERROR: Repacked ${tgz_name} failed integrity check" >&2
    rm -rf "${pkg_tmp}"
    return 1
  fi
  if ! mv -f "${repacked}" "${dest_dir}/${tgz_name}"; then
    rm -rf "${pkg_tmp}"
    return 1
  fi
  rm -rf "${pkg_tmp}"
}

echo "[offline-assets] 1/3 Downloading & verifying OpenTelemetry OBI v1.0.0 (linux/amd64 + linux/arm64)..."
OBI_VER="v1.0.0"
OBI_BASE="https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/releases/download/${OBI_VER}"
retry 4 download_verified_file "${OBI_BASE}/SHA256SUMS" "${OUT_DIR}/SHA256SUMS" "" "" 60
for obi_arch in amd64 arm64; do
  obi_file="obi-${OBI_VER}-linux-${obi_arch}.tar.gz"
  echo "[offline-assets]   downloading ${obi_file}..."
  retry 4 download_verified_file "${OBI_BASE}/${obi_file}" "${OUT_DIR}/${obi_file}" "${OUT_DIR}/SHA256SUMS" "${obi_file}" 600
done

echo "[offline-assets] 2/3 Downloading dual-arch offline Python wheelhouse (softprobe[langchain] + OTLP gRPC for py3.10-3.12 x86_64 + aarch64)..."
PY_STAGE="${WORK_TMP}/softprobe-py-stage"
mkdir -p "${PY_STAGE}/softprobe-py-wheels"
for py_arch in x86_64 aarch64; do
  for pyver in 310 311 312; do
    echo "[offline-assets]   downloading python wheels (${py_arch}, py${pyver})..."
    retry 4 python3 -m pip download --quiet \
      --retries 5 \
      --timeout 60 \
      --dest "${PY_STAGE}/softprobe-py-wheels" \
      --only-binary=:all: \
      --platform "manylinux2014_${py_arch}" \
      --platform "manylinux_2_17_${py_arch}" \
      --platform "manylinux_2_28_${py_arch}" \
      --python-version "${pyver}" \
      "softprobe[langchain]" \
      opentelemetry-exporter-otlp-proto-grpc
  done
done
tar -czf "${OUT_DIR}/softprobe-py-offline.tar.gz" -C "${PY_STAGE}" softprobe-py-wheels

echo "[offline-assets] 3/3 Packing self-contained offline @softprobe/* JS/TS SDK tarballs (with bundled dependencies)..."
JS_STAGE="${WORK_TMP}/softprobe-js-stage"
mkdir -p "${JS_STAGE}/softprobe-js-packages"
for pkg in \
  "@softprobe/tracing" \
  "@softprobe/langchain" \
  "@softprobe/vercel-ai-sdk" \
  "@softprobe/opencode-plugin" \
  "@softprobe/opencode-blackbox" \
  "@softprobe/pi" \
  "@softprobe/blackbox" \
  "@softprobe/react-native" \
  "@softprobe/web-record" \
  "@softprobe/e2e"; do
  echo "[offline-assets]   bundling ${pkg}..."
  retry 4 pack_npm_package "${pkg}" "${JS_STAGE}/softprobe-js-packages"
done
COPYFILE_DISABLE=1 tar -czf "${OUT_DIR}/softprobe-js-offline.tar.gz" -C "${JS_STAGE}" softprobe-js-packages

ARCHIVE="blackbox-offline-sdks-linux.tar.gz"
chmod 0644 "${OUT_DIR}"/*
tar -czf "${WORK_TMP}/${ARCHIVE}" -C "${WORK_TMP}" offline
(
  cd "${WORK_TMP}"
  sha256sum "${ARCHIVE}" > "${ARCHIVE}.sha256"
)
mv "${WORK_TMP}/${ARCHIVE}" "${WORK_TMP}/${ARCHIVE}.sha256" "${DEST_DIR}/"
