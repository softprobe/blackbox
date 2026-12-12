"""Drive the published demo-ota classic journey and describe its observable evidence."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import urlsplit

from playwright.sync_api import Page

CLASSIC_OTA_IMAGE = (
    "docker.io/softprobe/demo-ota:v3.0.0-classic"
    "@sha256:46733240167ae65a1acde987367bbff0628876f378c127da1cbaa626783a6e4b"
)
SEARCH = "/api/flights/search"
BOOK = "/api/flights/book"
PAY = "/api/flights/payandissue"
ORDER = "/api/flights/orders/query"
ISSUE = "/v1/notifications/confirmation"
PAYMENT_AUTH = "/v1/payments/authorize"
BROWSER_SERVICE = "travel-ota-web"
REST_SERVICE = "travel-ota"
DOCUMENT_NUMBER = "SYNTHETIC123"

# Only the business calls used by this scenario need browser bodies.
BODY_ROUTES = [{"path": route, "method": "POST"} for route in (SEARCH, BOOK, PAY, ORDER)]


@dataclass(frozen=True)
class JourneyStep:
    name: str
    route: str
    trace_id: str
    browser_span_id: str
    status: int
    request_fields: dict[str, Any] = field(repr=False)
    response_fields: dict[str, Any] = field(repr=False)


@dataclass(frozen=True)
class BrowserJourneyResult:
    session_id: str
    steps: tuple[JourneyStep, ...]
    from_iso: str
    to_iso: str
    otlp_order_export_statuses: tuple[int, ...] = ()

    @property
    def trace_id(self) -> str:
        return self.steps[0].trace_id


class SearchUnavailable(RuntimeError):
    """The demo could not reach its default airline before any order mutation."""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _observe(
    page: Page,
    route: str,
    action: Callable[[], Any],
    *,
    navigates_to: str | None = None,
    stored_response: str | None = None,
) -> tuple[str, str, int, dict[str, Any], dict[str, Any]]:
    with page.expect_response(
        lambda response: response.request.method == "POST" and urlsplit(response.url).path == route,
        timeout=60_000,
    ) as observed:
        action()

    response = observed.value
    if not response.ok:
        if route == SEARCH and "Failed to get response from airline API" in response.text():
            raise SearchUnavailable(f"Demo airline was unavailable (HTTP {response.status})")
        raise RuntimeError(f"Travel OTA {route} returned HTTP {response.status}")

    traceparent = response.request.header_value("traceparent") or ""
    context = re.fullmatch(r"[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}", traceparent)
    if context is None or int(context[1], 16) == 0 or int(context[2], 16) == 0:
        raise RuntimeError(f"Browser {route} did not send valid W3C trace context")
    request = response.request.post_data_json
    if navigates_to and stored_response:
        # Classic search and booking immediately navigate, so Chromium can
        # discard its network response body before Playwright retrieves it.
        page.wait_for_url(navigates_to)
        payload = page.evaluate("(key) => JSON.parse(sessionStorage.getItem(key))", stored_response)
    else:
        payload = response.json()
    if not isinstance(request, dict) or not isinstance(payload, dict):
        raise RuntimeError(
            f"Travel OTA {route} expected JSON objects, got "
            f"request={type(request).__name__} and response={type(payload).__name__}"
        )
    return context[1], context[2], response.status, request, payload


def _fields(value: dict[str, Any], *names: str) -> dict[str, Any]:
    return {name: value[name] for name in names}


def drive_classic_journey(
    page: Page, app_origin: str, *, session_property: str = "__softprobeSession",
) -> BrowserJourneyResult:
    """Observe actual browser requests and outcomes without modifying demo traffic."""
    from_iso = _utc_now()
    page.goto(f"{app_origin}/index.html", wait_until="domcontentloaded", timeout=45_000)
    read_session = "name => window[name]?.sessionId"
    page.wait_for_function(read_session, arg=session_property, timeout=30_000)
    session_id = str(page.evaluate(read_session, session_property))

    page.locator("#fromCity").select_option("LHR")
    page.locator("#toCity").select_option("CDG")
    page.locator("#departureDate").fill((date.today() + timedelta(days=30)).isoformat())
    trace_id, span_id, status, request, search = _observe(
        page,
        SEARCH,
        page.get_by_role("button", name=re.compile("search", re.IGNORECASE)).click,
        navigates_to="**/list.html", stored_response="searchResults",
    )
    # Search can return a large offer list. Match the selected flight in the actual
    # captured response and keep the complete request as the expected input.
    page.locator("#flightList .btn-select").first.click()
    page.wait_for_url("**/detail.html")
    page.locator(".btn-book").first.click()
    page.wait_for_url("**/booking.html")
    for name, value in {
        "lastName": "Chen",
        "firstName": "Alex",
        "documentNumber": DOCUMENT_NUMBER,
    }.items():
        page.locator(f"[name=passenger_1_{name}]").fill(value)
    page.locator("[name=passenger_1_documentType]").select_option("PASSPORT")
    page.locator("#contactPhone").fill("+12025550123")
    page.locator("#contactEmail").fill("traveler@example.invalid")

    book_trace, book_span, book_status, book_request, booking = _observe(
        page, BOOK, page.get_by_role("button", name="Confirm Booking").click,
        navigates_to="**/payment.html", stored_response="bookingResult",
    )
    booking_id = booking["bookingId"]
    confirmation = booking["confirmationNumber"]
    if not booking_id or not confirmation:
        raise RuntimeError("Travel OTA booking did not return the booking and confirmation IDs")
    selected_flight = book_request["flightId"]
    if selected_flight not in _offer_ids(search):
        raise RuntimeError("The booked flight was absent from the browser's search response")
    steps = [
        JourneyStep("search", SEARCH, trace_id, span_id, status, request, {"flightId": selected_flight}),
        JourneyStep(
            "book", BOOK, book_trace, book_span, book_status,
            _fields(book_request, "flightId", "fareId"),
            _fields(booking, "bookingId", "confirmationNumber"),
        ),
    ]

    page.locator('.payment-method[onclick*="CREDIT_CARD"]').click()
    for selector, value in {
        "#cardHolderName": "Alex Chen",
        "#cardNumber": "4111111111111111",
        "#cardExpiry": "12/30",
        "#cardCvv": "123",
    }.items():
        page.locator(selector).fill(value)
    pay_trace, pay_span, pay_status, pay_request, payment = _observe(
        page, PAY, page.get_by_role("button", name="Pay Now").click,
    )
    page.locator("#successArea").wait_for(state="visible")
    if payment.get("status") != "SUCCESS" or payment.get("bookingId") != booking_id:
        raise RuntimeError("Travel OTA did not report payment success for the booked trip")
    steps.append(JourneyStep(
        "pay", PAY, pay_trace, pay_span, pay_status,
        _fields(pay_request, "bookingId", "amount", "currency"),
        _fields(payment, "status", "bookingId"),
    ))

    page.goto(f"{app_origin}/orders.html", wait_until="domcontentloaded")
    page.locator("#confirmationNumber").fill(confirmation)
    page.locator("#passengerLastName").fill("Chen")
    order_trace, order_span, order_status, order_request, order = _observe(
        page, ORDER, page.locator("#searchOrderForm button[type=submit]").click,
    )
    if order.get("confirmationNumber") != confirmation:
        raise RuntimeError("Travel OTA order lookup returned a different confirmation")
    page.locator("#orderContainer").wait_for(state="visible")
    steps.append(JourneyStep(
        "order lookup", ORDER, order_trace, order_span, order_status,
        _fields(order_request, "confirmationNumber"),
        _fields(order, "confirmationNumber", "status"),
    ))

    final_session = page.evaluate(read_session, session_property)
    if final_session != session_id:
        raise RuntimeError("Browser telemetry changed session ID during the trip")
    return BrowserJourneyResult(session_id, tuple(steps), from_iso, _utc_now())


def _offer_ids(value: Any) -> set[str]:
    if isinstance(value, dict):
        ids = {value["flightId"]} if isinstance(value.get("flightId"), str) else set()
        return ids.union(*(_offer_ids(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(_offer_ids(item) for item in value))
    return set()
