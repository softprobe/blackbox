"""Workspace E2E for duplicate-request coverage capture."""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
import requests
from support import (
    APP_ID,
    OTA_BASE_URL,
    api_url,
    ota_request_headers,
    recreate_ota,
    register_app,
    sp_api_headers,
    unwrap_body,
)

pytestmark = pytest.mark.order(1)

SEARCH_ENDPOINT = "/api/flights/search"


def _restart_ota_with_dedup(enabled: bool, *, packages: str | None = None) -> None:
    recreate_ota(
        SP_COVERAGE_PACKAGES=packages if packages is not None else "org.example",
        SP_DEDUP_ENABLED=str(enabled).lower(),
    )


def _records_by_operation(
    session: requests.Session,
    category_name: str,
    begin_ms: int,
    end_ms: int,
) -> dict[str, int]:
    response = session.post(
        f"{api_url().rstrip('/')}/api/storage/replay/query/replayCase",
        headers=sp_api_headers(session),
        json={
            "appId": APP_ID,
            "beginTime": begin_ms,
            "endTime": end_ms,
            "pageSize": 500,
            "pageIndex": 0,
            "category": {
                "name": category_name,
                "entryPoint": category_name == "Servlet",
                "skipComparison": category_name == "Coverage",
            },
        },
        timeout=60,
    )
    response.raise_for_status()
    body = unwrap_body(response.json())
    records = body.get("records") or []
    counts: dict[str, int] = {}
    for record in records:
        if not isinstance(record, dict):
            continue
        operation_name = str(record.get("operationName") or "")
        if operation_name:
            counts[operation_name] = counts.get(operation_name, 0) + 1
    return counts


def _endpoint_count(counts: dict[str, int], endpoint: str) -> int:
    normalized_endpoint = endpoint.replace(" ", "")
    return sum(
        count for name, count in counts.items() if normalized_endpoint in name.replace(" ", "")
    )


def _search_payload() -> dict[str, Any]:
    departure = (datetime.now(UTC) + timedelta(days=30)).strftime("%Y-%m-%d")
    return {
        "fromCity": "LHR",
        "toCity": "CDG",
        "departureDate": departure,
        "tripType": "ONE_WAY",
        "passengerInfo": {"adults": 1, "children": 0, "infants": 0},
        "cabinClass": "ECONOMY",
    }


def _send_exact_search(session: requests.Session, payload: dict[str, Any]) -> None:
    # The session used for the backend API may hold an access-token cookie.
    # Requests scopes cookies by host, not port, so reusing it would send that
    # backend cookie to the user's app at the same local host. Use a standalone
    # client for the app request and close its connection so each search is
    # captured independently of proxy keep-alive reuse.
    response = requests.post(
        f"{OTA_BASE_URL.rstrip('/')}{SEARCH_ENDPOINT}",
        headers=ota_request_headers(sp_api_headers(session)),
        json=payload,
        timeout=60,
    )
    response.raise_for_status()


def _wait_for_counts(
    session: requests.Session,
    begin_ms: int,
    *,
    servlet_count: int,
    minimum: bool = False,
) -> dict[str, int]:
    deadline = time.time() + 90
    last_servlet: dict[str, int] = {}
    while time.time() < deadline:
        now = int(time.time() * 1000)
        last_servlet = _records_by_operation(session, "Servlet", begin_ms, now)
        endpoint_count = _endpoint_count(last_servlet, SEARCH_ENDPOINT)
        reached = endpoint_count >= servlet_count if minimum else endpoint_count == servlet_count
        if reached:
            return last_servlet
        time.sleep(0.5)
    return last_servlet


def _clear_dedup_scenes(session: requests.Session) -> None:
    try:
        session.post(
            f"{api_url().rstrip('/')}/api/storage/dedup/clear",
            params={"appId": APP_ID},
            headers=sp_api_headers(session),
            timeout=30,
        )
    except Exception:
        pass


def _set_full_sampling_fallback(session: requests.Session, enabled: bool | None = None) -> None:
    # 1000/60s (~16.7 req/s) keeps plenty of headroom even if a brief 0.1x resource
    # deceleration occurs on a contended CI runner (~1.67 req/s > 1s sleep between pair).
    payload: dict[str, Any] = {"sampling": {"ratePerHundredSeconds": 1000}}
    if enabled is not None:
        payload["extras"] = {"sp.dedup.enabled": "true" if enabled else "false"}
    response = session.put(
        f"{api_url().rstrip('/')}/api/recording-policies/apps/{APP_ID}/fallback",
        headers=sp_api_headers(session),
        json=payload,
        timeout=60,
    )
    response.raise_for_status()
    body = unwrap_body(response.json())
    assert body.get("id"), f"fallback recording policy response missing id: {body}"


def _restore_default_sampling_fallback(session: requests.Session) -> None:
    response = session.put(
        f"{api_url().rstrip('/')}/api/recording-policies/apps/{APP_ID}/fallback",
        headers=sp_api_headers(session),
        json={"sampling": {"ratePerHundredSeconds": 50}, "extras": {"sp.dedup.enabled": "false"}},
        timeout=60,
    )
    response.raise_for_status()


@pytest.mark.jvm_bytecode_only
def test_exact_duplicate_requests_deduplicate_only_when_dedup_enabled(
    session: requests.Session,
) -> None:
    """Two identical requests retain one case with deduplication and two without it."""
    register_app(session)
    _clear_dedup_scenes(session)
    _set_full_sampling_fallback(session, False)
    try:
        # Start with the opt-out case. The enabled handler stores its retained execution-path
        # scene across JVM restarts; running it first would make the later disabled assertion
        # observe the retained enabled case instead of only the two new requests.
        for enabled in (False, True):
            _set_full_sampling_fallback(session, enabled)
            _restart_ota_with_dedup(enabled)
            # Re-load the recording configuration after replacing the JVM. The previous
            # registration belongs to the old agent process and does not arm this instance.
            register_app(session)
            payload = _search_payload()
            begin_ms = int(time.time() * 1000)

            _send_exact_search(session, payload)
            # Policy rate is 1000/60s (~16.7/s, ~1.67/s even at 0.1x deceleration);
            # a 1s gap guarantees a replenished permit for the duplicate request.
            time.sleep(1)
            _send_exact_search(session, payload)
            expected = 1 if enabled else 2
            servlet_counts = _wait_for_counts(
                session,
                begin_ms,
                servlet_count=expected,
            )
            actual = _endpoint_count(servlet_counts, SEARCH_ENDPOINT)
            assert actual == expected, (
                f"dedup enabled={enabled}: expected {expected} recorded cases for {SEARCH_ENDPOINT}, "
                f"got {actual} (servlet_counts={servlet_counts})"
            )
    finally:
        _restore_default_sampling_fallback(session)
        _clear_dedup_scenes(session)
        # Leave the shared compose stack at its normal effective-default-off state.
        try:
            _restart_ota_with_dedup(False, packages="")
        except Exception:
            pass
