"""Verify the live browser journey against committed Blackbox session evidence."""

from __future__ import annotations

import json
from dataclasses import asdict
from functools import partial

import pytest

from clients import TheLakeClient
from runtime import CACHE_DIR, BrowserSetup, LiveCaptureHandle
from travel_journey import CLASSIC_OTA_IMAGE
from verify_session import check_classic_spans, check_committed_session

pytestmark = pytest.mark.e2e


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
    checked = check_committed_session(
        thelake_client, sid, journey.from_iso, journey.to_iso,
        partial(check_classic_spans, journey),
    )
    if browser_setup == "module" and journey.otlp_order_export_statuses != (200, 200):
        checked.errors.append("Blackbox did not accept both copies of the browser order lookup packet")
    report = json.dumps({
        "image": CLASSIC_OTA_IMAGE,
        "flavor": "classic",
        "journey": asdict(journey),
        "browser_setup": browser_setup,
        "sdk_version": live_capture_runtime.web_record_assets.version,
        "sdk_source": live_capture_runtime.web_record_assets.source,
        "storage_mode": storage_mode,
        "session_id": sid,
        "from": journey.from_iso,
        "to": journey.to_iso,
        "trace_ids": {step.name: step.trace_id for step in journey.steps},
        "errors": checked.errors,
    })
    reports = CACHE_DIR / "session-verification"
    reports.mkdir(parents=True, exist_ok=True)
    (reports / f"{sid}.json").write_text(report + "\n", encoding="utf-8")
    print(report)
    assert checked.errors == [], f"Session {sid} evidence failures:\n" + "\n".join(checked.errors)
