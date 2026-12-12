"""Verify the live browser journey against committed Blackbox session evidence."""

from __future__ import annotations

import json
import time
from typing import Any

import pytest

from clients import TheLakeClient, extract_spans_payload
from runtime import CACHE_DIR, BrowserSetup, LiveCaptureHandle
from travel_evidence import verify_travel_session
from travel_journey import BROWSER_SERVICE, CLASSIC_OTA_IMAGE, BrowserJourneyResult

pytestmark = pytest.mark.e2e


def _verify_user_actions(journey: BrowserJourneyResult, spans: list[dict[str, Any]]) -> list[str]:
    linked_calls = set()
    payment_inputs = []
    for span in spans:
        if span.get("name") != "softprobe.ui.action" or span.get("service_name") != BROWSER_SERVICE:
            continue
        body = (span.get("attributes") or {}).get("sp.ui.action.payload")
        if not isinstance(body, str):
            continue
        action = json.loads(body)
        verb = action["verb"]
        if verb["name"] == "click":
            linked_calls.update((link["traceId"], link.get("spanId")) for link in action["causedTraces"])
        elif verb["name"] == "fill" and action["startPath"] == "/payment.html":
            payment_inputs.append(verb["value"]["kind"])
    errors = [
        f"{step.name} trace={step.trace_id}: no browser click linked to {step.browser_span_id}"
        for step in journey.steps if (step.trace_id, step.browser_span_id) not in linked_calls
    ]
    if not payment_inputs or "literal" in payment_inputs:
        errors.append("Expected masked payment inputs in browser actions")
    return errors


@pytest.mark.parametrize("browser_setup", ("module", "html"))
def test_session_ingest_correlates_spans_in_thelake(
    capture_classic_journey,
    live_capture_runtime: LiveCaptureHandle,
    thelake_client: TheLakeClient,
    browser_setup: BrowserSetup,
    storage_mode: str,
) -> None:
    journey = capture_classic_journey(browser_setup)
    sid = journey.session_id
    trace_ids = {step.trace_id for step in journey.steps}
    deadline = time.monotonic() + 90.0
    errors = ["No committed data"]
    action_spans: dict[str, list[dict[str, Any]]] = {}
    while time.monotonic() < deadline:
        spans = thelake_client.search_session_spans(sid, from_iso=journey.from_iso, to_iso=journey.to_iso)
        observed = {span.get("trace_id") for span in spans}
        traces = {
            trace_id: extract_spans_payload(thelake_client.get_trace_details(
                trace_id, from_iso=journey.from_iso, to_iso=journey.to_iso,
            ))
            for trace_id in sorted(trace_ids & observed)
        }
        errors = verify_travel_session(journey, spans, traces)
        if not errors:
            action_traces = {span["trace_id"] for span in spans if span.get("name") == "softprobe.ui.action"}
            for trace_id in action_traces - action_spans.keys():
                action_spans[trace_id] = extract_spans_payload(thelake_client.get_trace_details(
                    trace_id, from_iso=journey.from_iso, to_iso=journey.to_iso,
                ))
            errors = _verify_user_actions(journey, [span for entries in action_spans.values() for span in entries])
        if not errors:
            recording = thelake_client.get_session_recording(sid, from_iso=journey.from_iso, to_iso=journey.to_iso)
            if recording.get("batches") or recording.get("events"):
                break
            errors = ["No committed browser recording"]
        time.sleep(0.75)
    report = json.dumps({
        "image": CLASSIC_OTA_IMAGE,
        "browser_setup": browser_setup,
        "sdk_version": live_capture_runtime.web_record_assets.version,
        "sdk_source": live_capture_runtime.web_record_assets.source,
        "storage_mode": storage_mode,
        "session_id": sid,
        "from": journey.from_iso,
        "to": journey.to_iso,
        "trace_ids": {step.name: step.trace_id for step in journey.steps},
        "errors": errors,
    })
    reports = CACHE_DIR / "session-verification"
    reports.mkdir(parents=True, exist_ok=True)
    (reports / f"{sid}.json").write_text(report + "\n", encoding="utf-8")
    print(report)
    assert errors == [], f"Session {sid} evidence failures:\n" + "\n".join(errors)
