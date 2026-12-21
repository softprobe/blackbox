"""Verify standard OpenTelemetry browser SDK and Java travel spans committed to Blackbox."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from collections import Counter
from contextlib import ExitStack, closing
from pathlib import Path

import httpx
from playwright.sync_api import Request, Response, sync_playwright

from clients import TheLakeClient
from local_stack import (
    _docker, _published_url, _start_container, _wait_for_http, ensure_blackbox_image, start_local_blackbox_stack,
)
from runtime import CACHE_DIR, E2E_DIR, browser_launch_options, wait_for_http_ready
from travel_evidence import span_path, verify_travel_session
from travel_journey import (
    BROWSER_SERVICE, DOCUMENT_NUMBER, REST_SERVICE, BrowserJourneyResult, SearchUnavailable, drive_classic_journey,
)
from verify_java_http2 import COLLECTOR_CONFIG, COLLECTOR_IMAGE, wait_for_java_capture
from verify_session import check_committed_session

CLASSIC_IMAGE = (
    "docker.io/softprobe/demo-ota:v3.0.0-rc.1-classic"
    "@sha256:76b6e869bd530d495b0545a34dd5c7cd09ee91444b83e7766ea0ecef62a3aae9"
)
BROWSER_COLLECTOR_CONFIG = COLLECTOR_CONFIG.parents[1] / "managed-collector.yaml"


def start_collector(cleanup: ExitStack, network: str, name: str, config: Path, env: dict[str, str]) -> str:
    cleanup.callback(_docker, "rm", "-fv", name, check=False, timeout=30)
    _start_container(
        name, "--network", network, "-p", "127.0.0.1::13133", "-p", "127.0.0.1::4318",
        "-v", f"{config}:/etc/collector.yaml:ro",
        *[arg for key in env for arg in ("-e", key)],
        COLLECTOR_IMAGE, "--config=/etc/collector.yaml", env={**os.environ, **env}, timeout=120,
    )
    _wait_for_http(_published_url(name, 13133), container=name, timeout=90)
    return _published_url(name, 4318)


def run_trip(app: str, endpoint: str, bundle: str) -> tuple[BrowserJourneyResult, list[dict], list[str]]:
    init = (
        "(() => {"
        f"if (location.origin !== {json.dumps(app)} || window.top !== window) return;"
        f"const otelBrowserEndpoint = {json.dumps(endpoint)};"
        f"{bundle}\n"
        "})();"
    )
    with httpx.Client() as client:
        preflight = {
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        }
        allowed = client.options(endpoint, headers={**preflight, "Origin": app})
        allowed.raise_for_status()
        assert allowed.headers.get("access-control-allow-origin") == app
        assert "content-type" in allowed.headers.get("access-control-allow-headers", "").lower()
        denied = client.options(endpoint, headers={**preflight, "Origin": "https://unapproved.invalid"})
        assert "access-control-allow-origin" not in denied.headers

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**browser_launch_options())
        try:
            for attempt in range(3):
                context = browser.new_context(permissions=["local-network-access"])
                receipts = []
                interrupted = []

                def record_export(response: Response) -> None:
                    if response.url != endpoint or response.request.method != "POST":
                        return
                    headers = response.request.all_headers()
                    receipts.append({
                        "status": response.status,
                        "allowed_origin": response.headers.get("access-control-allow-origin"),
                        "sent_workspace_key": "authorization" in headers or "x-api-key" in headers,
                        "content_type": headers.get("content-type"),
                    })

                def record_interruption(request: Request) -> None:
                    if request.url == endpoint and request.failure:
                        interrupted.append(request.failure)

                context.add_init_script(script=init)
                context.on("response", record_export)
                context.on("requestfailed", record_interruption)
                page = context.new_page()
                try:
                    try:
                        trip = drive_classic_journey(page, app, session_property="__otelSession")
                    except SearchUnavailable:
                        if attempt == 2:
                            raise
                        continue
                    export_error = page.evaluate("""async () => {
                        try { await window.__otelSession.flush(); }
                        catch (error) { return Array.isArray(error) ? error.map(String) : [String(error)]; }
                    }""")
                    if export_error:
                        raise RuntimeError(f"Browser OTLP export failed: {export_error}, responses: {receipts}")
                    return trip, receipts, interrupted
                finally:
                    context.close()
        finally:
            browser.close()
    raise AssertionError("Travel OTA search attempts exhausted")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, help="Use a prebuilt browser SDK bundle")
    args = parser.parse_args()
    agent_jar = Path(os.environ.get("E2E_AGENT_JAR", "")).resolve()
    if not agent_jar.is_file():
        parser.error("Set E2E_AGENT_JAR to the Java capture agent JAR")
    bundle = args.bundle
    if bundle is None:
        subprocess.run(["npm", "ci"], cwd=E2E_DIR, timeout=300, check=True)
        subprocess.run(["npm", "run", "build:otel-browser"], cwd=E2E_DIR, timeout=60, check=True)
        bundle = CACHE_DIR / "otel-browser.js"

    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=ensure_blackbox_image())
        cleanup.callback(stack.stop)
        java_collector = f"{stack.network}-java-collector"
        start_collector(cleanup, stack.network, java_collector, COLLECTOR_CONFIG, {
            "INGESTION_KEY": stack.agent_api_key,
            "BLACKBOX_TRACES_ENDPOINT": stack.obi_traces_endpoint,
        })
        browser_collector = start_collector(
            cleanup, stack.network, f"{stack.network}-browser-collector", BROWSER_COLLECTOR_CONFIG, {
                "INGESTION_KEY": stack.agent_api_key,
                "OTEL_EXPORTER_OTLP_ENDPOINT": stack.obi_traces_endpoint.removesuffix("/v1/traces"),
            },
        )

        demo = f"{stack.network}-otel-browser"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=30)
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            "-v", f"{agent_jar}:/opt/sp-agent.jar:ro",
            "-e", "JAVA_TOOL_OPTIONS", "-e", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            CLASSIC_IMAGE,
            env={**os.environ,
                 "JAVA_TOOL_OPTIONS": "-javaagent:/opt/sp-agent.jar=sp.disable.replay=true "
                     f"-Dsp.app.id=travel-ota -Dsp.api.url=http://{java_collector}:4318 -Dsp.log.console=true",
                 "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json"},
            timeout=120,
        )
        app = _published_url(demo, 8080)
        wait_for_http_ready(app)
        wait_for_java_capture(app, demo)
        trip, receipts, interrupted = run_trip(app, f"{browser_collector}/v1/traces", bundle.read_text(encoding="utf-8"))
        assert receipts and all(
            receipt["status"] == 200 and receipt["allowed_origin"] == app
            and not receipt["sent_workspace_key"] and receipt["content_type"] == "application/x-protobuf"
            for receipt in receipts
        ), receipts

        def verify_spans(spans, traces):
            errors = verify_travel_session(trip, spans, traces, browser_payload_on_client=True)
            business_browser_ids = {step.browser_span_id for step in trip.steps}
            browser_ids = [s["span_id"] for s in spans if s.get("service_name") == BROWSER_SERVICE]
            if Counter(browser_ids) != Counter(business_browser_ids):
                errors.append("Expected exactly the four browser CLIENT spans without recorder or background telemetry")
            if any(
                any(
                    secret in json.dumps(span.get("attributes"))
                    or secret in json.dumps(span.get("events"))
                    for secret in ("4111111111111111", DOCUMENT_NUMBER)
                )
                for trace in traces.values() for span in trace
            ):
                errors.append("Persisted spans exposed a raw payment card or document number")
            for step in trip.steps:
                java = [span for span in traces.get(step.trace_id, [])
                        if span.get("service_name") == REST_SERVICE and span.get("span_kind") == "SERVER"
                        and span_path(span) == step.route]
                if len(java) == 1 and java[0].get("parent_span_id") != step.browser_span_id:
                    errors.append(f"{step.name}: Java SERVER span does not have the observed browser parent")
            return errors

        with closing(TheLakeClient(stack.direct_thelake_url, "")) as query:
            checked = check_committed_session(
                query, trip.session_id, trip.from_iso, trip.to_iso, verify_spans, expect_recording=False,
            )
        print(json.dumps({
            "image": CLASSIC_IMAGE, "session_id": trip.session_id, "from": trip.from_iso, "to": trip.to_iso,
            "browser_otlp": receipts, "browser_otlp_interruptions": interrupted,
            "semantic_actions": False, "dom_replay": False,
            "steps": [{
                "operation": step.name, "trace_id": step.trace_id, "browser_span_id": step.browser_span_id,
                "java_span_ids": [span["span_id"] for span in checked.traces.get(step.trace_id, [])
                                  if span.get("service_name") == REST_SERVICE and span.get("span_kind") == "SERVER"],
            } for step in trip.steps],
            "errors": checked.errors,
        }, indent=2))
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
