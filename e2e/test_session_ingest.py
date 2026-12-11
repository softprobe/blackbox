"""E2E suite for Blackbox workload trigger and TheLake session span correlation."""

from __future__ import annotations

import time

import pytest

from clients import TheLakeClient
from runtime import CAPTURE_ENVIRONMENT
from invariants import verify_capture_session_spans, verify_trace_detail_payload

pytestmark = pytest.mark.e2e


def test_session_ingest_correlates_spans_in_thelake(
    captured_session,
    thelake_client: TheLakeClient,
) -> None:
    """Verify browser, OBI, HTTP body capture, and rrweb recording spans correlate in TheLake."""
    sid = captured_session.session_id
    spans = thelake_client.poll_session_spans(
        sid,
        predicate=lambda items: (
            not verify_capture_session_spans(
                items, sid, trace_id=captured_session.trace_id
            )
            and any(s.get("service_name") == "travel-ota" for s in items)
        ),
    )
    errors = verify_capture_session_spans(
        spans, sid, trace_id=captured_session.trace_id
    )
    assert errors == [], f"Session span invariant failures: {errors}"
    has_recording = any(s.get("name") == "softprobe.web.recording" for s in spans)
    if not has_recording:
        recording = thelake_client.get_session_recording(sid)
        has_recording = bool(recording.get("batches") or recording.get("events"))
    assert has_recording, (
        "Expected softprobe.web.recording span or recording payload for rrweb replay"
    )

    trace_ids = thelake_client.get_session_traces(sid)
    assert trace_ids, f"Expected at least one trace_id for session {sid}"

    target_trace = captured_session.trace_id or trace_ids[0]
    detail_spans: list[dict] = []
    detail_errors: list[str] = ["Trace detail not polled"]
    deadline = time.monotonic() + 60.0
    while True:
        detail = thelake_client.get_trace_details(target_trace)
        detail_spans = detail.get("spans") or []
        detail_errors = verify_trace_detail_payload(detail_spans, sid)
        if not detail_errors or time.monotonic() >= deadline:
            break
        time.sleep(0.75)

    backend_spans = [
        span for span in detail_spans
        if span.get("service_name") == "travel-ota"
    ]
    assert backend_spans, "Expected persisted OBI spans with service.name=travel-ota"
    assert all(
        (span.get("resource_attributes") or {}).get("deployment.environment.name")
        == CAPTURE_ENVIRONMENT
        for span in backend_spans
    ), (
        "Expected persisted OBI spans to carry "
        f"deployment.environment.name={CAPTURE_ENVIRONMENT}"
    )
    assert detail_errors == [], f"Trace detail invariant failures: {detail_errors}"
