"""Verify real Swift OpenTelemetry and Java spans for a complete Travel OTA trip."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from contextlib import ExitStack, closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from clients import TheLakeClient
from local_stack import _docker, _published_url, _start_container, start_local_blackbox_stack
from runtime import wait_for_http_ready
from travel_evidence import span_path, verify_travel_session
from travel_journey import DOCUMENT_NUMBER, REST_SERVICE, BrowserJourneyResult, JourneyStep
from verify_java_http2 import COLLECTOR_CONFIG, wait_for_java_capture
from verify_otel_browser import BROWSER_COLLECTOR_CONFIG, start_collector
from verify_session import check_committed_session

CLASSIC_IMAGE = (
    "docker.io/softprobe/demo-ota:v3.0.0-rc.4-classic"
    "@sha256:e9a5886eb20f1ad5a3bbfc30ce32941e39a0303d1462725b24f485db99bd633d"
)
CLIENT_SERVICE = "travel-ota-swift"
UNAPPROVED_VALUES = (DOCUMENT_NUMBER, "4111111111111111", "traveler@example.invalid", "San Francisco")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blackbox-image", required=True)
    parser.add_argument("--client-image", required=True)
    args = parser.parse_args()
    agent_jar = Path(os.environ.get("E2E_AGENT_JAR", "")).resolve()
    if not agent_jar.is_file():
        parser.error("Set E2E_AGENT_JAR to the Java capture agent with standard OTLP/JSON IDs")
    with agent_jar.open("rb") as artifact:
        agent_sha256 = hashlib.file_digest(artifact, "sha256").hexdigest()

    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=args.blackbox_image)
        cleanup.callback(stack.stop)
        java_collector = f"{stack.network}-java-collector"
        start_collector(cleanup, stack.network, java_collector, COLLECTOR_CONFIG, {
            "INGESTION_KEY": stack.agent_api_key,
            "BLACKBOX_TRACES_ENDPOINT": stack.obi_traces_endpoint,
        })
        swift_collector = f"{stack.network}-swift-collector"
        start_collector(cleanup, stack.network, swift_collector, BROWSER_COLLECTOR_CONFIG, {
            "INGESTION_KEY": stack.agent_api_key,
            "OTEL_EXPORTER_OTLP_ENDPOINT": stack.obi_traces_endpoint.removesuffix("/v1/traces"),
        })
        demo = f"{stack.network}-swift-demo"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=30)
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            "-v", f"{agent_jar}:/opt/sp-agent.jar:ro",
            "-e", "JAVA_TOOL_OPTIONS", "-e", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            CLASSIC_IMAGE,
            env={**os.environ,
                 "JAVA_TOOL_OPTIONS": "-javaagent:/opt/sp-agent.jar=sp.disable.replay=true "
                     f"-Dsp.app.id=travel-ota -Dsp.api.url=http://{java_collector}:4318 -Dsp.log.console=true",
                 "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json"},
            timeout=120,
        )
        app = _published_url(demo, 8080)
        wait_for_http_ready(app)
        wait_for_java_capture(app, demo)
        result = _docker(
            "run", "--rm", "--network", stack.network, args.client_image,
            f"http://{demo}:8080", f"http://{swift_collector}:4318/v1/traces", timeout=180,
        )
        observed = json.loads(result.stdout.strip().splitlines()[-1])
        journey = BrowserJourneyResult(
            observed["session_id"], tuple(JourneyStep(**step) for step in observed["steps"]),
            observed["from_iso"], observed["to_iso"],
        )

        def verify_spans(session_spans, traces):
            errors = verify_travel_session(
                journey, session_spans, traces, browser_payload_on_client=True, client_service=CLIENT_SERVICE,
            )
            swift_spans = [span for span in session_spans if span.get("service_name") == CLIENT_SERVICE]
            if len(swift_spans) != len(journey.steps):
                errors.append("Expected exactly one Swift CLIENT span for each business request")
            for step in journey.steps:
                for span in traces.get(step.trace_id, []):
                    if (
                        span.get("service_name") == REST_SERVICE
                        and span.get("span_kind") == "SERVER"
                        and span_path(span) == step.route
                        and span.get("parent_span_id") != step.browser_span_id
                    ):
                        errors.append(f"{step.name}: Java SERVER span lacks its exact Swift CLIENT parent")
                    if span.get("service_name") == CLIENT_SERVICE:
                        serialized = json.dumps(
                            {"attributes": span.get("attributes", {}), "events": span.get("events", [])}
                        )
                        if any(value in serialized for value in UNAPPROVED_VALUES):
                            errors.append(f"{step.name}: Swift CLIENT span retained an unapproved value")
            return errors

        with closing(TheLakeClient(stack.direct_thelake_url, "")) as client:
            checked = check_committed_session(
                client, journey.session_id, journey.from_iso, journey.to_iso, verify_spans, expect_recording=False,
            )
        print(json.dumps({
            "demo_image": CLASSIC_IMAGE, "client_image": args.client_image,
            "agent_jar_sha256": agent_sha256, "session_id": journey.session_id,
            "from": journey.from_iso, "to": journey.to_iso,
            "traces": {step.name: step.trace_id for step in journey.steps}, "errors": checked.errors,
        }, indent=2))
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
