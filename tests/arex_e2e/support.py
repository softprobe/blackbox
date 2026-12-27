"""HTTP helpers and polling for OTA recording E2E."""

from __future__ import annotations

import os
import subprocess
import time
from typing import Any, Callable, TypeVar

import pytest
import requests


def api_url() -> str:
    return os.environ["SP_API_URL"]


T = TypeVar("T")

OTA_BASE_URL = os.environ["OTA_BASE_URL"]
APP_ID = os.environ.get("APP_ID", "travel-ota")
CASE_QUERY_WAIT_SECONDS = int(os.environ.get("CASE_QUERY_WAIT_SECONDS", "300"))
POLL_INTERVAL_SEC = float(os.environ.get("E2E_POLL", os.environ.get("OTA_E2E_POLL_INTERVAL", "1")))
HTTP_CLIENT_CATEGORY = "HttpClient"

# Fixed ids injected on session-scoped OTA traffic (recording_context fixture).
E2E_TRACEPARENT_TRACE_ID = "a1b2c3d4e5f6789012345678abcdef01"
E2E_TRACEPARENT_SPAN_ID = "0123456789abcdef"
SEARCH_SERVLET_ENDPOINT = "/api/flights/search"


def post_recording(payload: dict[str, Any]) -> requests.Response:
    """Send the dedicated token only to this run's Blackbox API."""
    response = requests.post(
        f"{api_url().rstrip('/')}/v1/traces/recording",
        json=payload,
        headers={"Authorization": f"Bearer {os.environ['SP_INGESTION_KEY']}"},
        timeout=30,
        allow_redirects=False,
    )
    assert response.status_code == 200, response.status_code
    return response


def build_traceparent(trace_id: str, span_id: str, *, sampled: bool = True) -> str:
    """Build a W3C traceparent header (version 00)."""
    flags = "01" if sampled else "00"
    return f"00-{trace_id}-{span_id}-{flags}"


# Servlet entry points that must be recorded by send_ota_traffic (one case each minimum).
REQUIRED_SERVLET_ENDPOINTS: tuple[str, ...] = (
    "/api/flights/search",
    "/api/flights/book",
    "/api/flights/payandissue",
    "/api/flights/orders/query",
    "/api/flights/change",
    "/api/flights/baggage/purchase",
)

# NDC upstream paths exercised by the Travel OTA journey.
REQUIRED_NDC_PATH_SUFFIXES: tuple[str, ...] = (
    "airshopping",
    "offerprice",
    "ordercreate",
    "orderchange",
    "orderretrieve",
    "servicelist",
)


def sp_api_headers(session: requests.Session) -> dict[str, str]:
    """Request plain JSON from the API."""
    h = {str(k): str(v) for k, v in session.headers.items()}
    h["Accept"] = "application/json"
    h["Accept-Encoding"] = "identity"
    return h


def ota_request_headers(headers: dict[str, str] | None = None) -> dict[str, str]:
    """Send same-origin headers for the demo app's browser-facing JSON API."""
    out = dict(headers or {})
    out["Origin"] = OTA_BASE_URL.rstrip("/")
    out.setdefault("Content-Type", "application/json")
    return out


# Scheduled replay targets the demo gateway.
REPLAY_TARGET_ENV = os.environ["SP_E2E_REPLAY_ENV"]
REPLAY_SOURCE_ENV = os.environ.get("OTA_REPLAY_SOURCE_ENV", "pro")
# Plan status returned by the replay API for a completed plan.
PLAN_STATUS_DONE = 2


