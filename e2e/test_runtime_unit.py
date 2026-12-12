"""Offline unit tests for live capture runtime helpers."""

from __future__ import annotations

import http.server
import threading
from pathlib import Path

import pytest

from runtime import (
    WebRecordAssets,
    browser_launch_options,
    render_obi_yaml,
    start_live_capture_runtime,
    wait_for_http_ready,
)

pytestmark = pytest.mark.unit


class _OkIndexHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/index.html":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"<html>ok</html>")
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, format: str, *args) -> None:
        return


def test_render_obi_yaml_includes_endpoint_and_auth() -> None:
    yaml_text = render_obi_yaml(
        traces_endpoint="http://blackbox-server:8080/v1/traces",
        agent_api_key="spk_test_123",
    )
    assert '"http://blackbox-server:8080/v1/traces"' in yaml_text
    assert '"Bearer spk_test_123"' in yaml_text
    assert "encoding: protobuf" in yaml_text
    assert 'cmd_args_glob: ["*app.jar*"]' in yaml_text


def test_render_obi_yaml_omits_auth_when_key_empty() -> None:
    yaml_text = render_obi_yaml(
        traces_endpoint="http://127.0.0.1:4318/v1/traces",
        agent_api_key="",
    )
    assert "Authorization" not in yaml_text


def test_wait_for_http_ready_succeeds_and_times_out() -> None:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _OkIndexHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        wait_for_http_ready(f"http://127.0.0.1:{port}", timeout_s=5.0)
    finally:
        server.shutdown()
        server.server_close()

    with pytest.raises(TimeoutError):
        wait_for_http_ready(f"http://127.0.0.1:{port}", timeout_s=0.3)


def test_browser_launch_options_defaults_headed_and_honors_ci() -> None:
    assert browser_launch_options({}) == {"headless": False, "slow_mo": 250}
    assert browser_launch_options({"CI": "true"}) == {"headless": True, "slow_mo": 0}
    assert browser_launch_options({"CI": "1"}) == {"headless": True, "slow_mo": 0}


def test_runtime_uses_fixture_network_and_cleans_up(monkeypatch, tmp_path):
    monkeypatch.setattr("runtime.CACHE_DIR", tmp_path)
    monkeypatch.setattr("runtime.find_free_port", lambda: 34567)
    monkeypatch.setattr(
        "runtime.prepare_web_record_assets",
        lambda path: WebRecordAssets(path / "bundle.js", path / "browser.js", "0.2.12"),
    )
    monkeypatch.setattr("runtime.prepare_obi_binary", lambda path: path / "obi")
    calls = []
    events = []
    monkeypatch.setattr("runtime.wait_for_http_ready", lambda _url: events.append("demo ready"))
    monkeypatch.setattr("runtime.wait_for_obi_attach", lambda *_args, **_kwargs: events.append("OBI attached"))

    def compose(project, *args, env, **kwargs):
        calls.append((project, args, env))
        if args[0] == "up":
            events.append(args[-1])
        return ""

    monkeypatch.setattr("runtime._compose", compose)
    handle = start_live_capture_runtime(
        network="test-local-network",
        traces_endpoint="http://blackbox-server:8080/v1/traces",
        agent_api_key="mock-key",
    )
    try:
        assert handle.demo_url == "http://127.0.0.1:34567"
        assert events == ["travel-ota", "demo ready", "obi", "OBI attached"]
        compose_env = calls[0][2]
        assert compose_env["BLACKBOX_E2E_NETWORK"] == "test-local-network"
        assert compose_env["TRAVEL_OTA_HOST_PORT"] == "34567"
        conf = Path(compose_env["SP_OBI_CONFIG"])
        assert conf.parent == handle.temp_dir
        assert conf.stat().st_mode & 0o777 == 0o600
        assert "http://blackbox-server:8080/v1/traces" in conf.read_text()
    finally:
        handle.stop()
    assert calls[-1][1][0] == "down"
    assert not handle.temp_dir.exists()


def test_startup_diagnostics_redact_credentials(monkeypatch, tmp_path):
    from runtime import record_startup_failure

    monkeypatch.setattr("runtime.E2E_DIR", tmp_path)
    report = record_startup_failure(
        "fixture",
        "DuckLake error: postgresql://pg:db-pass@postgres:5432/db "
        "password=generated-pass Authorization: Bearer spk_generated-key",
        "generated-pass",
    )
    assert "DuckLake error" in report
    assert "postgres:5432/db" in report
    assert all(secret not in report for secret in ("db-pass", "generated-pass", "spk_generated-key"))
    diagnostic = tmp_path / ".cache/diagnostics/fixture.log"
    assert diagnostic.stat().st_mode & 0o777 == 0o600
    assert "password=[redacted]" in diagnostic.read_text()
