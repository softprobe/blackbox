"""Verify a committed travel session captured with the OpenTelemetry Java agent."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from collections import Counter
from contextlib import ExitStack, closing
from pathlib import Path

from clients import TheLakeClient
from invariants import _status_of
from local_stack import (
    _docker, _published_url, _start_container, ensure_blackbox_image, provision_workspace,
    start_local_blackbox_stack,
)
from runtime import CACHE_DIR, prepare_web_record_bundle, run_browser_journey, wait_for_http_ready
from travel_evidence import NOISE_PATHS, _check_payload, _is_descendant, span_path, verify_user_actions
from travel_journey import BROWSER_SERVICE, ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE, JourneyStep
from verify_session import Spans, Traces, check_committed_session


def verify_operation(step: JourneyStep, session_id: str, trace: list[dict]) -> dict:
    by_id = {span["span_id"]: span for span in trace}
    browser = by_id.get(step.browser_span_id, {})
    java = [span for span in trace if span.get("service_name") == REST_SERVICE
            and span.get("span_kind") == "SERVER" and span_path(span) == step.route]
    payloads = [span for span in trace if span.get("name") == "softprobe.http.body.capture"
                and span.get("parent_span_id") == step.browser_span_id]
    errors = [] if len(by_id) == len(trace) else ["Duplicate span IDs in the committed trace"]
    if (browser.get("service_name") != BROWSER_SERVICE or browser.get("span_kind") != "CLIENT"
            or browser.get("session_id") != session_id or _status_of(browser) != step.status):
        errors.append("Missing browser CLIENT span with the observed status and session")
    if len(payloads) != 1:
        errors.append(f"Expected one browser body span, got {len(payloads)}")
    else:
        request = step.request_fields
        if step.route == PAY:
            request = {**request, "paymentDetails": {"cardNumber": "[REDACTED]", "cvv": "[REDACTED]"}}
        errors.extend(_check_payload(payloads[0], step.name, request, step.response_fields))
    if len(java) != 1:
        errors.append(f"Expected one Java SERVER span, got {len(java)}")
    else:
        server = java[0]
        if (server.get("session_id") != session_id or _status_of(server) != step.status
                or not _is_descendant(server, step.browser_span_id, by_id)):
            errors.append("Java SERVER span differs from the browser trace, status or session")
        if step.route == PAY:
            outbound = Counter(span_path(span) for span in trace if span.get("span_kind") == "CLIENT"
                               and _is_descendant(span, server["span_id"], by_id)
                               and 200 <= (_status_of(span) or 0) < 300)
            if any(outbound[route] != 1 for route in (PAYMENT_AUTH, ISSUE)):
                errors.append("Expected one Java payment authorization and one ticket issuance call")
    return {"operation": step.name, "trace_id": step.trace_id,
            "browser_span_id": step.browser_span_id,
            "java_span_id": java[0]["span_id"] if len(java) == 1 else None, "errors": errors}


def verify_journey(
    demo_url: str, query_url: str, traces_endpoint: str, ingestion_key: str, image: str | None,
    agent_jar_sha256: str | None = None,
) -> int:
    wait_for_http_ready(demo_url)
    trip = run_browser_journey(demo_url, traces_endpoint=traces_endpoint,
                              agent_api_key=ingestion_key,
                              web_record_bundle=prepare_web_record_bundle(CACHE_DIR / "web-record"))

    def operations(traces: Traces) -> list[dict]:
        return [verify_operation(step, trip.session_id, traces.get(step.trace_id, [])) for step in trip.steps]

    def verify_spans(session_spans: Spans, traces: Traces) -> list[str]:
        errors = [
            f"Unexpected background span {span.get('span_id')} on {path}"
            for span in session_spans
            if span.get("span_kind") in {"CLIENT", "SERVER"} and (
                (path := span_path(span)) in NOISE_PATHS or path.startswith("/static/")
            )
        ]
        errors.extend(verify_user_actions(trip, [span for trace in traces.values() for span in trace]))
        errors.extend(f"{step['operation']}: {error}" for step in operations(traces) for error in step["errors"])
        return errors

    with closing(TheLakeClient(query_url, "")) as query:
        checked = check_committed_session(query, trip.session_id, trip.from_iso, trip.to_iso, verify_spans)
        recording = query.get_session_recording(trip.session_id, from_iso=trip.from_iso, to_iso=trip.to_iso)
    has_recording = bool(recording.get("batches") or recording.get("events"))

    print(json.dumps({"image": image, "agent_jar_sha256": agent_jar_sha256,
                      "session_id": trip.session_id, "from": trip.from_iso, "to": trip.to_iso,
                      "recording": has_recording, "operations": operations(checked.traces),
                      "errors": checked.errors}, indent=2))
    return int(bool(checked.errors))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    demo = parser.add_mutually_exclusive_group(required=True)
    demo.add_argument("--demo-url", help="Use an existing Travel OTA app with the official Java agent")
    demo.add_argument("--demo-image", help="Start a Travel OTA JVM image and attach the official Java agent")
    parser.add_argument("--query-url", help="Disposable Blackbox in local authentication mode")
    parser.add_argument("--traces-endpoint")
    args = parser.parse_args()
    if args.demo_url:
        if not args.query_url or not args.traces_endpoint:
            parser.error("--demo-url requires --query-url and --traces-endpoint")
        _, _, ingestion_key = provision_workspace(explorer_url=args.query_url)
        return verify_journey(args.demo_url, args.query_url, args.traces_endpoint, ingestion_key, None)
    if args.query_url or args.traces_endpoint:
        parser.error("--demo-image starts Blackbox and configures the endpoints")
    agent_jar = Path(os.environ.get("E2E_OTEL_JAVA_AGENT_JAR", "")).resolve()
    if not agent_jar.is_file():
        parser.error("Set E2E_OTEL_JAVA_AGENT_JAR to the official OpenTelemetry Java agent JAR")

    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=ensure_blackbox_image())
        cleanup.callback(stack.stop)
        demo_container = f"{stack.network}-otel-java"
        cleanup.callback(_docker, "rm", "-fv", demo_container, check=False, timeout=30)
        env = {
            "APP_JAVA_OPTS": "-javaagent:/opt/javaagent.jar",
            "OTEL_SERVICE_NAME": REST_SERVICE,
            "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": stack.obi_traces_endpoint,
            "OTEL_EXPORTER_OTLP_HEADERS": f"Authorization=Bearer%20{stack.agent_api_key}",
            "OTEL_INSTRUMENTATION_HTTP_SERVER_CAPTURE_REQUEST_HEADERS": "baggage",
            "OTEL_METRICS_EXPORTER": "none",
            "OTEL_LOGS_EXPORTER": "none",
        }
        _start_container(
            demo_container, "--network", stack.network, "-p", "127.0.0.1::8080",
            "-v", f"{agent_jar}:/opt/javaagent.jar:ro",
            *(arg for key in env for arg in ("-e", key)),
            args.demo_image, env={**os.environ, **env}, timeout=120,
        )
        return verify_journey(
            _published_url(demo_container, 8080), stack.explorer_url,
            f"{stack.direct_thelake_url}/v1/traces", stack.agent_api_key, args.demo_image,
            agent_jar_sha256=hashlib.sha256(agent_jar.read_bytes()).hexdigest(),
        )


if __name__ == "__main__":
    raise SystemExit(main())