def unwrap_body(data: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    for key in ("body", "result"):
        inner = data.get(key)
        if isinstance(inner, dict):
            return inner
    return data


def poll_until(deadline: float, fn: Callable[[], T | None], description: str) -> T:
    last_exc: Exception | None = None
    while time.time() < deadline:
        try:
            out = fn()
            if out is not None:
                return out
        except Exception as e:  # noqa: BLE001
            last_exc = e
        time.sleep(POLL_INTERVAL_SEC)
    msg = f"Timeout waiting for {description} ({CASE_QUERY_WAIT_SECONDS}s)"
    if last_exc:
        msg += f"; last error: {last_exc}"
    pytest.fail(msg)


def list_recorded_operations(session: requests.Session) -> dict[str, list[str]]:
    r = session.post(
        f"{api_url().rstrip('/')}/api/storage/replay/query/listRecordedOperations",
        json={"appId": APP_ID},
        headers=sp_api_headers(session),
        timeout=60,
    )
    r.raise_for_status()
    data = r.json()
    inner = unwrap_body(data)
    raw = inner.get("operationMap") or {}
    return {str(k): list(v) if isinstance(v, list) else [] for k, v in raw.items()}


def replay_case_servlet_count(session: requests.Session, begin_ms: int, end_ms: int) -> int:
    r = session.post(
        f"{api_url().rstrip('/')}/api/storage/replay/query/replayCase",
        headers=sp_api_headers(session),
        json={
            "appId": APP_ID,
            "beginTime": begin_ms,
            "endTime": end_ms,
            "pageSize": 20,
            "pageIndex": 0,
            "category": {
                "name": "Servlet",
                "entryPoint": True,
                "skipComparison": False,
            },
        },
        timeout=60,
    )
    r.raise_for_status()
    data = r.json()
    inner = unwrap_body(data)
    records = inner.get("records")
    if not isinstance(records, list):
        return 0
    return len(records)


def fetch_servlet_replay_case_records(
    session: requests.Session,
    begin_ms: int,
    end_ms: int,
    *,
    page_size: int = 80,
    operation_name: str | None = None,
) -> list[dict[str, Any]]:
    """Servlet entry mockers in the time window (same query path as replay_case_servlet_count)."""
    payload: dict[str, Any] = {
        "appId": APP_ID,
        "beginTime": begin_ms,
        "endTime": end_ms,
        "pageSize": page_size,
        "pageIndex": 0,
        "category": {
            "name": "Servlet",
            "entryPoint": True,
            "skipComparison": False,
        },
    }
    if operation_name:
        payload["operationName"] = operation_name
    r = session.post(
        f"{api_url().rstrip('/')}/api/storage/replay/query/replayCase",
        headers=sp_api_headers(session),
        json=payload,
        timeout=60,
    )
    r.raise_for_status()
    inner = unwrap_body(r.json())
    records = inner.get("records")
    if not isinstance(records, list):
        return []
    return [x for x in records if isinstance(x, dict)]


def _norm_operation_name(name: str) -> str:
    return str(name or "").replace(" ", "")


def _config_op_for_endpoint(
    config_ops: list[dict[str, Any]], endpoint: str
) -> dict[str, Any] | None:
    target = _norm_operation_name(endpoint)
    for op in config_ops:
        if _norm_operation_name(str(op.get("operationName") or "")) == target:
            return op
    return None


def recorded_servlet_endpoints(session: requests.Session, begin_ms: int, end_ms: int) -> set[str]:
    """Return required OTA servlet endpoints that have at least one recorded case.

    Uses /api/report/listRecord per configured operation so Docker health-check
    GET / noise (/index.html) in replayCase pages cannot hide API entry points.
    """
    config_ops = fetch_agg_operations(session, begin_ms, end_ms)
    found: set[str] = set()
    for endpoint in REQUIRED_SERVLET_ENDPOINTS:
        op = _config_op_for_endpoint(config_ops, endpoint)
        if not op:
            continue
        if fetch_records_for_operation(session, op, begin_ms, end_ms):
            found.add(endpoint)
    return found


def assert_required_servlet_endpoints_recorded(
    session: requests.Session, begin_ms: int, end_ms: int
) -> None:
    def try_found() -> set[str] | None:
        found = recorded_servlet_endpoints(session, begin_ms, end_ms)
        missing = [ep for ep in REQUIRED_SERVLET_ENDPOINTS if ep not in found]
        return found if not missing else None

    deadline = time.time() + CASE_QUERY_WAIT_SECONDS
    poll_until(
        deadline,
        try_found,
        f"Servlet entry points for appId={APP_ID} in recording window",
    )


def assert_servlet_recording_trace_id(
    session: requests.Session,
    endpoint: str,
    begin_ms: int,
    end_ms: int,
    expected_trace_id: str,
) -> None:
    """Assert at least one listRecord row for endpoint carries the inbound trace id."""

    def try_match() -> bool | None:
        config_ops = fetch_agg_operations(session, begin_ms, end_ms)
        op = _config_op_for_endpoint(config_ops, endpoint)
        if not op:
            return None
        recs = fetch_records_for_operation(session, op, begin_ms, end_ms)
        if not recs:
            return None
        return any(str(rec.get("traceId") or "") == expected_trace_id for rec in recs)

    deadline = time.time() + CASE_QUERY_WAIT_SECONDS
    poll_until(
        deadline,
        try_match,
        f"Servlet {endpoint} recording traceId == {expected_trace_id}",
    )


def assert_required_ndc_http_client_paths(
    dependency_operation_map: dict[str, list[str]],
) -> None:
    ops = dependency_operation_map.get(HTTP_CLIENT_CATEGORY) or []
    assert len(ops) >= len(REQUIRED_NDC_PATH_SUFFIXES), (
        f"expected >={len(REQUIRED_NDC_PATH_SUFFIXES)} NDC HttpClient ops, got {len(ops)}: {ops}"
    )
    joined = " ".join(str(op) for op in ops).lower()
    missing = [suffix for suffix in REQUIRED_NDC_PATH_SUFFIXES if suffix not in joined]
    if missing:
        pytest.fail(f"missing NDC HttpClient operations: {missing}; recorded: {ops}")


def _operation_id_from_config(
    config_ops: list[dict[str, Any]], recorded_operation_name: str
) -> str | None:
    """Map the recorded operation name to the operation ID required by createPlan."""
    target = _norm_operation_name(recorded_operation_name)
    if not target:
        return None
    for op in config_ops:
        cand = _norm_operation_name(str(op.get("operationName") or ""))
        oid = op.get("id")
        if not cand or not oid:
            continue
        if cand == target:
            return str(oid)
    # HTTP method prefix drift (e.g. stored "POST/api/..." vs config "/api/..."); prefer longest suffix.
    best_id: str | None = None
    best_len = 0
    for op in config_ops:
        cand = _norm_operation_name(str(op.get("operationName") or ""))
        oid = op.get("id")
        if not cand or not oid:
            continue
        if target.endswith(cand) or cand.endswith(target):
            if len(cand) > best_len:
                best_len = len(cand)
                best_id = str(oid)
    return best_id


def _agent_load(session: requests.Session) -> requests.Response:
    return session.post(
        f"{api_url().rstrip('/')}/api/config/agent/load",
        headers=sp_api_headers(session),
        json={
            "appId": APP_ID,
            "host": os.environ.get("OTA_AGENT_BOOTSTRAP_HOST", "travel-ota"),
            "recordVersion": os.environ.get("OTA_AGENT_BOOTSTRAP_RECORD_VERSION", "e2e"),
            "agentStatus": "WORKING",
            "status": 1,
        },
        timeout=60,
    )


def recreate_ota(**settings: str) -> None:
    """Recreate the demo and wait until Spring reports readiness behind the gateway."""
    subprocess.run(
        ["docker", "compose", "up", "-d", "--force-recreate", "travel-ota"],
        check=True,
        env={**os.environ, **settings},
        timeout=120,
    )

    def ready() -> bool | None:
        response = requests.get(f"{OTA_BASE_URL.rstrip('/')}/agent/api/status", timeout=5)
        response.raise_for_status()
        return True if response.json().get("travel") is True else None

    poll_until(time.time() + 120, ready, "Travel OTA Java service to start")
    # The first servlet call starts dependency discovery. Warm a different
    # operation so the duplicate-search test measures exactly its own pair.
    requests.post(
        f"{OTA_BASE_URL.rstrip('/')}/api/flights/orders/query",
        headers=ota_request_headers(),
        json={"confirmationNumber": "E2E-WARMUP", "passengerLastName": "E2E"},
        timeout=15,
    )

    def agent_ready() -> bool | None:
        result = subprocess.run(
            [
                "docker",
                "exec",
                os.environ["SP_E2E_OTA_CONTAINER"],
                "sh",
                "-c",
                "grep -Fq 'title=sp.dependency.init]]complete in' /opt/agent/logs/sp.*.log",
            ],
            timeout=10,
        )
        return True if result.returncode == 0 else None

    poll_until(time.time() + 30, agent_ready, "agent dependency initialization")


def register_app(session: requests.Session) -> None:
    """Bootstrap App + default Service for APP_ID via agent /api/config/agent/load.

    Backend's createFromGlobalDefault keys on appId (not appName), so a single /load
    creates the App row and the default Service row in one shot.
    """
    r = _agent_load(session)
    r.raise_for_status()
    data = r.json()
    st = data.get("responseStatusType") if isinstance(data, dict) else None
    if isinstance(st, dict) and st.get("responseCode") not in (0, None):
        pytest.fail(f"agent load failed: {data}")


def send_ota_search(
    session: requests.Session,
    *,
    extra_headers: dict[str, str] | None = None,
) -> None:
    """One servlet search POST; app must already be registered (no agent load)."""
    from datetime import UTC, datetime, timedelta

    depart = (datetime.now(UTC) + timedelta(days=30)).strftime("%Y-%m-%d")
    r = session.post(
        f"{OTA_BASE_URL.rstrip('/')}/api/flights/search",
        headers=ota_request_headers(extra_headers),
        json={
            "fromCity": "LHR",
            "toCity": "CDG",
            "departureDate": depart,
            "tripType": "ONE_WAY",
            "passengerInfo": {"adults": 1, "children": 0, "infants": 0},
            "cabinClass": "ECONOMY",
        },
        timeout=60,
    )
    r.raise_for_status()


def _assert_ui_search_contract(search: dict, from_city: str, to_city: str) -> None:
    """Fields required by travel-ota static UI (list.html / list.js), not just the REST API."""
    flights = search.get("flights") or []
    assert flights, f"search returned no flights for {from_city}->{to_city}"
    summary = search.get("summary")
    assert isinstance(summary, dict), f"search missing summary for {from_city}->{to_city}"
    date_prices = summary.get("datePrices")
    assert date_prices, (
        f"search missing summary.datePrices for {from_city}->{to_city} (list.js crashes without it)"
    )
    first = flights[0] if isinstance(flights[0], dict) else {}
    assert first.get("departureAirport") == from_city, (
        f"departure airport mismatch: requested {from_city}, got {first.get('departureAirport')}"
    )
    assert first.get("arrivalAirport") == to_city, (
        f"arrival airport mismatch: requested {to_city}, got {first.get('arrivalAirport')}"
    )


def _send_post_book_lifecycle(
    session: requests.Session,
    book: dict,
    *,
    from_city: str,
    to_city: str,
    depart: str,
    servlet_headers: dict[str, str] | None = None,
) -> bool:
    """Exercise query → change → baggage after a successful book+pay."""
    confirmation = book.get("confirmationNumber")
    booking_id = book.get("bookingId")
    passengers = book.get("passengers") or []
    passenger = passengers[0] if passengers and isinstance(passengers[0], dict) else {}
    passenger_id = passenger.get("passengerId")
    passenger_last = passenger.get("lastName") or "SoftProbe"
    if not confirmation or not booking_id or not passenger_id:
        return False

    base = OTA_BASE_URL.rstrip("/")
    completed = True

    qr = session.post(
        f"{base}/api/flights/orders/query",
        headers=servlet_headers,
        json={
            "confirmationNumber": confirmation,
            "passengerLastName": passenger_last,
        },
        timeout=60,
    )
    if qr.status_code != 200:
        completed = False

    sr = session.post(
        f"{base}/api/flights/search",
        headers=servlet_headers,
        json={
            "fromCity": from_city,
            "toCity": to_city,
            "departureDate": depart,
            "tripType": "ONE_WAY",
            "passengerInfo": {"adults": 1, "children": 0, "infants": 0},
            "cabinClass": "ECONOMY",
        },
        timeout=60,
    )
    new_flight_id = None
    new_fare_id = None
    if sr.status_code == 200:
        search2 = sr.json()
        if isinstance(search2, dict) and not search2.get("error"):
            flights2 = search2.get("flights") or []
            if flights2 and isinstance(flights2[0], dict):
                f2 = flights2[0]
                fares2 = f2.get("fareOptions") or []
                new_flight_id = f2.get("flightId")
                if fares2 and isinstance(fares2[0], dict):
                    new_fare_id = fares2[0].get("fareId")

    if new_flight_id and new_fare_id:
        cr = session.post(
            f"{base}/api/flights/change",
            headers=servlet_headers,
            json={
                "originalBookingId": booking_id,
                "confirmationNumber": confirmation,
                "newFlightId": new_flight_id,
                "newFareId": new_fare_id,
                "changeReason": "PERSONAL_REASON",
                "passengerLastName": passenger_last,
                "newDepartureCity": from_city,
                "newArrivalCity": to_city,
            },
            timeout=60,
        )
        if cr.status_code != 200:
            completed = False
    else:
        completed = False

    br = session.post(
        f"{base}/api/flights/baggage/purchase",
        headers=servlet_headers,
        json={
            "bookingId": booking_id,
            "confirmationNumber": confirmation,
            "passengerLastName": passenger_last,
            "passengerId": passenger_id,
            "additionalBags": 1,
            "baggageType": "CHECKED",
        },
        timeout=60,
    )
    if br.status_code != 200:
        completed = False

    return completed


def send_ota_traffic(
    session: requests.Session,
    *,
    searches_only: bool = False,
    extra_headers: dict[str, str] | None = None,
) -> None:
    """Exercise search → book → pay → query → change → baggage against travel-ota."""
    from datetime import UTC, datetime, timedelta

    servlet_headers = ota_request_headers(extra_headers)
    depart = (datetime.now(UTC) + timedelta(days=30)).strftime("%Y-%m-%d")
    # LHR→CDG first: matches travel-ota UI airport dropdowns (European hubs).
    routes = [("LHR", "CDG"), ("SFO", "LAX"), ("SEA", "LAS"), ("JFK", "MIA")]
    booked = 0
    lifecycle_ok = False
    for from_city, to_city in routes:
        r = session.post(
            f"{OTA_BASE_URL.rstrip('/')}/api/flights/search",
            headers=servlet_headers,
            json={
                "fromCity": from_city,
                "toCity": to_city,
                "departureDate": depart,
                "tripType": "ONE_WAY",
                "passengerInfo": {"adults": 1, "children": 0, "infants": 0},
                "cabinClass": "ECONOMY",
            },
            timeout=60,
        )
        if r.status_code != 200:
            continue
        search = r.json()
        if not isinstance(search, dict) or search.get("error"):
            continue
        flights = search.get("flights") or []
        if not flights:
            continue
        _assert_ui_search_contract(search, from_city, to_city)
        flight = flights[0] if isinstance(flights[0], dict) else {}
        flight_id = flight.get("flightId")
        fares = flight.get("fareOptions") or []
        if not flight_id or not fares or not isinstance(fares[0], dict):
            continue
        fare_id = fares[0].get("fareId")
        if not fare_id:
            continue
        if searches_only:
            booked += 1
            continue
        br = session.post(
            f"{OTA_BASE_URL.rstrip('/')}/api/flights/book",
            headers=servlet_headers,
            json={
                "flightId": flight_id,
                "fareId": fare_id,
                "passengers": [
                    {
                        "passengerType": "ADULT",
                        "firstName": "E2E",
                        "lastName": "SoftProbe",
                        "documentType": "PASSPORT",
                        "documentNumber": "SPCLI123456",
                        "nationality": "US",
                    }
                ],
                "contactInfo": {
                    "phone": "+15550199",
                    "email": "arex-e2e@softprobe.test",
                    "address": "1 E2E Way",
                },
            },
            timeout=60,
        )
        if br.status_code != 200:
            continue
        book = br.json()
        if not isinstance(book, dict) or book.get("error"):
            continue
        booked += 1
        booking_id = book.get("bookingId")
        payment = book.get("paymentInfo")
        if booking_id and isinstance(payment, dict):
            pr = session.post(
                f"{OTA_BASE_URL.rstrip('/')}/api/flights/payandissue",
                headers=servlet_headers,
                json={
                    "bookingId": booking_id,
                    "paymentMethod": "CREDIT_CARD",
                    "amount": payment.get("amount"),
                    "currency": payment.get("currency") or "USD",
                    "paymentDetails": {
                        "cardNumber": "4111111111111111",
                        "cardHolderName": "E2E SoftProbe",
                        "expiryDate": "12/30",
                        "cvv": "123",
                        "billingAddress": "1 E2E Way",
                    },
                },
                timeout=60,
            )
            if pr.status_code == 200 and _send_post_book_lifecycle(
                session,
                book,
                from_city=from_city,
                to_city=to_city,
                depart=depart,
                servlet_headers=servlet_headers,
            ):
                lifecycle_ok = True
                break
    assert booked >= 1, "ota search/book: no successful bookings (is sp-airline-ndc up?)"
    if not searches_only:
        assert lifecycle_ok, (
            "ota post-book lifecycle failed (query/change/baggage) — "
            "check sp-airline-ndc and travel-ota logs"
        )


def _ms_to_gmt8_strings(begin_ms: int, end_ms: int) -> tuple[str, str]:
    from datetime import datetime, timedelta, timezone

    tz = timezone(timedelta(hours=8))
    fmt = "%Y-%m-%d %H:%M:%S"
    return (
        datetime.fromtimestamp(begin_ms / 1000, tz).strftime(fmt),
        datetime.fromtimestamp(end_ms / 1000, tz).strftime(fmt),
    )


def fetch_agg_operations(
    session: requests.Session, begin_ms: int, end_ms: int
) -> list[dict[str, Any]]:
    r = session.post(
        f"{api_url().rstrip('/')}/api/report/aggCount",
        headers=sp_api_headers(session),
        json={"appId": APP_ID, "beginTime": begin_ms, "endTime": end_ms},
        timeout=60,
    )
    r.raise_for_status()
    inner = unwrap_body(r.json())
    raw = inner.get("operationList") or []
    out: list[dict[str, Any]] = []
    for op in raw:
        if not isinstance(op, dict):
            continue
        name = str(op.get("operationName") or "").replace(" ", "")
        if name in ("", "/**", "/index.html", "/"):
            continue
        out.append(op)
    return out


def fetch_records_for_operation(
    session: requests.Session,
    op: dict[str, Any],
    begin_ms: int,
    end_ms: int,
) -> list[dict[str, Any]]:
    op_types = op.get("operationTypes")
    if isinstance(op_types, (list, tuple)) and len(op_types) > 0:
        op_type = op_types[0]
    else:
        op_type = op.get("operationType") or "Servlet"
    op_name = op.get("operationName")
    page_size = 50
    page_index = 1
    records: list[dict[str, Any]] = []
    total: int | None = None
    while True:
        r = session.post(
            f"{api_url().rstrip('/')}/api/report/listRecord",
            headers=sp_api_headers(session),
            json={
                "appId": APP_ID,
                "operationName": op_name,
                "operationType": op_type,
                "beginTime": begin_ms,
                "endTime": end_ms,
                "pageSize": page_size,
                "pageIndex": page_index,
            },
            timeout=60,
        )
        r.raise_for_status()
        inner = unwrap_body(r.json())
        lst = inner.get("recordList") or []
        if total is None:
            total = int(inner.get("totalCount") or 0)
        for rec in lst:
            if not isinstance(rec, dict):
                continue
            tid = rec.get("traceId") or rec.get("recordId")
            ct = rec.get("createTime")
            if tid:
                records.append(
                    {
                        "operationId": op.get("id"),
                        "traceId": str(tid),
                        "createTime": int(ct) if ct is not None else 0,
                    }
                )
        if len(lst) < page_size:
            break
        page_index += 1
        if total is not None and len(records) >= total:
            break
    return records


def build_replay_selection_all_endpoints(
    session: requests.Session, begin_ms: int, end_ms: int
) -> dict[str, Any]:
    """Select the newest Servlet case per required OTA endpoint for BY_OPERATION replay."""
    assert_required_servlet_endpoints_recorded(session, begin_ms, end_ms)
    config_ops = fetch_agg_operations(session, begin_ms, end_ms)
    newest_by_endpoint: dict[str, dict[str, Any]] = {}
    for endpoint in REQUIRED_SERVLET_ENDPOINTS:
        op = _config_op_for_endpoint(config_ops, endpoint)
        if not op:
            continue
        recs = fetch_records_for_operation(session, op, begin_ms, end_ms)
        if not recs:
            continue
        newest = max(recs, key=lambda x: int(x.get("createTime") or 0))
        newest_by_endpoint[endpoint] = {
            "operationId": str(newest["operationId"]),
            "traceId": str(newest["traceId"]),
            "createTime": int(newest.get("createTime") or 0),
            "endpoint": endpoint,
        }
    missing = [ep for ep in REQUIRED_SERVLET_ENDPOINTS if ep not in newest_by_endpoint]
    if missing:
        pytest.fail(
            "cannot build replay selection — missing newest case for endpoints: "
            f"{missing}; have={sorted(newest_by_endpoint.keys())}"
        )
    flat = sorted(
        newest_by_endpoint.values(), key=lambda x: int(x.get("createTime") or 0), reverse=True
    )
    grouped: dict[str, list[str]] = {}
    for rec in flat:
        grouped.setdefault(str(rec["operationId"]), []).append(str(rec["traceId"]))
    operation_case_info_list = [
        {"operationId": oid, "replayIdList": list(dict.fromkeys(tids))}
        for oid, tids in grouped.items()
    ]
    return {
        "caseSourceFrom": begin_ms,
        "caseSourceTo": end_ms,
        "operationCaseInfoList": operation_case_info_list,
        "selectedRecordCount": len(flat),
    }


def create_replay_plan(
    session: requests.Session,
    selection: dict[str, Any],
    *,
    target_env: str = REPLAY_TARGET_ENV,
    source_env: str = REPLAY_SOURCE_ENV,
    replay_plan_type: int = 1,
) -> str:
    case_from, case_to = _ms_to_gmt8_strings(
        int(selection["caseSourceFrom"]), int(selection["caseSourceTo"])
    )
    n = int(selection.get("selectedRecordCount") or 1)
    body: dict[str, Any] = {
        "appId": APP_ID,
        "sourceEnv": source_env,
        "targetEnv": target_env,
        "operator": "ota-e2e-pytest",
        "replayPlanType": replay_plan_type,
        "planName": f"ota-e2e-pytest-{int(time.time())}",
        "caseSourceFrom": case_from,
        "caseSourceTo": case_to,
        "explicitCaseTimeRange": True,
        "caseSourceType": 1,
        "operationCaseInfoList": selection["operationCaseInfoList"],
        "enableMock": True,
        "caseCountLimit": min(50, max(5, n)),
    }
    r = session.post(
        f"{api_url().rstrip('/')}/api/createPlan",
        headers=sp_api_headers(session),
        json=body,
        timeout=120,
    )
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, dict):
        pytest.fail(f"createPlan invalid JSON: {r.text[:500]}")
    if data.get("result") != 1:
        pytest.fail(f"createPlan failed: {data}")
    plan_data = data.get("data")
    if not isinstance(plan_data, dict):
        pytest.fail(f"createPlan missing data: {data}")
    plan_id = plan_data.get("replayPlanId")
    if not plan_id:
        pytest.fail(f"createPlan missing replayPlanId: {data}")
    return str(plan_id)


