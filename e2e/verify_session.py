"""Verify a stored v3.0.0 agent journey using outcomes observed in the demo."""

from __future__ import annotations

import argparse
import json
import os

from clients import TheLakeClient, extract_spans_payload
from travel_evidence import verify_agent_session


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Blackbox query HTTP base URL")
    parser.add_argument("--flavor", required=True, choices=("vercel-ai", "langgraph-py", "google-adk-py"))
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--from", dest="from_iso", required=True)
    parser.add_argument("--to", dest="to_iso", required=True)
    parser.add_argument("--booking-id", required=True)
    parser.add_argument("--confirmation", required=True)
    parser.add_argument("--from-airport", required=True)
    parser.add_argument("--to-airport", required=True)
    parser.add_argument("--expect-reasoning", action="store_true")
    args = parser.parse_args()

    client = TheLakeClient(args.url, os.environ.get("BLACKBOX_API_KEY", ""))
    try:
        window = {"from_iso": args.from_iso, "to_iso": args.to_iso}
        spans = client.search_session_spans(args.session_id, **window)
        # Replay batches can appear in span search with their own IDs. They
        # are retrieved from the recording endpoint, not trace detail.
        trace_ids = sorted({
            span["trace_id"] for span in spans
            if span.get("trace_id") and span.get("name") != "softprobe.web.recording"
        })
        traces = {
            tid: extract_spans_payload(client.get_trace_details(tid, **window))
            for tid in trace_ids
        }
        errors = verify_agent_session(
            spans,
            traces,
            session_id=args.session_id,
            booking_id=args.booking_id,
            confirmation=args.confirmation,
            from_airport=args.from_airport,
            to_airport=args.to_airport,
            expect_reasoning=args.expect_reasoning,
        )
        if not errors:
            recording = client.get_session_recording(args.session_id, **window)
            if not (recording.get("batches") or recording.get("events")):
                errors.append("No committed browser recording")
    finally:
        client.close()
    print(json.dumps({
        "flavor": args.flavor, "session_id": args.session_id,
        "trace_ids": trace_ids, "errors": errors,
    }))
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
