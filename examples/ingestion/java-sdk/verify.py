"""Verify a stored browser and Java SDK session on the unchanged classic Travel OTA."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from keyless_rest_capture import check_keyless_classic_spans, run_example
from travel_evidence import span_path
from travel_journey import ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE

SDK_RESOURCE = {
    "telemetry.sdk.name": "opentelemetry",
    "telemetry.sdk.language": "java",
    "telemetry.sdk.version": "1.69.0",
}


def check_java_sdk_spans(journey, spans, traces):
    errors = check_keyless_classic_spans(journey, spans, traces)
    for step in journey.steps:
        backend = [span for span in traces.get(step.trace_id, ()) if span.get("service_name") == REST_SERVICE]
        for span in backend:
            attrs = span.get("attributes") or {}
            if not SDK_RESOURCE.items() <= (span.get("resource_attributes") or {}).items():
                errors.append(f"{span['span_id']}: expected programmatic Java OpenTelemetry SDK attributes")
            if any(key.startswith("gen_ai.") for key in attrs):
                errors.append(f"{span['span_id']}: unexpected GenAI attributes on the REST tier")
        if step.route == PAY:
            servers = [span for span in backend if span.get("span_kind") == "SERVER" and span_path(span) == step.route]
            if len(servers) == 1:
                for child in backend:
                    if span_path(child) in (PAYMENT_AUTH, ISSUE) and child.get("parent_span_id") != servers[0]["span_id"]:
                        errors.append(f"{span_path(child)} is missing the Java payment parent")
    return errors


if __name__ == "__main__":
    raise SystemExit(run_example(__doc__, "java-sdk", check_java_sdk_spans))
