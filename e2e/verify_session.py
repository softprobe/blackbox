"""Verify the committed spans and replay of a demo-ota v3.0.0 session."""

from __future__ import annotations

import argparse
import json
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

import httpx

from clients import TheLakeClient, extract_spans_payload
from travel_evidence import verify_agent_session, verify_travel_session, verify_user_actions
from travel_journey import BrowserJourneyResult, JourneyStep

Spans = list[dict[str, Any]]
Traces = dict[str, Spans]


@dataclass
class SessionCheck:
    traces: Traces
    errors: list[str]


def check_committed_session(
    client: TheLakeClient,
    session_id: str,
    from_iso: str,
    to_iso: str,
    verify_spans: Callable[[Spans, Traces], list[str]],
    *,
    timeout: float = 90,
    expect_recording: bool = True,
) -> SessionCheck:
    """Run flavor assertions on each observation until spans and replay are available."""
    window = {"from_iso": from_iso, "to_iso": to_iso}
    deadline = time.monotonic() + timeout
    while True:
        spans = client.search_session_spans(session_id, **window)
        trace_ids = sorted({
            span["trace_id"] for span in spans
            if span.get("trace_id") and span.get("name") != "softprobe.web.recording"
        })
        traces = {}
        errors = []
        for trace_id in trace_ids:
            try:
                traces[trace_id] = extract_spans_payload(client.get_trace_details(trace_id, **window))
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code != 404:
                    raise
                errors.append(f"Trace {trace_id} is not yet available")
        errors.extend(verify_spans(spans, traces))
        if not errors:
            try:
                recording = client.get_session_recording(session_id, **window)
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code != 404:
                    raise
                recording = {}
            if bool(recording.get("batches") or recording.get("events")) == expect_recording:
                return SessionCheck(traces, [])
            errors.append("No committed browser recording" if expect_recording else "Unexpected browser recording")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return SessionCheck(traces, errors)
        time.sleep(min(0.75, remaining))


def check_classic_spans(journey: BrowserJourneyResult, spans: Spans, traces: Traces) -> list[str]:
    errors = verify_travel_session(journey, spans, traces)
    if not errors:
        errors.extend(verify_user_actions(journey, [span for trace in traces.values() for span in trace]))
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Blackbox query HTTP base URL")
    parser.add_argument(
        "--flavor", required=True,
        choices=("classic", "vercel-ai", "langgraph-js", "langgraph-py", "google-adk-py"),
    )
    parser.add_argument("--image", help="Artifact and digest used for the run")
    parser.add_argument("--journey-file", type=Path, help="Classic capture report from the demo browser driver")
    parser.add_argument("--session-id")
    parser.add_argument("--from", dest="from_iso")
    parser.add_argument("--to", dest="to_iso")
    parser.add_argument("--booking-id")
    parser.add_argument("--confirmation")
    parser.add_argument("--from-airport")
    parser.add_argument("--to-airport")
    parser.add_argument("--expect-reasoning", action="store_true")
    parser.add_argument(
        "--expect-reasoning-span", action="store_true",
        help="Require a dedicated Vercel reasoning span under its generating model",
    )
    args = parser.parse_args()
    if args.expect_reasoning_span and args.flavor != "vercel-ai":
        parser.error("--expect-reasoning-span requires --flavor vercel-ai")

    if args.flavor == "classic":
        if args.journey_file is None:
            parser.error("The classic flavor requires --journey-file")
        report = json.loads(args.journey_file.read_text())
        observed = report["journey"]
        journey = BrowserJourneyResult(
            observed["session_id"], tuple(JourneyStep(**step) for step in observed["steps"]),
            observed["from_iso"], observed["to_iso"],
        )
        session_id, from_iso, to_iso = journey.session_id, journey.from_iso, journey.to_iso
        image = args.image or report["image"]
        verify_spans = partial(check_classic_spans, journey)
    else:
        required = {
            "--session-id": args.session_id, "--from": args.from_iso, "--to": args.to_iso,
            "--booking-id": args.booking_id, "--confirmation": args.confirmation,
            "--from-airport": args.from_airport, "--to-airport": args.to_airport,
        }
        missing = [flag for flag, value in required.items() if not value]
        if missing:
            parser.error(f"{args.flavor} requires {', '.join(missing)}")
        session_id, from_iso, to_iso = args.session_id, args.from_iso, args.to_iso
        image = args.image
        verify_spans = partial(
            verify_agent_session,
            session_id=session_id,
            booking_id=args.booking_id,
            confirmation=args.confirmation,
            from_airport=args.from_airport,
            to_airport=args.to_airport,
            expect_reasoning=args.expect_reasoning,
            expect_reasoning_span=args.expect_reasoning_span,
        )

    client = TheLakeClient(args.url, os.environ.get("BLACKBOX_API_KEY", ""))
    try:
        checked = check_committed_session(client, session_id, from_iso, to_iso, verify_spans)
    finally:
        client.close()
    print(json.dumps({
        "image": image, "flavor": args.flavor, "session_id": session_id,
        "from": from_iso, "to": to_iso, "trace_ids": list(checked.traces),
        "expect_reasoning": args.expect_reasoning, "expect_reasoning_span": args.expect_reasoning_span,
        "errors": checked.errors,
    }))
    return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
