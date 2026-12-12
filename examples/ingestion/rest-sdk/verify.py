"""Drive the demo-ota travel journey through the OpenTelemetry REST SDK example."""

from __future__ import annotations

import argparse
import json
import os
import sys
from contextlib import ExitStack, closing
from functools import partial
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from clients import TheLakeClient
from local_stack import _docker, _published_url, _start_container, start_local_blackbox_stack
from runtime import CACHE_DIR, prepare_web_record_bundle, run_browser_journey, wait_for_http_ready
from travel_evidence import _body, _contains_object, span_path
from travel_journey import BOOK, DOCUMENT_NUMBER, PAY, REST_SERVICE
from verify_session import check_classic_spans, check_committed_session


def check_sdk_spans(journey, spans, traces):
    errors = check_classic_spans(journey, spans, traces)
    for step in journey.steps:
        for span in traces.get(step.trace_id, ()):
            if span.get("service_name") != REST_SERVICE:
                continue
            if any(key.startswith("gen_ai.") for key in (span.get("attributes") or {})):
                errors.append(f"{step.name} span {span['span_id']}: unexpected GenAI attributes on REST")
            if span.get("session_id") != journey.session_id:
                errors.append(f"{step.name} span {span['span_id']}: unmatched REST session ID")
            request = _body(span, "request")
            response = _body(span, "response")
            payloads = json.dumps([request, response])
            if DOCUMENT_NUMBER in payloads or "4111111111111111" in payloads:
                errors.append(f"{step.name} span {span['span_id']}: unmasked synthetic ID")
            if span.get("span_kind") != "SERVER" or span_path(span) != step.route:
                continue
            if step.route == BOOK and not _contains_object(request, {"documentNumber": "[REDACTED]"}):
                errors.append(f"{step.name} span {span['span_id']}: document number needs masking")
            if step.route == PAY and not _contains_object(request, {"cardNumber": "[REDACTED]", "cvv": "[REDACTED]"}):
                errors.append(f"{step.name} span {span['span_id']}: payment fields need masking")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blackbox-image", required=True)
    parser.add_argument("--demo-image", required=True)
    parser.add_argument("--dotnet-auto", type=Path, help="Extracted official .NET automatic instrumentation directory")
    args = parser.parse_args()
    dotnet_home = args.dotnet_auto.resolve() if args.dotnet_auto else None
    if dotnet_home and not (dotnet_home / "instrument.sh").is_file():
        parser.error("--dotnet-auto must contain the official instrument.sh")
    image_id = _docker("image", "inspect", "--format", "{{.Id}}", args.demo_image).stdout.strip()
    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=args.blackbox_image)
        cleanup.callback(stack.stop)
        demo = f"{stack.network}-rest-sdk"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=60)
        exporter = {
            "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
            "OTEL_EXPORTER_OTLP_ENDPOINT": stack.obi_traces_endpoint.removesuffix("/v1/traces"),
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": stack.obi_traces_endpoint,
            "OTEL_EXPORTER_OTLP_HEADERS": f"Authorization=Bearer%20{stack.agent_api_key}",
        }
        container_options = []
        command = []
        if dotnet_home:
            exporter.update({
                "OTEL_DOTNET_AUTO_HOME": "/opt/dotnet-auto",
                "OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES": "travel-ota.dotnet.http",
                "OTEL_DOTNET_AUTO_TRACES_HTTPCLIENT_INSTRUMENTATION_ENABLED": "false",
            })
            container_options = ["-v", f"{dotnet_home}:/opt/dotnet-auto:ro", "--entrypoint", "/bin/bash"]
            command = ["-c", "source /opt/dotnet-auto/instrument.sh && exec /entrypoint.sh"]
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            *[arg for key in exporter for arg in ("-e", key)],
            *container_options, args.demo_image, *command, env={**os.environ, **exporter}, timeout=120,
        )
        demo_url = _published_url(demo, 8080)
        wait_for_http_ready(demo_url)
        journey = run_browser_journey(
            demo_url,
            traces_endpoint=f"{stack.direct_thelake_url}/v1/traces",
            agent_api_key=stack.agent_api_key,
            web_record_bundle=prepare_web_record_bundle(CACHE_DIR / "web-record"),
        )
        client = cleanup.enter_context(closing(TheLakeClient(stack.direct_thelake_url, "")))
        checked = check_committed_session(
            client, journey.session_id, journey.from_iso, journey.to_iso,
            partial(check_sdk_spans, journey),
        )
        print(json.dumps({
            "image": args.demo_image,
            "image_id": image_id,
            "session_id": journey.session_id,
            "from": journey.from_iso,
            "to": journey.to_iso,
            "trace_ids": {step.name: step.trace_id for step in journey.steps},
            "errors": checked.errors,
        }, indent=2))
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
