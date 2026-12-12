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
from dataclasses import dataclass, field, replace
from hashlib import sha256
from html import escape
from pathlib import Path
from functools import cache
from typing import Any, Literal, Mapping

import httpx
from playwright.sync_api import BrowserContext, Response, Route

from travel_journey import (
    BODY_ROUTES,
    BROWSER_SERVICE,
    CLASSIC_OTA_IMAGE,
    ISSUE,
    ORDER,
    PAYMENT_AUTH,
    BrowserJourneyResult,
    SearchUnavailable,
    drive_classic_journey,
)

E2E_DIR = Path(__file__).resolve().parent
COMPOSE_FILE = E2E_DIR / "capture-compose.yml"
CACHE_DIR = E2E_DIR / ".cache"
CAPTURE_ENVIRONMENT = "local"
BrowserSetup = Literal["module", "html"]


@dataclass(frozen=True)
class WebRecordAssets:
    module: Path
    html: Path
    version: str
    source: str = "npm"


@dataclass
class LiveCaptureHandle:
    """Running Travel OTA and OBI capture containers."""

    compose_project: str
    compose_env: Mapping[str, str] = field(repr=False)
    temp_dir: Path
    web_record_assets: WebRecordAssets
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
        "          payload_extraction:",
        "            enabled: [enrichment]",
        "            enrichment:",
        "              policy:",
        "                default_action:",
        "                  headers: exclude",
        "                  body: exclude",
        '                obfuscation_string: "[REDACTED]"',
        "              rules:",
        "              - action: obfuscate",
        "                type: body",
        "                scope: request",
        "                match:",
        "                  obfuscation_json_paths:",
        "                    - $.paymentDetails.cardNumber",
        "                    - $.paymentDetails.cvv",
        "                  url_path_patterns: [/api/flights/payandissue]",
        "                  methods: [POST]",
        "              - action: include",
        "                type: body",
        "                scope: all",
        "                match:",
        f"                  url_path_patterns: {json.dumps([rule['path'] for rule in BODY_ROUTES] + [ISSUE, PAYMENT_AUTH, '/ndc/v21.3/**'])}",
        "                  methods: [POST]",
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
def prepare_web_record_assets(cache_dir: Path) -> WebRecordAssets:
    """Prepare both browser entry points from the same SDK installation."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    script = (
        "import { prepareWebRecordBundle } from './web-record-package.mjs';"
        f"const res = await prepareWebRecordBundle({{ tempDir: {json.dumps(str(cache_dir))} }});"
        "console.log(JSON.stringify(res));"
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
    result = json.loads(proc.stdout.strip().splitlines()[-1])
    return WebRecordAssets(
        Path(result["bundlePath"]), Path(result["browserPath"]), result["packageVersion"], result["source"],
    )


def prepare_web_record_bundle(cache_dir: Path) -> Path:
    return prepare_web_record_assets(cache_dir).module


def wait_for_http_ready(url: str, *, path: str = "/index.html", timeout_s: float = 150.0) -> None:
    """Poll until the HTTP readiness endpoint responds with HTTP 200."""
    target_url = f"{url.rstrip('/')}{path}"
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
        exited = _compose(project, "ps", "--status", "exited", "--services", "obi", env=env)
        if "obi" in exited.splitlines():
            raise RuntimeError("OBI exited before attaching to the Java process")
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
    web_record_assets = prepare_web_record_assets(CACHE_DIR / "web-record")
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
        "TRAVEL_OTA_IMAGE": CLASSIC_OTA_IMAGE,
    }
    handle = LiveCaptureHandle(
        compose_project=f"blackbox-capture-{uuid.uuid4().hex[:12]}",
        compose_env=compose_env,
        temp_dir=temp_dir,
        web_record_assets=web_record_assets,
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


def _install_html_recorder(
    context: BrowserContext, app_origin: str, assets: WebRecordAssets, options: dict[str, Any],
) -> None:
    bundle_url = f"https://unpkg.com/@softprobe/web-record@{assets.version}/dist/browser.js"
    tag = f'<script src="{bundle_url}" data-softprobe-options="{escape(json.dumps(options))}" defer></script>'

    def serve_package(route: Route) -> None:
        route.fulfill(path=assets.html, content_type="application/javascript")

    def inject_script(route: Route) -> None:
        if not route.request.is_navigation_request() or route.request.frame.parent_frame is not None:
            route.fallback()
            return
        response = route.fetch()
        if not response.ok:
            route.fulfill(response=response)
            return
        document = response.text()
        if "<head>" not in document:
            raise RuntimeError("The classic demo page lacks the HTML head for the recorder")
        route.fulfill(response=response, body=document.replace("<head>", f"<head>\n{tag}", 1))

    context.route(bundle_url, serve_package)
    context.route(re.compile(rf"^{re.escape(app_origin)}/[^/]+\.html(?:\?.*)?$"), inject_script)


def _drop_order_export_acknowledgement(
    context: BrowserContext, endpoint: str,
) -> list[int]:
    order_path = ORDER.encode()
    accepted: list[int] = []
    first_payload_hash: bytes | None = None

    def intercept(route: Route) -> None:
        nonlocal first_payload_hash
        if route.request.method != "POST" or len(accepted) == 2:
            route.continue_()
            return
        packet = route.request.post_data_buffer or b""
        if order_path not in packet or b"softprobe.http.body.capture" not in packet:
            route.continue_()
            return
        fingerprint = sha256(packet).digest()
        if first_payload_hash is not None and fingerprint != first_payload_hash:
            route.continue_()
            return

        response = route.fetch()
        if response.ok:
            accepted.append(response.status)
            if first_payload_hash is None:
                first_payload_hash = fingerprint
                route.abort("connectionreset")
                return
        route.fulfill(response=response)

    context.route(endpoint, intercept)
    return accepted


def run_browser_journey(
    demo_url: str,
    *,
    traces_endpoint: str,
    agent_api_key: str,
    web_record_bundle: Path,
    html_assets: WebRecordAssets | None = None,
    export_statuses: list[int] | None = None,
    exercise_otlp_retry: bool = False,
) -> BrowserJourneyResult:
    """Drive the complete Travel OTA journey with the real browser recorder."""
    from playwright.sync_api import sync_playwright

    app_origin = demo_url.rstrip("/")
    record_options = {
        "ingestionKey": agent_api_key,
        "otlp": {"tracesEndpoint": traces_endpoint, "protocol": "http/protobuf"},
        "environment": CAPTURE_ENVIRONMENT,
        "serviceName": BROWSER_SERVICE,
        "maskAllInputs": True,
        "captureSemanticActions": True,
        "httpBodyCapture": {"routes": BODY_ROUTES},
    }
    if html_assets is None:
        init_script = (
            "(() => {"
            f"if (location.origin !== {json.dumps(app_origin)} || window.top !== window) return;"
            f"const softprobeOptions = {json.dumps(record_options)};"
            f"{web_record_bundle.read_text(encoding='utf-8')}\n"
            "})();"
        )

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**browser_launch_options())
        try:
            for attempt in range(3):
                context = browser.new_context(permissions=["local-network-access"])
                accepted_exports = (
                    _drop_order_export_acknowledgement(context, traces_endpoint)
                    if exercise_otlp_retry
                    else []
                )
                if html_assets is None:
                    context.add_init_script(script=init_script)
                else:
                    _install_html_recorder(context, app_origin, html_assets, record_options)
                page = context.new_page()
                if export_statuses is not None:
                    export_statuses.clear()

                    def collect_status(response: Response) -> None:
                        if response.url == traces_endpoint and response.request.method == "POST":
                            export_statuses.append(response.status)

                    page.on("response", collect_status)
                try:
                    try:
                        result = drive_classic_journey(page, app_origin)
                    except SearchUnavailable:
                        if attempt == 2:
                            raise
                        continue
                    # Booking and payment are never retried. Keep the browser open
                    # until its final page sends the recording and request payloads.
                    page.evaluate("() => window.__softprobeSession.flush()")
                    page.wait_for_function(
                        "() => window.__softprobeSession?.uploadStatus === 'uploaded'",
                        timeout=45_000,
                    )
                    return replace(result, otlp_order_export_statuses=tuple(accepted_exports))
                finally:
                    context.close()
        finally:
            browser.close()
    raise AssertionError("Travel OTA retry loop exhausted")
