"""Verify the Erlang or Elixir OpenTelemetry SDK on the same Travel OTA backend."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from keyless_rest_capture import check_keyless_classic_spans, run_example
from travel_evidence import span_path
from travel_journey import ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE


def check_beam_spans(journey, session_spans, traces):
    errors = check_keyless_classic_spans(journey, session_spans, traces)
    for step in journey.steps:
        backend = [
            span for span in traces.get(step.trace_id, ())
            if span.get("service_name") == REST_SERVICE
        ]
        servers = [
            span for span in backend
            if span.get("span_kind") == "SERVER" and span_path(span) == step.route
        ]
        if step.route == PAY and len(servers) == 1:
            for child in backend:
                if span_path(child) in (PAYMENT_AUTH, ISSUE) and child.get("parent_span_id") != servers[0]["span_id"]:
                    errors.append(f"{span_path(child)} is missing the BEAM payment parent")
    return errors


if __name__ == "__main__":
    raise SystemExit(run_example(__doc__, "beam", check_beam_spans, bearer_separator=" "))
