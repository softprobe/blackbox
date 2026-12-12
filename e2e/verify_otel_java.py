"""Verify a committed travel session captured with the OpenTelemetry Java agent."""

from __future__ import annotations

import argparse
import json
import time
from contextlib import closing

from clients import TheLakeClient, extract_spans_payload
from invariants import _status_of
from local_stack import provision_workspace
from runtime import CACHE_DIR, prepare_web_record_bundle, run_browser_journey, wait_for_http_ready
from travel_evidence import _check_payload, _is_descendant, span_path
from travel_journey import BROWSER_SERVICE, ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE, JourneyStep


def verify_operation(step: JourneyStep, session_id: str, trace: list[dict]) -> dict:
    by_id = {span["span_id"]: span for span in trace}
    browser = by_id.get(step.browser_span_id, {})
    java = [span for span in trace if span.get("service_name") == REST_SERVICE
            and span.get("span_kind") == "SERVER" and span_path(span) == step.route]
    payloads = [span for span in trace if span.get("name") == "softprobe.http.body.capture"
                and span.get("parent_span_id") == step.browser_span_id]
    errors = []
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
            outbound = {span_path(span) for span in trace if span.get("span_kind") == "CLIENT"
                        and _is_descendant(span, server["span_id"], by_id)
                        and 200 <= (_status_of(span) or 0) < 300}
            if not {PAYMENT_AUTH, ISSUE} <= outbound:
                errors.append("Missing Java payment authorization or ticket issuance call")
    return {"operation": step.name, "trace_id": step.trace_id,
            "browser_span_id": step.browser_span_id,
            "java_span_id": java[0]["span_id"] if len(java) == 1 else None, "errors": errors}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo-url", required=True)
    parser.add_argument("--query-url", required=True, help="Disposable Blackbox in local authentication mode")
    parser.add_argument("--traces-endpoint", required=True)
    args = parser.parse_args()
    wait_for_http_ready(args.demo_url)
    _, _, ingestion_key = provision_workspace(explorer_url=args.query_url)
    trip = run_browser_journey(args.demo_url, traces_endpoint=args.traces_endpoint,
                              agent_api_key=ingestion_key,
                              web_record_bundle=prepare_web_record_bundle(CACHE_DIR / "web-record"))

    window = {"from_iso": trip.from_iso, "to_iso": trip.to_iso}
    deadline = time.monotonic() + 90
    with closing(TheLakeClient(args.query_url, "")) as query:
        while True:
            seen = {span["trace_id"] for span in query.search_session_spans(trip.session_id, **window)}
            operations = [
                verify_operation(step, trip.session_id,
                                 extract_spans_payload(query.get_trace_details(step.trace_id, **window))
                                 if step.trace_id in seen else [])
                for step in trip.steps
            ]
            recording = query.get_session_recording(trip.session_id, **window)
            has_recording = bool(recording.get("batches") or recording.get("events"))
            passed = has_recording and not any(step["errors"] for step in operations)
            if passed or time.monotonic() >= deadline:
                break
            time.sleep(0.75)

    print(json.dumps({"session_id": trip.session_id, "from": trip.from_iso, "to": trip.to_iso,
                      "recording": has_recording, "operations": operations}, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
