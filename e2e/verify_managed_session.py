"""Drive the published classic journey through Managed Cloud OTLP/HTTP and a Collector."""

from __future__ import annotations

import argparse
from contextlib import ExitStack, closing
from dataclasses import asdict
from functools import partial
import json
import os
import subprocess
import uuid
from urllib.parse import urlsplit

import httpx

from clients import TheLakeClient
from local_stack import REPO_ROOT, _docker, _published_url
from runtime import run_browser_journey, start_live_capture_runtime, wait_for_http_ready
from travel_journey import CLASSIC_OTA_IMAGE
from verify_session import check_classic_spans, check_committed_session

COLLECTOR_IMAGE = "otel/opentelemetry-collector:0.167.0"
COLLECTOR_CONFIG = REPO_ROOT / "examples/ingestion/managed-collector.yaml"


def start_collector(cleanup: ExitStack, network: str, endpoint: str, ingestion_key: str) -> str:
    name = f"{network}-collector"
    cleanup.callback(_docker, "rm", "-f", name, check=False)
    _docker(
        "run", "-d", "--name", name, "--network", network, "--network-alias", "collector",
        "-p", "127.0.0.1::13133", "-p", "127.0.0.1::4318",
        "-e", "OTEL_EXPORTER_OTLP_ENDPOINT", "-e", "INGESTION_KEY",
        "-v", f"{COLLECTOR_CONFIG}:/etc/otelcol/config.yaml:ro",
        COLLECTOR_IMAGE, "--config=/etc/otelcol/config.yaml",
        env={**os.environ, "OTEL_EXPORTER_OTLP_ENDPOINT": endpoint, "INGESTION_KEY": ingestion_key},
        timeout=120,
    )
    wait_for_http_ready(_published_url(name, 13133), path="/")
    return f"{_published_url(name, 4318)}/v1/traces"


def verify_transport(
    transport: str, ingest_origin: str, query_origin: str, ingestion_key: str, query_key: str,
) -> bool:
    network = f"blackbox-managed-{uuid.uuid4().hex[:12]}"
    with ExitStack() as cleanup:
        _docker("network", "create", network)
        cleanup.callback(_docker, "network", "rm", network, check=False)
        browser_url = obi_url = f"{ingest_origin}/v1/traces"
        if transport == "collector":
            browser_url = start_collector(cleanup, network, ingest_origin, ingestion_key)
            obi_url = "http://collector:4318/v1/traces"
        runtime = start_live_capture_runtime(network=network, traces_endpoint=obi_url, agent_api_key=ingestion_key)
        cleanup.callback(runtime.stop)
        export_statuses: list[int] = []
        journey = run_browser_journey(
            runtime.demo_url,
            traces_endpoint=browser_url,
            agent_api_key=ingestion_key,
            web_record_bundle=runtime.web_record_assets.module,
            export_statuses=export_statuses,
        )
        client = cleanup.enter_context(closing(TheLakeClient(query_origin, query_key, timeout_s=30)))
        stored = check_committed_session(
            client, journey.session_id, journey.from_iso, journey.to_iso,
            partial(check_classic_spans, journey),
        )
        errors = stored.errors.copy()
        if not any(200 <= status < 300 for status in export_statuses):
            errors.append("No browser OTLP/HTTP acknowledgement")
        print(json.dumps({
            "transport": transport,
            "image": CLASSIC_OTA_IMAGE,
            "sdk_source": runtime.web_record_assets.source,
            "journey": asdict(journey),
            "browser_export_statuses": export_statuses,
            "errors": errors,
        }), flush=True)
        return not errors


def https_origin(value: str) -> str:
    url = urlsplit(value)
    if (
        url.scheme != "https" or not url.hostname or url.username is not None
        or url.path not in ("", "/") or url.query or url.fragment
    ):
        raise argparse.ArgumentTypeError("expected an HTTPS origin with no path, query, or credentials")
    return value.rstrip("/")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ingest-url", required=True, type=https_origin, help="Managed OTLP ingest origin")
    parser.add_argument("--query-url", required=True, type=https_origin, help="Managed query origin")
    parser.add_argument("--transport", choices=("direct", "collector", "all"), default="all")
    args = parser.parse_args()
    ingestion_key = os.environ.get("INGESTION_KEY", "").strip()
    query_key = os.environ.get("BLACKBOX_API_KEY", "").strip()
    if not ingestion_key or not query_key or ingestion_key == query_key:
        parser.error("Set separate INGESTION_KEY and BLACKBOX_API_KEY credentials")
    transports = ("direct", "collector") if args.transport == "all" else (args.transport,)
    results = []
    for transport in transports:
        try:
            results.append(verify_transport(transport, args.ingest_url, args.query_url, ingestion_key, query_key))
        except (RuntimeError, TimeoutError, httpx.HTTPError, subprocess.TimeoutExpired) as exc:
            print(json.dumps({"transport": transport, "errors": [str(exc)]}), flush=True)
            results.append(False)
    return int(not all(results))


if __name__ == "__main__":
    raise SystemExit(main())
