"""Disposable Blackbox stack for the public capture matrix."""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from runtime import record_startup_failure

E2E_DIR = Path(__file__).resolve().parent
REPO_ROOT = E2E_DIR.parent
DEFAULT_IMAGE = "softprobe/blackbox:local"
POSTGRES_IMAGE = "postgres:17"
EXPLORER_PORT = 8090
THELAKE_PORT = 8080
STORAGE_MODES = ("sqlite-isolated", "postgres-isolated", "postgres-shared")


def parse_storage_mode(storage_mode: str) -> tuple[str, str]:
    if storage_mode not in STORAGE_MODES:
        raise ValueError(f"Unsupported storage mode {storage_mode!r}; expected one of {STORAGE_MODES}")
    backend, _, scope = storage_mode.partition("-")
    return backend, scope


def _docker(
    *args: str,
    env: dict[str, str] | None = None,
    timeout: float = 60,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["docker", *args],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode != 0:
        details = (result.stderr or result.stdout).strip()
        raise RuntimeError(f"docker {' '.join(args[:2])} failed: {details}")
    return result


def ensure_blackbox_image() -> str:
    """Build the root Dockerfile or use the explicit image override."""
    override = os.environ.get("BLACKBOX_IMAGE", "").strip()
    if not override:
        for required in ("Cargo.toml", "Dockerfile", "Makefile"):
            if not (REPO_ROOT / required).is_file():
                raise RuntimeError(f"Blackbox image build requires {REPO_ROOT / required}. Set BLACKBOX_IMAGE to use a prebuilt image.")
    _docker("info", "--format", "{{.ServerVersion}}")
    if override:
        if _docker("image", "inspect", override, check=False).returncode != 0:
            _docker("pull", override, timeout=600)
        return override
    build = subprocess.run(
        ["make", "image", f"IMAGE={DEFAULT_IMAGE}"], cwd=REPO_ROOT,
        timeout=1800, check=False,
    )
    if build.returncode:
        raise RuntimeError(f"make image exited with status {build.returncode}")
    return DEFAULT_IMAGE


def write_blackbox_config(
    *,
    workdir: Path,
    storage_mode: str,
    postgres_dsn: str = "",
    sqlite_catalog_path: str = "/work/sqlite-db/catalog.sqlite",
    ducklake_data_path: str = "/work/ducklake-data/",
    query_cache_dir: str = "/work/ingest-cache",
    metadata_schema: str | None = None,
    reducer_interval_ms: int = 500,
) -> Path:
    """Write a Blackbox config using the selected DuckLake catalog and workspace mode."""
    backend, workspace_scope_mode = parse_storage_mode(storage_mode)
    if backend == "postgres" and not postgres_dsn:
        raise ValueError("A PostgreSQL DSN is required for Postgres storage modes")

    if backend == "sqlite":
        metadata_dsn = f"sqlite:{sqlite_catalog_path}"
        effective_schema = "main"
        writer_pool_size = 1
    else:
        metadata_dsn = postgres_dsn
        effective_schema = metadata_schema if metadata_schema is not None else (
            "telemetry" if workspace_scope_mode == "isolated" else "ducklake_softprobe_local"
        )
        writer_pool_size = 2

    lines = [
        "server:",
        "  port: 8090",
        '  host: "0.0.0.0"',
        "  max_body_size: 104857600",
        "",
        "object_store:",
        '  region: "us-east-1"',
        "",
        "query:",
        "  max_connections: 4",
        f"  cache_dir: {json.dumps(query_cache_dir)}",
        "",
        "maintenance:",
        "  enabled: true",
        "  interval_seconds: 60",
        "  metadata_enabled: true",
        "  reader_safety_grace_seconds: 300",
        "",
        "ducklake:",
        f"  metadata_path: {json.dumps(metadata_dsn)}",
        f"  data_path: {json.dumps(ducklake_data_path)}",
        '  catalog_alias: "softprobe"',
        f"  metadata_schema: {json.dumps(effective_schema)}",
        '  extension_path: "/app/dist/ducklake.duckdb_extension"',
        f"  workspace_scope_mode: {json.dumps(workspace_scope_mode)}",
        "  data_inlining_row_limit: 0",
        f"  writer_pool_size: {writer_pool_size}",
        "",
        "session_summary:",
        f"  reducer_interval_ms: {reducer_interval_ms}",
        "",
    ]
    config_path = workdir / "blackbox.yaml"
    fd = os.open(config_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as config:
        config.write("\n".join(lines))
    return config_path


def provision_workspace(*, explorer_url: str) -> tuple[str, str, str]:
    """Resolve the default local workspace and reveal its Default spk_ ingestion key in AUTH_MODE=local."""
    base = explorer_url.rstrip("/")
    with httpx.Client(timeout=20.0) as http:
        ws_res = http.get(f"{base}/api/workspaces", headers={"accept": "application/json"})
        ws_res.raise_for_status()
        workspaces = ws_res.json().get("workspaces") or []
        if not workspaces:
            raise RuntimeError("AUTH_MODE=local Explorer returned no workspaces")
        workspace_id = str(workspaces[0]["id"])
        ws_headers = {"accept": "application/json", "x-workspace-id": workspace_id}
        keys_res = http.get(
            f"{base}/api/workspaces/{workspace_id}/ingestion-keys",
            headers=ws_headers,
        )
        keys_res.raise_for_status()
        keys_payload = keys_res.json() or {}
        keys = keys_payload.get("keys") or []
        key_id = str(
            keys_payload.get("defaultKeyId")
            or next((k.get("keyId") for k in keys if k.get("isDefault")), None)
            or (keys[0].get("keyId") if keys else "")
            or ""
        )
        if not key_id:
            raise RuntimeError("AUTH_MODE=local Explorer returned no default ingestion key id")
        reveal_res = http.post(
            f"{base}/api/workspaces/{workspace_id}/ingestion-keys/{key_id}/reveal",
            headers=ws_headers,
            json={},
        )
        reveal_res.raise_for_status()
        reveal_payload = reveal_res.json() or {}
        agent_api_key = str(
            reveal_payload.get("ingestionKey")
            or reveal_payload.get("apiKey")
            or reveal_payload.get("api_key")
            or ""
        )
        if not agent_api_key:
            raise RuntimeError("Failed to reveal Default Workspace Ingestion Key in AUTH_MODE=local")
    return workspace_id, key_id, agent_api_key


def _container_state(container: str) -> str:
    result = _docker(
        "container", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", container,
        check=False, timeout=10,
    )
    return result.stdout.strip() if result.returncode == 0 else "missing"


def _require_running(container: str) -> None:
    state = _container_state(container)
    if state == "missing" or state.startswith(("exited", "dead")):
        raise RuntimeError(f"{container} stopped during startup (Docker state: {state})")


def _start_container(container: str, *args: str, env: dict[str, str], timeout: float) -> None:
    try:
        _docker("run", "-d", "--name", container, *args, env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        # Docker can start the named container before its client exits.
        if not _container_state(container).startswith("running "):
            raise


def _container_diagnostics(container: str) -> str:
    result = _docker("logs", "--tail", "60", container, check=False, timeout=10)
    logs = "\n".join(line for line in (result.stdout.strip(), result.stderr.strip()) if line)
    return f"{container} Docker state: {_container_state(container)}\n{logs}"


def _published_url(container: str, port: int) -> str:
    address = _docker("port", container, f"{port}/tcp").stdout.strip()
    if not address.startswith("127.0.0.1:"):
        raise RuntimeError(f"Expected a loopback mapping for {container}:{port}, got {address!r}")
    return f"http://{address}"


def _wait_for_postgres(container: str, *, timeout: float = 90) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = _docker(
            "exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres",
            check=False,
        )
        if result.returncode == 0:
            return
        _require_running(container)
        time.sleep(0.5)
    raise TimeoutError(f"{container} did not accept PostgreSQL connections")


def _wait_for_http(url: str, *, container: str, timeout: float) -> None:
    deadline = time.monotonic() + timeout
    last_error = "no response"
    with httpx.Client(timeout=3.0) as http:
        while time.monotonic() < deadline:
            try:
                response = http.get(url)
                if response.status_code == 200:
                    return
                last_error = f"HTTP {response.status_code}"
            except httpx.RequestError as exc:
                last_error = str(exc)
            _require_running(container)
            time.sleep(0.5)
    raise TimeoutError(f"Timed out waiting for {url} ({last_error})")


@dataclass
class LocalBlackboxStack:
    storage_mode: str
    workdir: Path
    network: str
    server_container: str
    postgres_container: str | None = None
    explorer_url: str = ""
    direct_thelake_url: str = ""
    workspace_id: str = ""
    agent_id: str = ""
    agent_api_key: str = field(default="", repr=False)
    admin_api_key: str = field(default="", repr=False)
    assertion_secret: str = field(default="", repr=False)

    @property
    def obi_traces_endpoint(self) -> str:
        return f"http://{self.server_container}:{THELAKE_PORT}/v1/traces"

    def wait_for_ready(self) -> None:
        self.explorer_url = _published_url(self.server_container, EXPLORER_PORT)
        self.direct_thelake_url = _published_url(self.server_container, THELAKE_PORT)
        _wait_for_http(f"{self.direct_thelake_url}/ready", container=self.server_container, timeout=90)
        _wait_for_http(f"{self.explorer_url}/ready", container=self.server_container, timeout=30)

    def restart(self) -> None:
        _docker("restart", self.server_container, timeout=90)
        self.wait_for_ready()

    def stop(self) -> None:
        failures = []
        for container in (self.server_container, self.postgres_container):
            if not container:
                continue
            try:
                result = _docker("rm", "-fv", container, check=False, timeout=30)
                if result.returncode != 0 and "No such container" not in result.stderr:
                    failures.append(f"could not remove {container}: {result.stderr.strip()}")
            except OSError as exc:
                failures.append(str(exc))
            except subprocess.TimeoutExpired:
                failures.append(f"timed out removing {container}")
        try:
            result = _docker("network", "rm", self.network, check=False, timeout=30)
            if result.returncode != 0 and "not found" not in result.stderr:
                failures.append(f"could not remove {self.network}: {result.stderr.strip()}")
        except OSError as exc:
            failures.append(str(exc))
        except subprocess.TimeoutExpired:
            failures.append(f"timed out removing {self.network}")
        finally:
            shutil.rmtree(self.workdir, ignore_errors=True)
        if failures:
            raise RuntimeError("\n".join(failures))


def start_local_blackbox_stack(
    *,
    storage_mode: str,
    image: str,
    extra_environment: dict[str, str] | None = None,
    explorer_port: int | None = None,
) -> LocalBlackboxStack:
    """Start a fresh SQLite or PostgreSQL Blackbox instance on a dedicated network."""
    backend, _ = parse_storage_mode(storage_mode)
    project = f"blackbox-e2e-{uuid.uuid4().hex[:12]}"
    runs_dir = E2E_DIR / ".cache" / "stacks"
    runs_dir.mkdir(parents=True, exist_ok=True)
    stack = LocalBlackboxStack(
        storage_mode=storage_mode,
        workdir=Path(tempfile.mkdtemp(prefix=f"{storage_mode}-", dir=runs_dir)),
        network=project,
        server_container=f"{project}-server",
        admin_api_key=secrets.token_hex(32),
        assertion_secret=secrets.token_hex(32),
    )
    password = ""
    container_env: dict[str, str] = {}
    try:
        _docker("network", "create", stack.network)
        postgres_url = ""
        postgres_dsn = ""
        if backend == "postgres":
            stack.postgres_container = f"{project}-postgres"
            password = secrets.token_hex(24)
            _start_container(
                stack.postgres_container, "--network", stack.network,
                "-e", "POSTGRES_PASSWORD", POSTGRES_IMAGE,
                env={**os.environ, "POSTGRES_PASSWORD": password},
                timeout=180,
            )
            _wait_for_postgres(stack.postgres_container)
            postgres_url = f"postgresql://postgres:{password}@{stack.postgres_container}:5432/postgres"
            postgres_dsn = f"host={stack.postgres_container} port=5432 dbname=postgres user=postgres password={password}"

        cfg_path = write_blackbox_config(
            workdir=stack.workdir, storage_mode=storage_mode, postgres_dsn=postgres_dsn,
        )
        container_env = {
            "HOME": "/tmp",
            "CONFIG_FILE": "/work/config.yaml",
            "AUTH_MODE": "local",
            "WORKSPACE_DB_SCHEMA": "blackbox_e2e",
            "SOFTPROBE_LISTEN_ADDR": "off",
            "SOFTPROBE_GRPC_DISABLE": "1",
            "SOFTPROBE_BLACKBOX_UI_LISTEN_ADDR": f"0.0.0.0:{EXPLORER_PORT}",
            "SOFTPROBE_THELAKE_LISTEN_ADDR": f"0.0.0.0:{THELAKE_PORT}",
            "SOFTPROBE_AUTH_URL": f"http://127.0.0.1:{EXPLORER_PORT}/api/internal/ingestion-key/resolve",
            "SOFTPROBE_ADMIN_API_KEY": stack.admin_api_key,
            "INGESTION_KEY_ENCRYPTION_KEY": secrets.token_hex(32),
            "ASSERTION_HMAC_SECRET": stack.assertion_secret,
        }
        if postgres_url:
            container_env["GATEWAY_DATABASE_URL"] = postgres_url
        container_env.update(extra_environment or {})

        mounts = []
        for name in ("ducklake-data", "ingest-cache", "sqlite-db") if backend == "sqlite" else ("ducklake-data", "ingest-cache"):
            path = stack.workdir / name
            path.mkdir()
            mounts.extend(["-v", f"{path}:/work/{name}"])
        env_args = [arg for key in container_env for arg in ("-e", key)]
        _start_container(
            stack.server_container, "--network", stack.network,
            "-p", f"127.0.0.1:{explorer_port or ''}:{EXPLORER_PORT}",
            "-p", f"127.0.0.1::{THELAKE_PORT}",
            "-u", f"{os.getuid()}:{os.getgid()}",
            "-v", f"{cfg_path}:/work/config.yaml:ro", *mounts, *env_args,
            "--entrypoint", "blackbox", image, "serve",
            env={**os.environ, **container_env}, timeout=90,
        )
        stack.wait_for_ready()
        _wait_for_http(stack.explorer_url, container=stack.server_container, timeout=30)
        if container_env["AUTH_MODE"] == "local":
            stack.workspace_id, stack.agent_id, stack.agent_api_key = provision_workspace(
                explorer_url=stack.explorer_url,
            )
        return stack
    except BaseException as exc:
        details = f"{storage_mode} startup failed: {exc}"
        for container in (stack.server_container, stack.postgres_container):
            if container:
                try:
                    details += f"\n{_container_diagnostics(container)}"
                except (OSError, subprocess.TimeoutExpired, RuntimeError) as diagnostic_error:
                    details += f"\nDiagnostics unavailable for {container}: {diagnostic_error}"
        try:
            stack.stop()
        except Exception as cleanup_error:
            details += f"\nCleanup failed: {cleanup_error}"
        if not isinstance(exc, Exception):
            raise
        raise RuntimeError(
            record_startup_failure(
                project, details, password, container_env.get("INGESTION_KEY_ENCRYPTION_KEY", ""),
                stack.assertion_secret, stack.admin_api_key,
            )
        ) from None
