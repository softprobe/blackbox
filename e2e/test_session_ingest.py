"""Verify the live browser journey against committed Blackbox session evidence."""

from __future__ import annotations

import json
import time

import pytest

from clients import TheLakeClient, extract_spans_payload
from runtime import CACHE_DIR
from travel_evidence import verify_travel_session
from travel_journey import CLASSIC_OTA_IMAGE

pytestmark = pytest.mark.e2e


def test_session_ingest_correlates_spans_in_thelake(
    captured_session,
    thelake_client: TheLakeClient,
) -> None:
    journey = captured_session
    sid = journey.session_id
    trace_ids = {step.trace_id for step in journey.steps}
    deadline = time.monotonic() + 90.0
    errors = ["No committed data"]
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
            recording = thelake_client.get_session_recording(sid, from_iso=journey.from_iso, to_iso=journey.to_iso)
            if recording.get("batches") or recording.get("events"):
                break
            errors = ["No committed browser recording"]
        time.sleep(0.75)
    report = json.dumps({
        "image": CLASSIC_OTA_IMAGE,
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
