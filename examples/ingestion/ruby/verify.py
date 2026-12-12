"""Verify the plain Ruby Rack app through an external OpenTelemetry bundle."""

from __future__ import annotations

import argparse
import http.server
import json
import os
import sys
import threading
from contextlib import ExitStack, closing, contextmanager
from functools import partial
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "e2e"))

from clients import TheLakeClient
from local_stack import _docker, _published_url, _start_container, start_local_blackbox_stack
from runtime import CACHE_DIR, prepare_web_record_bundle, run_browser_journey, wait_for_http_ready
from travel_evidence import _body, _contains_object, span_path
from travel_journey import BOOK, DOCUMENT_NUMBER, ISSUE, PAY, PAYMENT_AUTH, REST_SERVICE
from verify_session import check_classic_spans, check_committed_session


@contextmanager
def browser_gateway(demo_url: str, ingest_url: str, ingestion_key: str):
    exposed_credential = threading.Event()
    export_responses = []
    hop_headers = {"host", "connection", "content-length", "transfer-encoding", "content-encoding"}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def forward(self):
            trace_export = self.command == "POST" and self.path == "/v1/traces"
            if trace_export and self.headers.get("Authorization") is not None:
                exposed_credential.set()
                self.send_error(400, "Browser exporter sent an authorization header")
                return
            headers = {key: value for key, value in self.headers.items()
                       if key.lower() not in hop_headers | {"authorization"}}
            headers["Accept-Encoding"] = "identity"
            if content_encoding := self.headers.get("Content-Encoding"):
                headers["Content-Encoding"] = content_encoding
            target = demo_url + self.path
            if trace_export:
                target = ingest_url
                headers["Authorization"] = "Bearer " + ingestion_key
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 <= length <= 64 * 1024 * 1024:
                self.send_error(413, "Request exceeds the local gateway limit")
                return
            body = self.rfile.read(length)
            try:
                upstream = httpx.request(self.command, target, headers=headers, content=body, timeout=35)
            except httpx.RequestError:
                self.send_error(502, "Local upstream unavailable")
                return
            if trace_export:
                export_responses.append({
                    "status": upstream.status_code,
                    "content_type": self.headers.get("Content-Type"),
                    "content_encoding": self.headers.get("Content-Encoding"),
                    "sec_fetch_site": self.headers.get("Sec-Fetch-Site"),
                })
            self.send_response(upstream.status_code)
            for key, value in upstream.headers.multi_items():
                if key.lower() not in hop_headers:
                    self.send_header(key, value)
            self.send_header("Content-Length", str(len(upstream.content)))
            self.end_headers()
            try:
                self.wfile.write(upstream.content)
            except (BrokenPipeError, ConnectionResetError):
                pass

        do_GET = forward
        do_POST = forward

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", exposed_credential, export_responses
        finally:
            server.shutdown()
            thread.join()


def check_ruby_spans(journey, session_spans, traces):
    errors = check_classic_spans(journey, session_spans, traces)
    for step in journey.steps:
        trace = traces.get(step.trace_id, ())
        for span in trace:
            if span.get("service_name") != REST_SERVICE:
                continue
            if span.get("session_id") != journey.session_id:
                errors.append(f"{step.name} span {span['span_id']}: unmatched Ruby session ID")
            request, response = _body(span, "request"), _body(span, "response")
            payload = json.dumps([request, response])
            if DOCUMENT_NUMBER in payload or "4111111111111111" in payload or "traveler@example.invalid" in payload:
                errors.append(f"{step.name} span {span['span_id']}: unmasked synthetic data")
            if span.get("span_kind") != "SERVER" or span_path(span) != step.route:
                continue
            if span.get("parent_span_id") != step.browser_span_id:
                errors.append(f"{step.name}: Ruby Rack span is missing the original browser parent")
            if step.route == PAY:
                for child in trace:
                    if span_path(child) in (PAYMENT_AUTH, ISSUE) and child.get("parent_span_id") != span["span_id"]:
                        errors.append(f"{span_path(child)} is missing the Ruby payment parent")
            if step.route == BOOK and not _contains_object(request, {"documentNumber": "[REDACTED]"}):
                errors.append("Ruby booking span did not mask the document number")
            if step.route == PAY and not _contains_object(request, {"cardNumber": "[REDACTED]", "cvv": "[REDACTED]"}):
                errors.append("Ruby payment span did not mask card data")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blackbox-image", required=True)
    parser.add_argument("--demo-image", required=True)
    args = parser.parse_args()
    image_id = _docker("image", "inspect", "--format", "{{.Id}}", args.demo_image).stdout.strip()

    with ExitStack() as cleanup:
        stack = start_local_blackbox_stack(storage_mode="sqlite-isolated", image=args.blackbox_image)
        cleanup.callback(stack.stop)
        demo = f"{stack.network}-ruby"
        cleanup.callback(_docker, "rm", "-fv", demo, check=False, timeout=60)
        exporter = {
            "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": stack.obi_traces_endpoint,
            "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer%20" + stack.agent_api_key,
        }
        _start_container(
            demo, "--network", stack.network, "-p", "127.0.0.1::8080",
            *[arg for key in exporter for arg in ("-e", key)],
            args.demo_image, env={**os.environ, **exporter}, timeout=120,
        )
        demo_url = _published_url(demo, 8080)
        wait_for_http_ready(demo_url)
        ingest_url = f"{stack.direct_thelake_url}/v1/traces"
        gateway, exposed_credential, export_responses = cleanup.enter_context(browser_gateway(
            demo_url, ingest_url, stack.agent_api_key))
        journey = run_browser_journey(
            gateway, traces_endpoint=f"{gateway}/v1/traces", agent_api_key="",
            web_record_bundle=prepare_web_record_bundle(CACHE_DIR / "web-record"),
        )
        client = cleanup.enter_context(closing(TheLakeClient(stack.direct_thelake_url, "")))
        checked = check_committed_session(
            client, journey.session_id, journey.from_iso, journey.to_iso,
            partial(check_ruby_spans, journey),
        )
        accepted = [record for record in export_responses if 200 <= record["status"] < 300]
        if not accepted or any(record["sec_fetch_site"] != "same-origin" for record in accepted):
            checked.errors.append("Expected successful same-origin browser OTLP requests")
        if exposed_credential.is_set():
            checked.errors.append("A browser OTLP request included an authorization header")
        print(json.dumps({
            "image": args.demo_image,
            "image_id": image_id,
            "session_id": journey.session_id,
            "from": journey.from_iso,
            "to": journey.to_iso,
            "trace_ids": {step.name: step.trace_id for step in journey.steps},
            "browser_export": {
                "endpoint": f"{gateway}/v1/traces",
                "accepted": accepted,
                "authorization_present": exposed_credential.is_set(),
            },
            "errors": checked.errors,
        }, indent=2))
        return int(bool(checked.errors))


if __name__ == "__main__":
    raise SystemExit(main())
