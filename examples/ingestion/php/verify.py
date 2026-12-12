"""Verify the PHP Slim travel session with an external capture bundle."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from keyless_rest_capture import check_keyless_classic_spans, run_example
from travel_evidence import span_path
from travel_journey import ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE


def check_php_spans(journey, session_spans, traces):
    errors = check_keyless_classic_spans(journey, session_spans, traces)
    for step in journey.steps:
        trace = traces.get(step.trace_id, ())
        php_spans = [span for span in trace if span.get("service_name") == REST_SERVICE]
        servers = [
            span for span in php_spans
            if span.get("span_kind") == "SERVER" and span_path(span) == step.route
        ]
        if len(servers) != 1:
            continue

        server = servers[0]
        actions = [
            span for span in php_spans
            if span.get("span_kind") == "INTERNAL" and span.get("parent_span_id") == server["span_id"]
        ]
        if len(actions) != 1:
            errors.append(f"{step.name}: expected one Slim route action under the SERVER span")
            continue

        if step.route == PAY:
            action = actions[0]
            for child in php_spans:
                if span_path(child) in (PAYMENT_AUTH, ISSUE) and child.get("parent_span_id") != action["span_id"]:
                    errors.append(f"{span_path(child)} is missing the Slim payment action parent")
    return errors


if __name__ == "__main__":
    raise SystemExit(run_example(__doc__, "php", check_php_spans))
