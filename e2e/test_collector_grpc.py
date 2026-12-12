"""Verify the documented Collector fanout with its default gzip gRPC exporter."""

import os
import uuid

import pytest
from playwright.sync_api import sync_playwright

from clients import TheLakeClient
from local_stack import REPO_ROOT, _docker
from runtime import browser_launch_options, record_startup_failure, wait_for_http_ready
from travel_journey import drive_classic_journey


@pytest.mark.e2e
def test_collector_default_gzip_persists_demo_session(blackbox_image: str) -> None:
    project = f"blackbox-collector-{uuid.uuid4().hex[:12]}"
    compose = (
        "compose", "-p", project, "-f", str(REPO_ROOT / "examples/ingestion/compose.yaml"),
    )
    env = {
        **os.environ,
        "BLACKBOX_IMAGE": blackbox_image,
        "BLACKBOX_TRACE_EXPORTER": "otlp_grpc/blackbox",
    }

    def address(service: str, port: str) -> str:
        result = _docker(*compose, "port", service, port, env=env)
        return f"http://{result.stdout.strip()}"

    try:
        _docker(*compose, "up", "-d", "blackbox", "secondary", "collector", env=env, timeout=180)
        env["DEMO_BROWSER_OTLP_URL"] = f"{address('collector', '4318')}/v1/traces"
        _docker(*compose, "up", "-d", "demo", env=env, timeout=300)
        demo_url = address("demo", "8080")
        wait_for_http_ready(demo_url)

        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(**browser_launch_options())
            try:
                page = browser.new_page(permissions=["local-network-access"])
                journey = drive_classic_journey(page, demo_url)
                expected = {step.trace_id for step in journey.steps}
                for service in ("blackbox", "secondary"):
                    client = TheLakeClient(address(service, "8090"), "", timeout_s=10)
                    try:
                        client.poll_session_spans(
                            journey.session_id,
                            predicate=lambda spans: expected <= {span.get("trace_id") for span in spans},
                            from_iso=journey.from_iso,
                            to_iso=journey.to_iso,
                        )
                    except (TimeoutError, AssertionError) as exc:
                        raise AssertionError(f"{service}: {exc}; expected traces {sorted(expected)}") from exc
                    finally:
                        client.close()
                print(f"Both Collector destinations persisted session {journey.session_id}: {sorted(expected)}")
            finally:
                browser.close()
    except Exception as exc:
        logs = _docker(*compose, "logs", "--no-color", "--tail=60", env=env, check=False)
        raise AssertionError(record_startup_failure(project, f"{exc}\n{logs.stdout}")) from exc
    finally:
        _docker(*compose, "down", "-v", "--remove-orphans", "-t", "3", env=env, timeout=45)
