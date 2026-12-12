"""Drive demo-ota with the Java agent and verify stored HTTP/2 booking payloads."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
from contextlib import ExitStack, closing
from pathlib import Path

import httpx

from clients import TheLakeClient
from local_stack import (
    STORAGE_MODES, _docker, _published_url, _require_running, _start_container, _wait_for_http,
    ensure_blackbox_image, start_local_blackbox_stack,
)
from runtime import CACHE_DIR, prepare_web_record_bundle, run_browser_journey, wait_for_http_ready
from travel_evidence import ORDER_CREATE, span_path, verify_http2_order_create, verify_travel_session
from travel_journey import BOOK, CLASSIC_OTA_IMAGE, REST_SERVICE, SEARCH
from verify_session import check_committed_session

COLLECTOR_IMAGE = (
    "otel/opentelemetry-collector-contrib:0.167.0"
    "@sha256:f563e1c93442c64c14b6922c9ec92ef611b74af509987e17014e685d64f2b8d0"
)
COLLECTOR_CONFIG = Path(__file__).resolve().parents[1] / "examples/ingestion/java-http2/collector.yaml"


def wait_for_java_capture(app: str, container: str) -> None:
    # The first servlet request initializes the agent asynchronously. OPTIONS
    # reaches that servlet without making an airline call or consuming a sample.
    httpx.options(f"{app}{SEARCH}", timeout=10).raise_for_status()
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        _require_running(container)
        status = _docker("logs", "--tail=120", container, timeout=10)
        if "sp.dependency.init]]complete in " in status.stdout + status.stderr:
            return
        time.sleep(0.5)
    raise TimeoutError("Java agent dependency initialization did not complete")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--storage-mode", choices=STORAGE_MODES, default="sqlite-isolated")
    args = parser.parse_args()
    agent_jar = Path(os.environ.get("E2E_AGENT_JAR", "")).resolve()
    if not agent_jar.is_file():
        parser.error("Set E2E_AGENT_JAR to the Java agent candidate JAR")
    agent_sha256 = hashlib.sha256(agent_jar.read_bytes()).hexdigest()

    bundle = prepare_web_record_bundle(CACHE_DIR / "web-record")
    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode=args.storage_mode, image=ensure_blackbox_image())
        cleanup.callback(stack.stop)
        collector = f"{stack.network}-collector"
        cleanup.callback(_docker, "rm", "-fv", collector, check=False, timeout=30)
        _start_container(
            collector, "--network", stack.network, "-p", "127.0.0.1::13133",
            "-v", f"{COLLECTOR_CONFIG}:/etc/collector.yaml:ro",
            "-e", "INGESTION_KEY", "-e", "BLACKBOX_TRACES_ENDPOINT",
            COLLECTOR_IMAGE, "--config=/etc/collector.yaml",
            env={**os.environ, "INGESTION_KEY": stack.agent_api_key,
                 "BLACKBOX_TRACES_ENDPOINT": stack.obi_traces_endpoint},
            timeout=120,
        )
        _wait_for_http(_published_url(collector, 13133), container=collector, timeout=90)

        demo = f"{stack.network}-java-agent"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=30)
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            "-v", f"{agent_jar}:/opt/sp-agent.jar:ro",
            "-e", "JAVA_TOOL_OPTIONS", "-e", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            CLASSIC_OTA_IMAGE,
            env={**os.environ,
                 "JAVA_TOOL_OPTIONS": "-javaagent:/opt/sp-agent.jar=sp.disable.replay=true "
                     f"-Dsp.app.id=travel-ota -Dsp.api.url=http://{collector}:4318 -Dsp.log.console=true",
                 "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json"},
            timeout=120,
        )
        app = _published_url(demo, 8080)
        wait_for_http_ready(app)
        wait_for_java_capture(app, demo)
        journey = run_browser_journey(
            app, traces_endpoint=f"{stack.direct_thelake_url}/v1/traces",
            agent_api_key=stack.agent_api_key, web_record_bundle=bundle,
        )
        booking = next(step for step in journey.steps if step.route == BOOK)

        def verify_spans(spans, traces):
            errors = verify_travel_session(journey, spans, traces) + verify_http2_order_create(
                booking, traces.get(booking.trace_id, []),
            )
            for step in journey.steps:
                for span in traces.get(step.trace_id, []):
                    if span.get("service_name") != REST_SERVICE:
                        continue
                    attrs = span.get("attributes") or {}
                    span_id = span.get("span_id")
                    if attrs.get("sp.session.id") != journey.session_id:
                        errors.append(f"{step.name} Java span {span_id} is missing the browser session ID")
                    if "sp_tags_json" in attrs:
                        errors.append(f"{step.name} Java span {span_id} retained the raw Java tag envelope")
            return errors

        with closing(TheLakeClient(stack.direct_thelake_url, "")) as client:
            checked = check_committed_session(
                client, journey.session_id, journey.from_iso, journey.to_iso, verify_spans,
            )
        booking_trace = checked.traces.get(booking.trace_id, [])

        report = json.dumps({
            "image": CLASSIC_OTA_IMAGE, "collector_image": COLLECTOR_IMAGE,
            "agent_jar_sha256": agent_sha256, "session_id": journey.session_id,
            "trace_ids": {step.name: step.trace_id for step in journey.steps},
            "order_create": [
                {"span_id": span.get("span_id"), "protocol": span.get("attributes", {}).get("network.protocol.version")}
                for span in booking_trace if span_path(span) == ORDER_CREATE
            ],
            "errors": checked.errors,
        })
        reports = CACHE_DIR / "session-verification"
        reports.mkdir(parents=True, exist_ok=True)
        (reports / f"{journey.session_id}.json").write_text(report + "\n", encoding="utf-8")
        print(report)
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