def query_plan_statistics_row(session: requests.Session, plan_id: str) -> dict[str, Any] | None:
    r = session.post(
        f"{api_url().rstrip('/')}/api/report/queryPlanStatistics",
        headers=sp_api_headers(session),
        json={
            "appId": APP_ID,
            "planId": plan_id,
            "needTotal": True,
            "pageIndex": 1,
            "pageSize": 20,
        },
        timeout=60,
    )
    r.raise_for_status()
    inner = unwrap_body(r.json())
    lst = inner.get("planStatisticList") or []
    for item in lst:
        if isinstance(item, dict) and str(item.get("planId")) == str(plan_id):
            return item
    return None


_PLAN_STATUS_INFLIGHT = frozenset({0, 1, 5, 6, 7})  # INIT, RUNNING, CASE_LOADED, RERUNNING, PAUSED


def is_plan_inflight(plan: dict[str, Any]) -> bool:
    """True while a plan is in progress."""
    return int(plan.get("status") or 0) in _PLAN_STATUS_INFLIGHT


def is_plan_data_incomplete(plan: dict[str, Any]) -> bool:
    """True while the counts omit at least one case."""
    total = int(plan.get("totalCaseCount") or 0)
    if total == 0:
        return True
    settled = (
        int(plan.get("successCaseCount") or 0)
        + int(plan.get("failCaseCount") or 0)
        + int(plan.get("errorCaseCount") or 0)
    )
    return settled < total


def is_plan_finished(plan: dict[str, Any]) -> bool:
    """Stop polling after all cases reach a terminal state."""
    return not is_plan_inflight(plan) and not is_plan_data_incomplete(plan)


def poll_replay_plan_finished(session: requests.Session, plan_id: str) -> dict[str, Any]:
    deadline = time.time() + int(os.environ.get("OTA_REPLAY_POLL_TIMEOUT", "600"))
    last: dict[str, Any] | None = None
    interval = float(os.environ.get("E2E_POLL", os.environ.get("OTA_E2E_POLL_INTERVAL", "3")))
    while time.time() < deadline:
        plan = query_plan_statistics_row(session, plan_id)
        if plan:
            last = plan
            if is_plan_finished(plan):
                return plan
        time.sleep(interval)
    pytest.fail(f"Replay plan {plan_id} did not finish; last={last}")


def query_plan_statistic_report(session: requests.Session, plan_id: str) -> dict[str, Any]:
    r = session.post(
        f"{api_url().rstrip('/')}/api/report/queryPlanStatistic",
        headers=sp_api_headers(session),
        json={"appId": APP_ID, "planId": plan_id},
        timeout=60,
    )
    r.raise_for_status()
    return unwrap_body(r.json())
