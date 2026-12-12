"""Verify a committed Travel OTA session from the regular Kotlin OpenTelemetry SDK."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path

from clients import TheLakeClient
from local_stack import _docker, _published_url, _start_container, ensure_blackbox_image, start_local_blackbox_stack
from runtime import CACHE_DIR, prepare_web_record_bundle, record_startup_failure, run_browser_journey, wait_for_http_ready
from travel_evidence import _body, _contains_object, span_path
from travel_journey import BOOK, DOCUMENT_NUMBER, ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE
from verify_session import Spans, Traces, check_classic_spans, check_committed_session

PROJECT = Path(__file__).resolve().parents[1] / "examples/ingestion/kotlin-sdk"
DEMO_IMAGE = (
    "docker.io/softprobe/demo-ota:v3.0.0-rc.5-classic-kotlin"
    "@sha256:8c79ce6f88574c3bd763053bd22c22726cff8e1792a63718bd4c28599c340eb9"
)
SDK_RESOURCE = {
    "telemetry.sdk.name": "opentelemetry",
    "telemetry.sdk.language": "kotlin",
    "telemetry.sdk.version": "0.10.0",
    "telemetry.sdk.mode": "regular",
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo-image", default=DEMO_IMAGE)
    args = parser.parse_args()
    with ExitStack() as cleanup:
        scratch = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="travel-kotlin-sdk-")))
        extension = scratch / "extension"
        shutil.copytree(PROJECT, extension, ignore=shutil.ignore_patterns("target"))
        build = subprocess.run(
            ["mvn", "-B", "package"], cwd=extension, capture_output=True, text=True, timeout=240, check=False,
        )
        if build.returncode:
            raise RuntimeError((build.stdout + build.stderr).strip())

        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=ensure_blackbox_image())
        cleanup.callback(stack.stop)
        demo = f"{stack.network}-kotlin-sdk"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=30)
        env = {
            "APP_JAVA_OPTS": (
                "-Dloader.path=/opt/kotlin-tracing/dependency,/opt/kotlin-tracing/kotlin-sdk-tracing-1.0.0.jar "
                "-Dcontext.initializer.classes=com.example.travel.TravelTelemetry "
                "-cp /app.jar org.springframework.boot.loader.launch.PropertiesLauncher"
            ),
            "OTEL_EXPORTER_OTLP_ENDPOINT": stack.obi_traces_endpoint.removesuffix("/v1/traces"),
            "INGESTION_KEY": stack.agent_api_key,
        }
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            "-v", f"{extension / 'target'}:/opt/kotlin-tracing:ro",
            *(arg for key in env for arg in ("-e", key)),
            args.demo_image, env={**os.environ, **env}, timeout=120,
        )
        app = _published_url(demo, 8080)
        try:
            wait_for_http_ready(app)
        except TimeoutError as exc:
            log = _docker("logs", "--tail", "100", demo, check=False)
            raise RuntimeError(record_startup_failure(demo, log.stdout + log.stderr, stack.agent_api_key)) from exc
        trip = run_browser_journey(
            app, traces_endpoint=f"{stack.direct_thelake_url}/v1/traces",
            agent_api_key=stack.agent_api_key, web_record_bundle=prepare_web_record_bundle(CACHE_DIR / "web-record"),
        )

        def verify_spans(spans: Spans, traces: Traces) -> list[str]:
            errors = check_classic_spans(trip, spans, traces)
            for step in trip.steps:
                if step.route not in {BOOK, PAY}:
                    continue
                expected = {"documentNumber": "[REDACTED]"} if step.route == BOOK else {
                    "cardNumber": "[REDACTED]", "cvv": "[REDACTED]"
                }
                server = next(
                    (span for span in traces.get(step.trace_id, [])
                     if span.get("service_name") == REST_SERVICE and span.get("span_kind") == "SERVER"
                     and span_path(span) == step.route), None,
                )
                if not server or not _contains_object(_body(server, "request"), expected):
                    errors.append(f"{step.name}: missing Kotlin request masking evidence")
            for trace in traces.values():
                for span in trace:
                    if span.get("service_name") != REST_SERVICE:
                        continue
                    attrs = span.get("attributes") or {}
                    resource = span.get("resource_attributes") or {}
                    span_id = span["span_id"]
                    if not SDK_RESOURCE.items() <= resource.items():
                        errors.append(f"{span_id}: expected a regular Kotlin SDK span")
                    if DOCUMENT_NUMBER in json.dumps(attrs):
                        errors.append(f"{span_id}: found an unmasked document number")
                    if any(key.startswith("gen_ai.") for key in attrs):
                        errors.append(f"{span_id}: found unexpected GenAI attributes on the REST service")
            return errors

        with closing(TheLakeClient(stack.direct_thelake_url, "")) as query:
            checked = check_committed_session(query, trip.session_id, trip.from_iso, trip.to_iso, verify_spans)
        print(json.dumps({
            "image": args.demo_image, "session_id": trip.session_id, "from": trip.from_iso, "to": trip.to_iso,
            "sdk": SDK_RESOURCE,
            "trace_ids": {step.name: step.trace_id for step in trip.steps},
            "outcomes": [
                {"path": span_path(span), "span_id": span["span_id"], "parent_span_id": span["parent_span_id"]}
                for step in trip.steps if step.route == PAY for span in checked.traces.get(step.trace_id, [])
                if span_path(span) in {PAYMENT_AUTH, ISSUE}
            ],
            "errors": checked.errors,
        }))
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
