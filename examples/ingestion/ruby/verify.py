"""Verify the Ruby Rack travel session with an external capture bundle."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from keyless_rest_capture import check_keyless_classic_spans, run_example
from travel_evidence import span_path
from travel_journey import ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE


def check_ruby_spans(journey, session_spans, traces):
    errors = check_keyless_classic_spans(journey, session_spans, traces)
    for step in journey.steps:
        if step.route != PAY:
            continue
        trace = traces.get(step.trace_id, ())
        for server in trace:
            if server.get("service_name") == REST_SERVICE and server.get("span_kind") == "SERVER" and span_path(server) == PAY:
                for child in trace:
                    if span_path(child) in (PAYMENT_AUTH, ISSUE) and child.get("parent_span_id") != server["span_id"]:
                        errors.append(f"{span_path(child)} is missing the Ruby payment parent")
    return errors


if __name__ == "__main__":
    raise SystemExit(run_example(__doc__, "ruby", check_ruby_spans))
