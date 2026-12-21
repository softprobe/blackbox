"""Verify persisted telemetry through an installed Blackbox Helm release."""

from __future__ import annotations

import argparse
import json
import re
import selectors
import subprocess
import time
import uuid
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta, timezone

import httpx
from playwright.sync_api import expect, sync_playwright

from clients import McpClient, TheLakeClient, extract_spans_payload
from invariants import LEGACY_HTTP_BODY_ATTRIBUTES, canonical_http_event_body


@contextmanager
def port_forward(kubectl: list[str], service: str) -> Iterator[str]:
    command = [*kubectl, "port-forward", f"service/{service}", ":8090", "--address=127.0.0.1"]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as forward:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(forward.stdout, selectors.EVENT_READ)
                if not selector.select(timeout=20):
                    raise TimeoutError(f"Timed out forwarding service/{service}")
                line = forward.stdout.readline()
            match = re.search(r"Forwarding from 127\.0\.0\.1:(\d+) -> 8090", line)
            if match is None:
                raise RuntimeError(f"Could not forward service/{service}: {line.strip()}")
            yield f"http://127.0.0.1:{match[1]}"
        finally:
            forward.terminate()


def otlp_span(trace_id: str, span_id: str, session_id: str, payload: str) -> dict:
    now = time.time_ns()

    def attribute(key: str, value: str) -> dict:
        return {"key": key, "value": {"stringValue": value}}

    return {
        "resourceSpans": [{
            "resource": {"attributes": [attribute("service.name", "blackbox-helm-smoke")]},
            "scopeSpans": [{"spans": [{
                "name": "Blackbox Helm smoke span",
                "traceId": trace_id,
                "spanId": span_id,
                "kind": 2,
                "startTimeUnixNano": str(now - 1_000_000),
                "endTimeUnixNano": str(now),
                "attributes": [
                    attribute("session.id", session_id),
                    attribute("http.request.method", "GET"),
                    attribute("http.response.body.content", payload),
                ],
            }]}],
        }],
    }


def verify_read(http: httpx.Client, reader: str, trace_id: str, span_id: str, session_id: str, payload: str) -> None:
    def matches(span: dict) -> bool:
        attrs = span.get("attributes") or {}
        return (
            span.get("trace_id") == trace_id
            and span.get("span_id") == span_id
            and canonical_http_event_body(span, "response") == payload
            and not (set(attrs) & LEGACY_HTTP_BODY_ATTRIBUTES)
        )

    lake = TheLakeClient(reader, "", client=http)
    lake.poll_session_spans(session_id, predicate=lambda rows: any(row.get("span_id") == span_id for row in rows))
    spans = extract_spans_payload(lake.get_trace_details(trace_id))
    assert len(spans) == 1 and matches(spans[0]), f"HTTP returned different evidence for {trace_id}"
    mcp = McpClient(f"{reader}/mcp", "", client=http)
    assert "get_trace" in {tool["name"] for tool in mcp.list_tools()}
    mcp_spans = extract_spans_payload(mcp.get_trace(trace_id))
    assert len(mcp_spans) == 1 and matches(mcp_spans[0]), f"MCP returned different evidence for {trace_id}"


def verify_explorer(http: httpx.Client, reader: str, session_id: str, payload: str) -> None:
    mcp = McpClient(f"{reader}/mcp", "", client=http)
    now = datetime.now(timezone.utc)
    deadline = time.monotonic() + 60
    while True:
        sessions = mcp.search_sessions(
            query=session_id,
            from_time=(now - timedelta(minutes=10)).isoformat(),
            to_time=(now + timedelta(minutes=1)).isoformat(),
            limit=20,
        )
        if any(row["session_id"] == session_id for row in sessions.get("items", [])):
            break
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Session {session_id} did not appear in session search")
        time.sleep(0.75)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page()
            page.goto(reader, wait_until="domcontentloaded")
            sessions = page.get_by_label("Sessions", exact=True)
            exit_setup = page.get_by_role("button", name="Exit setup")
            sessions.or_(exit_setup).first.wait_for(timeout=40_000)
            if exit_setup.is_visible():
                exit_setup.click()
            sessions.click()
            page.get_by_role("link", name=f"Open Session {session_id}").click(timeout=30_000)
            page.get_by_role("tab", name="Trajectory").click(timeout=30_000)
            raw_span = page.locator(".raw-details").filter(has=page.get_by_text("Raw span", exact=True))
            raw_span.get_by_text("Raw span", exact=True).click(timeout=30_000)
            expect(raw_span.locator("pre")).to_contain_text(payload, timeout=30_000)
        finally:
            browser.close()


def verify(kubectl: list[str], release: str, split: bool, browser: bool, restart: bool) -> dict:
    trace_id = uuid.uuid4().hex
    span_id = uuid.uuid4().hex[:16]
    session_id = f"helm-{trace_id}"
    payload = f"persisted-payload-{span_id}"
    evidence = (trace_id, span_id, session_id, payload)
    query_service = f"{release}-query" if split else release
    ingest_service = f"{release}-ingest" if split else release
    telemetry = otlp_span(*evidence)

    with httpx.Client(timeout=20) as http, ExitStack() as ports:
        reader = ports.enter_context(port_forward(kubectl, query_service))
        writer = ports.enter_context(port_forward(kubectl, ingest_service)) if split else reader
        if split:
            assert http.post(f"{reader}/v1/traces", json=telemetry).status_code >= 400
            assert http.post(f"{writer}/mcp", json={}).status_code == 404
        response = http.post(f"{writer}/v1/traces", json=telemetry)
        response.raise_for_status()
        assert not (response.json().get("partialSuccess") or {}).get("rejectedSpans")
        verify_read(http, reader, *evidence)
        if browser and not restart:
            verify_explorer(http, reader, session_id, payload)

    if restart:
        selector = f"app.kubernetes.io/name=blackbox,app.kubernetes.io/instance={release}"
        deployments = subprocess.check_output([*kubectl, "get", "deploy", "-l", selector, "-o", "name"], text=True)
        for deployment in deployments.splitlines():
            subprocess.run([*kubectl, "rollout", "restart", deployment], check=True)
            subprocess.run([*kubectl, "rollout", "status", deployment, "--timeout=3m"], check=True)
        with httpx.Client(timeout=20) as http, port_forward(kubectl, query_service) as reader:
            verify_read(http, reader, *evidence)
            if browser:
                verify_explorer(http, reader, session_id, payload)
    return {
        "release": release, "session": session_id, "trace": trace_id,
        "span": span_id, "browser": browser, "restarted": restart,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--release", default="blackbox")
    parser.add_argument("--split", action="store_true")
    parser.add_argument("--browser", action="store_true")
    parser.add_argument("--install-only", action="store_true", help="verify the live install without rolling its pods")
    args = parser.parse_args()
    kubectl = ["kubectl", "--context", args.context, "--namespace", args.namespace]
    print(json.dumps(verify(kubectl, args.release, args.split, args.browser, not args.install_only)), flush=True)


if __name__ == "__main__":
    main()
