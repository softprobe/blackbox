"""Pytest fixtures for OTA Compose E2E."""

from __future__ import annotations

import os
import time

import pytest
import requests
from fixture_helpers import ReplayFixture, build_replay_fixture
from support import (
    APP_ID,
    CASE_QUERY_WAIT_SECONDS,
    HTTP_CLIENT_CATEGORY,
    OTA_BASE_URL,
    api_url,
    assert_required_servlet_endpoints_recorded,
    build_replay_selection_all_endpoints,
    create_replay_plan,
    list_recorded_operations,
    poll_replay_plan_finished,
    poll_until,
    query_plan_statistic_report,
    register_app,
    send_ota_traffic,
)


@pytest.fixture(scope="session")
def session() -> requests.Session:
    s = requests.Session()
    s.headers.update(
        {
            "User-Agent": "ota-e2e-pytest",
            "appId": APP_ID,
            "Content-Type": "application/json",
        }
    )
    return s


@pytest.fixture(scope="session")
def require_stack(session: requests.Session) -> None:
    checks = [
        ("blackbox", f"{api_url().rstrip('/')}/vi/health"),
        ("travel-ota", f"{OTA_BASE_URL.rstrip('/')}/"),
        (
            "sp-airline-ndc",
            os.environ.get(
                "AIRLINE_HEALTH_URL",
                "https://spair.softprobe.ai/health",
            ),
        ),
    ]
    errors: list[str] = []
    for name, url in checks:
        try:
            r = session.get(url, timeout=5)
            r.raise_for_status()
        except Exception as e:  # noqa: BLE001
            errors.append(f"{name} ({url}): {e}")
    if errors:
        pytest.fail("Arex dependencies unavailable: " + ", ".join(errors))


@pytest.fixture(scope="session")
def recording_context(session: requests.Session, require_stack: None) -> dict[str, int]:
    """Register app, send OTA traffic (search+book+pay), return recording time window."""
    register_app(session)
    begin_ms = int(time.time() * 1000) - 10_000
    send_ota_traffic(session)
    end_ms = int(time.time() * 1000) + 60_000
    assert_required_servlet_endpoints_recorded(session, begin_ms, end_ms)
    return {
        "begin_ms": begin_ms,
        "end_ms": end_ms,
    }


@pytest.fixture(scope="session")
def dependency_operation_map(
    session: requests.Session, recording_context: dict[str, int]
) -> dict[str, list[str]]:
    """Poll until listRecordedOperations shows upstream HttpClient ops."""

    def try_map() -> dict[str, list[str]] | None:
        m = list_recorded_operations(session)
        ops = m.get(HTTP_CLIENT_CATEGORY) or []
        return m if ops else None

    deadline = time.time() + CASE_QUERY_WAIT_SECONDS
    return poll_until(
        deadline,
        try_map,
        f"listRecordedOperations to include {HTTP_CLIENT_CATEGORY} for appId={APP_ID}",
    )


@pytest.fixture(scope="session")
def replay_plan(session: requests.Session, recording_context: dict[str, int]) -> dict[str, str]:
    """Create a shared plan, poll for completion and require a persisted report."""
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]
    selection = build_replay_selection_all_endpoints(session, begin_ms=begin_ms, end_ms=end_ms)
    plan_id = create_replay_plan(session, selection)
    poll_replay_plan_finished(session, plan_id)
    report = query_plan_statistic_report(session, plan_id)
    detail = report.get("planStatistic") if isinstance(report, dict) else None
    assert isinstance(detail, dict), report
    return {"plan_id": plan_id, "begin_ms": str(begin_ms), "end_ms": str(end_ms)}


@pytest.fixture(scope="session")
def replay_fixture(replay_plan: dict[str, str]) -> ReplayFixture:
    return build_replay_fixture(replay_plan["plan_id"])
