"""Verify the native archive starts and reopens a persisted trace with a fresh home."""

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import uuid


def free_ports():
    with socket.socket() as api, socket.socket() as otlp:
        api.bind(("127.0.0.1", 0))
        otlp.bind(("127.0.0.1", 0))
        return api.getsockname()[1], otlp.getsockname()[1]


@contextmanager
def serve(root, api_port, otlp_port):
    home = root / "home"
    home.mkdir(exist_ok=True)
    data = root / "data"
    args = [
        root / "bin/blackbox", "up", "--data-dir", data, "--port", str(api_port),
        "--otlp-http-port", str(otlp_port), "--otlp-grpc-port", "0",
    ]
    env = {"PATH": os.defpath, "HOME": str(home)}
    base = f"http://127.0.0.1:{api_port}"
    with (root / "blackbox.log").open("w+") as log, subprocess.Popen(
        args, cwd=root, env=env, stdout=log, stderr=log
    ) as server:
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and server.poll() is None:
                try:
                    with urlopen(base + "/ready", timeout=2) as response:
                        if response.status == 200:
                            break
                except (URLError, TimeoutError):
                    time.sleep(0.2)
            else:
                raise RuntimeError("Blackbox archive did not become ready")

            assert (data / "catalog.sqlite").is_file(), "Blackbox did not create its SQLite catalog"
            yield base
        except Exception:
            log.seek(0)
            print(log.read(), file=sys.stderr)
            raise
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait(timeout=5)


def verify_explorer_and_mcp(base):
    with urlopen(base + "/", timeout=3) as response:
        html = response.read().decode()
    asset = re.search(r'(/assets/[^"]+\.js)', html)
    assert asset is not None, "Explorer HTML did not include the JavaScript bundle"
    with urlopen(base + asset.group(1), timeout=3) as response:
        assert response.read(), "Explorer JavaScript bundle was empty"

    request = Request(
        base + "/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
    )
    with urlopen(request, timeout=3) as response:
        assert b"search_sessions" in response.read(), "Blackbox did not expose the session MCP tool"


def ingest_span(otlp_port, trace_id, span_id, bodies):
    now_ns = time.time_ns()
    attributes = {
        "session.id": f"native-archive-{trace_id}",
        "http.request.method": "POST",
        "http.route": "/api/flights/search",
        **bodies,
    }
    span = {
        "traceId": trace_id,
        "spanId": span_id,
        "name": "native-archive-smoke",
        "kind": 2,
        "startTimeUnixNano": str(now_ns),
        "endTimeUnixNano": str(now_ns + 1_000_000),
        "attributes": [{"key": key, "value": {"stringValue": value}} for key, value in attributes.items()],
    }
    payload = {
        "resourceSpans": [{
            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "native-archive"}}]},
            "scopeSpans": [{"spans": [span]}],
        }],
    }
    request = Request(
        f"http://127.0.0.1:{otlp_port}/v1/traces",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urlopen(request, timeout=12) as response:
        result = json.load(response)
    assert result.get("ingested_count") == 1, f"OTLP did not acknowledge one span: {result!r}"


LEGACY_HTTP_BODY_ATTRIBUTES = frozenset({
    "http.request.body",
    "http.request.body.content",
    "http.request_body",
    "sp.http.request.body",
    "http.response.body",
    "http.response.body.content",
    "http.response_body",
    "sp.http.response.body",
})


def canonical_event_body(span, direction):
    event_name = f"http.{direction}"
    body_key = f"http.{direction}.body"
    for event in span.get("events") or ():
        if event.get("name") != event_name:
            continue
        attrs = event.get("attributes") or {}
        if body_key in attrs:
            return attrs[body_key]
    return None


def verify_trace(base, trace_id, span_id, window, bodies):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            with urlopen(f"{base}/v1/traces/{trace_id}?{window}", timeout=4) as response:
                trace = json.load(response)
                break
        except HTTPError as error:
            if error.code != 404:
                raise
            time.sleep(0.2)
    else:
        raise AssertionError("Trace query did not find the ingested trace")

    matching = [span for span in trace["spans"] if span["span_id"] == span_id]
    assert len(matching) == 1, "Trace query did not return the unique ingested span"
    span = matching[0]
    attributes = span.get("attributes") or {}
    leaked = sorted(LEGACY_HTTP_BODY_ATTRIBUTES.intersection(attributes))
    assert not leaked, f"Trace query leaked HTTP body attributes into span.attributes: {leaked}"
    expected_by_direction = {
        "request": bodies["http.request.body.content"],
        "response": bodies["http.response.body.content"],
    }
    for direction, expected in expected_by_direction.items():
        actual = canonical_event_body(span, direction)
        assert actual == expected, (
            f"Trace query lost the canonical http.{direction} Event payload: "
            f"expected {expected!r}, got {actual!r}"
        )


def main(archive):
    with tempfile.TemporaryDirectory(prefix="blackbox-bundle-") as tmp:
        root = Path(tmp)
        subprocess.run(["tar", "-xzf", archive, "-C", root], check=True)
        api_port, otlp_port = free_ports()
        trace_id, span_id = uuid.uuid4().hex, uuid.uuid4().hex[:16]
        bodies = {
            "http.request.body.content": '{"request":"archive-test"}',
            "http.response.body.content": '{"response":"archive-test"}',
        }
        now = datetime.now(timezone.utc)
        window = urlencode({
            "from": (now - timedelta(minutes=1)).isoformat(),
            "to": (now + timedelta(minutes=2)).isoformat(),
        })
        with serve(root, api_port, otlp_port) as base:
            verify_explorer_and_mcp(base)
            ingest_span(otlp_port, trace_id, span_id, bodies)
            verify_trace(base, trace_id, span_id, window, bodies)
        with serve(root, api_port, otlp_port) as base:
            verify_trace(base, trace_id, span_id, window, bodies)

    print("Blackbox archive persisted a span and both HTTP payloads across restart")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
