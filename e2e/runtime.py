"""Docker + OBI capture runtime lifecycle for live Blackbox E2E tests."""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from datetime import date, timedelta
from functools import cache
from typing import Mapping

import httpx

E2E_DIR = Path(__file__).resolve().parent
COMPOSE_FILE = E2E_DIR / "capture-compose.yml"
CACHE_DIR = E2E_DIR / ".cache"
CAPTURE_ENVIRONMENT = "local"


@dataclass(frozen=True)
class BrowserJourneyResult:
    """Result of executing the Travel OTA browser journey with @softprobe/web-record."""

    session_id: str
    trace_id: str | None


@dataclass
class LiveCaptureHandle:
    """Running Travel OTA and OBI capture containers."""

    compose_project: str
    compose_env: Mapping[str, str] = field(repr=False)
    temp_dir: Path
    web_record_bundle: Path
    agent_api_key: str = field(repr=False)
    demo_url: str = ""

    def stop(self) -> None:
        try:
            _compose(
                self.compose_project, "down", "-v", "--remove-orphans", "-t", "3",
                env=self.compose_env, timeout=45,
            )
        finally:
            shutil.rmtree(self.temp_dir)


def _compose(
    project: str,
    *args: str,
    env: Mapping[str, str],
    timeout: float = 30,
    check: bool = True,
) -> str:
    result = subprocess.run(
        ["docker", "compose", "-p", project, "-f", str(COMPOSE_FILE), *args],
        cwd=E2E_DIR,
        env=dict(env),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode != 0:
        raise RuntimeError(f"docker compose {args[0]} failed: {(result.stderr or result.stdout).strip()}")
    return result.stdout


def record_startup_failure(label: str, details: str, *sensitive_values: str) -> str:
    """Save startup diagnostics after redacting credentials from application and Docker logs."""
    for value in sensitive_values:
        if value:
            details = details.replace(value, "[redacted]")
    details = re.sub(r"(?i)(postgres(?:ql)?://)[^/\s@]+@", r"\1[redacted]@", details)
    details = re.sub(r"\bspk_[A-Za-z0-9_-]+", "[redacted]", details)
    details = re.sub(
        r"""(?i)(["']?(?:authorization|password|ingestionkey|access_token|api_key|secret)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s,;"']+""",
        r"\1[redacted]",
        details,
    )
    diagnostics_dir = E2E_DIR / ".cache" / "diagnostics"
    diagnostics_dir.mkdir(parents=True, exist_ok=True)
    path = diagnostics_dir / f"{label}.log"
    path.touch(mode=0o600)
    path.write_text(details + "\n", encoding="utf-8")
    return f"{details}\nDiagnostics saved to {path}"


def find_free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def detect_obi_arch() -> str:
    """Map the Linux Docker host architecture to an OBI release artifact."""
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        return "amd64"
    if machine in ("aarch64", "arm64"):
        return "arm64"
    raise RuntimeError(f"No official OBI artifact for architecture {machine!r}")


def render_obi_yaml(*, traces_endpoint: str, agent_api_key: str) -> str:
    """Render minimal OBI v2 configuration streaming OTLP traces to TheLake."""
    headers_block = (
        [
            "            headers:",
            "              - name: Authorization",
            f"                value: {json.dumps(f'Bearer {agent_api_key}')}",
        ]
        if agent_api_key
        else []
    )
    lines = [
        'file_format: "1.0"',
        "",
        "tracer_provider:",
        "  processors:",
        "    - batch:",
        "        exporter:",
        "          otlp_http:",
        f"            endpoint: {json.dumps(traces_endpoint)}",
        "            encoding: protobuf",
        *headers_block,
        "        schedule_delay: 2000",
        "",
        "extensions:",
        "  obi:",
        '    version: "2.0"',
        "    capture:",
        "      policy:",
        "        default_action: exclude",
        "      rules:",
        "        - action: include",
        "          match:",
        "            process:",
        '              language_glob: ["java"]',
        '              cmd_args_glob: ["*app.jar*"]',
        "      instrumentation:",
        "        http:",
        "          enabled:",
        "            traces: true",
        "            metrics: false",
        "          buffer_size: 65536",
        "        sql:",
        "          postgres:",
        "            buffer_size: 0",
        "          mysql:",
        "            buffer_size: 0",
        "      runtimes:",
        "        java:",
        "          enabled: true",
        "      engine:",
        "        propagation:",
        "          context_propagation: headers",
        "",
    ]
    return "\n".join(lines)


@cache
def prepare_obi_binary(cache_dir: Path) -> Path:
    """Download the official OBI Linux binary via obi-release.mjs."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    arch = detect_obi_arch()
    script = (
        "import { prepareOfficialObi } from './obi-release.mjs';"
        f"const res = await prepareOfficialObi({{ directory: {json.dumps(str(cache_dir))}, architecture: {json.dumps(arch)} }});"
        "console.log(res.binaryPath);"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=E2E_DIR,
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Official OBI download failed: {(proc.stderr or proc.stdout).strip()}")
    binary_path = Path(proc.stdout.strip().splitlines()[-1])
    if not binary_path.is_file():
        raise FileNotFoundError(f"Prepared OBI binary not found at {binary_path}")
    return binary_path


@cache
def prepare_web_record_bundle(cache_dir: Path) -> Path:
    """Build the browser SDK bundle once per run."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    script = (
        "import { prepareWebRecordBundle } from './web-record-package.mjs';"
        f"const res = await prepareWebRecordBundle({{ tempDir: {json.dumps(str(cache_dir))} }});"
        "console.log(res.bundlePath);"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=E2E_DIR,
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Browser SDK bundle build failed: {(proc.stderr or proc.stdout).strip()}")
    bundle_path = Path(proc.stdout.strip().splitlines()[-1])
    if not bundle_path.is_file():
        raise FileNotFoundError(f"Prepared web-record bundle not found at {bundle_path}")
    return bundle_path


def wait_for_http_ready(url: str, *, timeout_s: float = 150.0) -> None:
    """Poll until the demo HTTP server responds with HTTP 200 on /index.html."""
    target_url = f"{url.rstrip('/')}/index.html"
    deadline = time.monotonic() + timeout_s
    last_error: str | None = None
    with httpx.Client(timeout=5.0) as client:
        while time.monotonic() < deadline:
            try:
                res = client.get(target_url)
                if res.status_code == 200:
                    return
                last_error = f"HTTP {res.status_code}: {res.text[:200].strip()}"
            except httpx.HTTPError as exc:
                last_error = str(exc)
            time.sleep(0.5)
    raise TimeoutError(f"Timed out waiting for demo at {target_url} ({last_error})")


def wait_for_obi_attach(
    project: str,
    *,
    env: Mapping[str, str],
    timeout_s: float = 60.0,
) -> None:
    """Wait until OBI discovers and instruments the Java process."""
    deadline = time.monotonic() + timeout_s
    obi_attached = False
    obi_logs = ""
    while time.monotonic() < deadline:
        obi_logs = _compose(project, "logs", "--no-color", "--tail=120", "obi", env=env, check=False)
        obi_attached = (
            "Launching p.Tracer" in obi_logs
            or "injecting OpenTelemetry eBPF instrumentation for Java process" in obi_logs
        )
        if obi_attached:
            return
        time.sleep(0.5)
    raise TimeoutError("OBI did not report attaching to the Java process")


def start_live_capture_runtime(
    *,
    network: str,
    traces_endpoint: str,
    agent_api_key: str,
) -> LiveCaptureHandle:
    """Start the published Travel OTA image and OBI on the stack's Docker network."""
    web_record_bundle = prepare_web_record_bundle(CACHE_DIR / "web-record")
    obi_binary = prepare_obi_binary(CACHE_DIR / "obi")
    runs_root = CACHE_DIR / "runs"
    runs_root.mkdir(parents=True, exist_ok=True)
    port = find_free_port()
    temp_dir = Path(tempfile.mkdtemp(prefix="capture-", dir=runs_root))
    config_path = temp_dir / "obi.yaml"
    compose_env = {
        **os.environ,
        "BLACKBOX_E2E_NETWORK": network,
        "SP_OBI_BINARY": str(obi_binary),
        "SP_OBI_CONFIG": str(config_path),
        "TRAVEL_OTA_HOST_PORT": str(port),
    }
    handle = LiveCaptureHandle(
        compose_project=f"blackbox-capture-{uuid.uuid4().hex[:12]}",
        compose_env=compose_env,
        temp_dir=temp_dir,
        web_record_bundle=web_record_bundle,
        agent_api_key=agent_api_key,
    )
    try:
        config_path.touch(mode=0o600)
        config_path.write_text(
            render_obi_yaml(traces_endpoint=traces_endpoint, agent_api_key=agent_api_key),
            encoding="utf-8",
        )
        _compose(handle.compose_project, "up", "-d", "travel-ota", env=compose_env, timeout=300)
        handle.demo_url = f"http://127.0.0.1:{port}"
        wait_for_http_ready(handle.demo_url)
        _compose(handle.compose_project, "up", "-d", "obi", env=compose_env, timeout=300)
        wait_for_obi_attach(handle.compose_project, env=compose_env)
    except BaseException as exc:
        details = str(exc)
        try:
            logs = _compose(
                handle.compose_project, "logs", "--no-color", "--tail=60",
                env=compose_env, timeout=10, check=False,
            )
            if logs.strip():
                details += f"\nDocker logs:\n{logs.strip()}"
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            handle.stop()
        except Exception as cleanup_error:
            details += f"\nCleanup failed: {cleanup_error}"
        if not isinstance(exc, Exception):
            raise
        raise RuntimeError(
            record_startup_failure(handle.compose_project, details, agent_api_key)
        ) from None
    return handle


def browser_launch_options(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Return Playwright launch kwargs: headed locally, headless under CI."""
    env = os.environ if environ is None else environ
    headless = env.get("CI", "").strip().lower() in {"1", "true", "yes"}
    return {"headless": headless, "slow_mo": 0 if headless else 250}


def run_browser_journey(
    demo_url: str,
    *,
    traces_endpoint: str,
    agent_api_key: str,
    web_record_bundle: Path,
) -> BrowserJourneyResult:
    """Drive Travel OTA in Chromium with @softprobe/web-record injected."""
    import re
    from playwright.sync_api import sync_playwright

    app_origin = demo_url.rstrip("/")
    web_record_js = web_record_bundle.read_text(encoding="utf-8")
    record_options = {
        "ingestionKey": agent_api_key,
        "otlp": {"tracesEndpoint": traces_endpoint, "protocol": "http/protobuf"},
        "environment": CAPTURE_ENVIRONMENT,
        "serviceName": "travel-ota-web",
        "maskAllInputs": True,
    }
    init_script = (
        "(() => {"
        f"if (location.origin !== {json.dumps(app_origin)} || window.top !== window) return;"
        f"const softprobeOptions = {json.dumps(record_options)};"
        f"{web_record_js}\n"
        "})();"
    )

    last_exc: Exception | None = None
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**browser_launch_options())
        try:
            for attempt in range(3):
                captured_trace_ids: list[str] = []
                thelake_failures: list[str] = []
                console_errors: list[str] = []
                context = browser.new_context(permissions=["local-network-access"])
                context.add_init_script(script=init_script)
                page = context.new_page()
                page.on(
                    "console",
                    lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
                )
                page.on(
                    "response",
                    lambda res: (
                        thelake_failures.append(f"{res.status} {res.url}")
                        if (
                            "/v1/" in res.url
                            or "/api/search" in res.url
                            or "/api/traces/" in res.url
                            or "/api/thelake" in res.url
                        )
                        and res.status >= 400
                        else None
                    ),
                )
                try:
                    def on_request(req):
                        if "/api/flights/search" in req.url and req.method == "POST":
                            tp = req.headers.get("traceparent", "")
                            parts = tp.split("-")
                            if len(parts) >= 2 and len(parts[1]) == 32:
                                captured_trace_ids.append(parts[1])

                    page.on("request", on_request)

                    page.goto(f"{app_origin}/index.html", wait_until="domcontentloaded", timeout=45_000)
                    page.wait_for_function("() => Boolean(window.__softprobeSession?.sessionId)", timeout=30_000)
                    session_id = str(page.evaluate("() => window.__softprobeSession.sessionId"))

                    page.locator("#fromCity").select_option("LHR")
                    page.locator("#toCity").select_option("CDG")
                    dep_input = page.locator("#departureDate")
                    if dep_input.count() > 0:
                        dep_input.fill((date.today() + timedelta(days=30)).isoformat())
                    with page.expect_response(
                        lambda res: "/api/flights/search" in res.url and res.request.method == "POST",
                        timeout=60_000,
                    ) as search_res_info:
                        page.get_by_role("button", name=re.compile("search", re.IGNORECASE)).click()
                    search_res = search_res_info.value
                    if not search_res.ok:
                        err_body = search_res.text()[:300]
                        err = RuntimeError(
                            f"Travel OTA search failed: HTTP {search_res.status} ({err_body})"
                        )
                        if attempt < 2 and "Failed to get response from airline API" in err_body:
                            last_exc = err
                            continue
                        raise err

                    page.wait_for_url(re.compile(r"/list\.html"), timeout=30_000)
                    page.wait_for_function("() => Boolean(window.__softprobeSession?.flush)", timeout=15_000)
                    page.evaluate("() => window.__softprobeSession.flush()")
                    try:
                        page.wait_for_function(
                            "() => window.__softprobeCaptureStatus === 'uploaded'",
                            timeout=45_000,
                        )
                    except Exception as exc:
                        status_attr = page.evaluate(
                            "() => window.__softprobeCaptureStatus"
                        )
                        raise RuntimeError(
                            f"web-record upload did not reach 'uploaded' (status={status_attr!r}, "
                            f"thelake_failures={thelake_failures}, console_errors={console_errors[:5]})"
                        ) from exc
                    return BrowserJourneyResult(
                        session_id=session_id,
                        trace_id=captured_trace_ids[0] if captured_trace_ids else None,
                    )
                finally:
                    context.close()
        finally:
            browser.close()
    assert last_exc is not None
    raise last_exc
