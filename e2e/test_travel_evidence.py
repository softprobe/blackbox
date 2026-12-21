"""Offline fault cases for the live journey assertions."""

import json

import pytest

from travel_evidence import ORDER_CREATE, verify_http2_order_create, verify_travel_session
from travel_journey import (
    BOOK,
    BROWSER_SERVICE,
    DOCUMENT_NUMBER,
    ISSUE,
    ORDER,
    PAY,
    PAYMENT_AUTH,
    REST_SERVICE,
    SEARCH,
    BrowserJourneyResult,
    JourneyStep,
)

pytestmark = pytest.mark.unit


def _span(trace, span_id, service, name, kind, *, parent=None, request=None, response=None):
    attrs = {"session.id": "session-1", "http.response.status_code": 200}
    events = []
    if request is not None:
        events.append({"name": "http.request", "attributes": {"http.request.body": json.dumps(request)}})
    if response is not None:
        events.append({"name": "http.response", "attributes": {"http.response.body": json.dumps(response)}})
    return {
        "trace_id": trace,
        "span_id": span_id,
        "name": name,
        "service_name": service,
        "span_kind": kind,
        "parent_span_id": parent,
        "attributes": attrs,
        "events": events,
    }


def evidence():
    steps = []
    traces = {}
    for number, route in enumerate((SEARCH, BOOK, PAY, ORDER)):
        trace_id = f"trace-{number}"
        request = {"bookingId": "booking-1"}
        response = {"status": "SUCCESS"}
        steps.append(JourneyStep(route, route, trace_id, "web", 200, request, response))
        browser_request = request if route != PAY else {
            **request, "paymentDetails": {"cardNumber": "[REDACTED]", "cvv": "[REDACTED]"}
        }
        trace = [
            _span(trace_id, "web", BROWSER_SERVICE, "POST", "CLIENT"),
            _span(trace_id, "body", BROWSER_SERVICE, "softprobe.http.body.capture", "INTERNAL",
                  parent="web", request=browser_request, response=response),
            _span(trace_id, "rest", REST_SERVICE, f"POST {route}", "SERVER",
                  parent="web", request=request, response=response),
        ]
        if route == PAY:
            trace.extend([
                _span(trace_id, "payment", REST_SERVICE, f"POST {PAYMENT_AUTH}", "CLIENT",
                      parent="rest", request=request, response=response),
                _span(trace_id, "issue", REST_SERVICE, f"POST {ISSUE}", "CLIENT",
                      parent="rest", request={**request, "event": "TICKET_ISSUED"}, response=response),
            ])
        traces[trace_id] = trace
    return BrowserJourneyResult("session-1", tuple(steps), "", ""), traces


def _errors(journey, traces, **options):
    return verify_travel_session(journey, [span for trace in traces.values() for span in trace], traces, **options)


def test_complete_travel_session_passes():
    assert _errors(*evidence()) == []


@pytest.mark.parametrize("client_service", (BROWSER_SERVICE, "travel-ota-swift"))
def test_native_session_requires_the_attributed_client_and_its_payloads(client_service):
    journey, traces = evidence()
    for step in journey.steps:
        browser, body, *_ = traces[step.trace_id]
        browser["service_name"] = client_service
        browser["attributes"].update(body["attributes"], **{"url.path": step.route})
        browser["events"] = list(body["events"])
        traces[step.trace_id].remove(body)

    assert _errors(journey, traces, browser_payload_on_client=True, client_service=client_service) == []

    browser = traces[journey.steps[0].trace_id][0]
    browser["events"] = [ev for ev in browser["events"] if ev["name"] != "http.response"]
    errors = _errors(journey, traces, browser_payload_on_client=True, client_service=client_service)
    assert any("missing or mismatched response body" in error for error in errors)


def test_order_create_requires_approved_bodies_on_one_linked_http2_span():
    booking = JourneyStep(
        "book", BOOK, "trace-book", "browser", 200,
        {"flightId": "flight-123", "fareId": "fare-123"},
        {"bookingId": "order-123", "confirmationNumber": "confirm-123"},
    )
    rest = _span("trace-book", "rest", REST_SERVICE, f"POST {BOOK}", "SERVER", parent="browser")
    order = _span(
        "trace-book", "order", REST_SERVICE, f"POST {ORDER_CREATE}", "CLIENT", parent="rest",
        request={"IATA_OrderCreateRQ": {"Request": {
            "OfferRefID": "flight-123", "OfferItemRefID": "fare-123", "documentNumber": "[REDACTED]",
        }}},
        response={"IATA_OrderViewRS": {"Response": {"Order": {
            "OrderID": "order-123", "BookingRefID": "confirm-123", "documentNumber": "[REDACTED]",
        }}}},
    )
    order["attributes"]["network.protocol.version"] = "2"
    assert verify_http2_order_create(booking, [rest, order]) == []

    order["attributes"]["sp_target_request_json"] = DOCUMENT_NUMBER
    order["attributes"]["network.protocol.version"] = "1.1"
    order["parent_span_id"] = "unrelated"
    errors = verify_http2_order_create(booking, [rest, order])
    assert any("expected a successful HTTP/2 response" in error for error in errors)
    assert any("missing masking evidence" in error for error in errors)
    assert any("outside the browser and REST booking branch" in error for error in errors)
    assert all(DOCUMENT_NUMBER not in error for error in errors)


def test_missing_rest_payload_and_detached_backend_fail():
    journey, traces = evidence()
    server = traces["trace-1"][2]
    server["events"] = [ev for ev in server["events"] if ev["name"] != "http.response"]
    server["parent_span_id"] = None
    errors = _errors(journey, traces)
    assert any("REST SERVER span rest is outside the browser call" in error for error in errors)
    assert any("missing or mismatched response body fields status" in error for error in errors)


def test_leaked_http_body_attribute_in_span_attributes_fails():
    journey, traces = evidence()
    server = traces["trace-0"][2]
    server["attributes"]["http.request.body.content"] = '{"bookingId":"booking-1"}'
    errors = _errors(journey, traces)
    assert any("leaked HTTP body attributes" in error for error in errors)


def test_payment_success_does_not_substitute_for_issuance():
    journey, traces = evidence()
    issue = traces["trace-2"][-1]
    issue["events"] = [
        {"name": "http.request", "attributes": {"http.request.body": '{"bookingId":"booking-1"}'}},
        *[ev for ev in issue["events"] if ev["name"] != "http.request"],
    ]
    assert any("no TICKET_ISSUED evidence" in error for error in _errors(journey, traces))


def test_noisy_and_duplicate_spans_fail_without_logging_bodies():
    journey, traces = evidence()
    span = _span("trace-0", "noise", REST_SERVICE, "GET /metrics", "SERVER",
                 parent="rest", request={"secret": "FAKE-SENTINEL"})
    traces["trace-0"].extend([span, span])
    errors = _errors(journey, traces)
    assert any("Unexpected background HTTP span noise on /metrics" in error for error in errors)
    assert any("duplicate span IDs" in error for error in errors)
    assert not any("FAKE-SENTINEL" in error for error in errors)


@pytest.mark.parametrize("instrumentation", ("genai", "openinference"))
def test_agent_session_verifies_messages_tool_results_and_issuance(instrumentation):
    from travel_evidence import verify_agent_session

    traces = {}
    for action, route, request, response in (
        ("messages", SEARCH, {"fromCity": "LHR", "toCity": "CDG"}, {"flights": []}),
        ("approve", BOOK, {"fareId": "fare-1"}, {"bookingId": "booking-1", "confirmationNumber": "abc"}),
        ("pay", PAY, {"bookingId": "booking-1"}, {"bookingId": "booking-1", "status": "SUCCESS"}),
    ):
        trace_id = action
        booking = {
            "bookingId": "booking-1", "confirmationNumber": "abc",
            "paymentStatus": "PENDING" if action == "approve" else "PAID",
        }
        trace = [
            _span(trace_id, "web", "travel-web", f"POST /agent/api/sessions/s/{action}", "CLIENT"),
            _span(trace_id, "body", "travel-web", "softprobe.http.body.capture", "INTERNAL",
                  parent="web", request={"requestId": "review-1"}, response={"ok": True}),
            _span(trace_id, "agent", "travel-agent", f"POST /api/sessions/s/{action}", "SERVER",
                  parent="web", request={"requestId": "review-1"}, response={"booking": booking}),
            _span(trace_id, "rest", REST_SERVICE, f"POST {route}", "SERVER",
                  parent="agent", request=request, response=response),
        ]
        if action != "messages":
            trace.append(_span(trace_id, "order", REST_SERVICE, f"POST {ORDER}", "SERVER", parent="agent",
                               request={"confirmationNumber": "abc"}, response={"confirmationNumber": "abc"}))
        traces[trace_id] = trace
    generation = _span("messages", "generation", "travel-agent", "chat", "INTERNAL", parent="agent")
    native_openinference = instrumentation == "openinference"
    if native_openinference:
        generation["span_type"] = "generation"
        generation["attributes"].update({
            "openinference.span.kind": "LLM",
            "input.value": '{"messages":[{"role":"user","content":"Search"}]}',
            "output.value": '{"generations":[[{"message":{"tool_calls":[{"name":"travel_search"}]}}]]}',
        })
    else:
        generation["attributes"].update({
            "gen_ai.operation.name": "chat",
            "gen_ai.input.messages": '[{"role":"user","parts":[{"type":"text","content":"Search"}]}]',
            "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"reasoning","content":"Fare comparison"}]}]',
        })
    traces["messages"].append(generation)
    for number, tool in enumerate(("travel_search", "travel_prepare")):
        span = _span("messages", f"tool-{number}", "travel-agent", tool, "INTERNAL", parent="agent")
        if native_openinference:
            span["attributes"].update({
                "openinference.span.kind": "TOOL", "tool.name": tool,
                "input.value": '{"query":"synthetic"}', "output.value": '{"status":"ok"}',
            })
        else:
            span["attributes"].update({
                "gen_ai.tool.name": tool, "sp.input": '{"query":"synthetic"}', "sp.output": '{"status":"ok"}',
            })
        traces["messages"].append(span)
    notification = _span(
        "pay", "issue", REST_SERVICE, f"POST {ISSUE}", "CLIENT", parent="rest",
        request={"bookingId": "booking-1", "event": "TICKET_ISSUED"}, response={"delivered": True},
    )
    authorization = _span(
        "pay", "authorize", REST_SERVICE, f"POST {PAYMENT_AUTH}", "CLIENT", parent="rest",
        request={"bookingId": "booking-1"}, response={"authorized": True},
    )
    traces["pay"].extend((notification, authorization))
    spans = [span for trace in traces.values() for span in trace]
    kwargs = {
        "session_id": "session-1",
        "booking_id": "booking-1",
        "confirmation": "abc",
        "from_airport": "LHR",
        "to_airport": "CDG",
        "expect_reasoning": not native_openinference,
    }
    assert verify_agent_session(spans, traces, **kwargs) == []

    if not native_openinference:
        def verify_dedicated_reasoning():
            committed = [span for trace in traces.values() for span in trace]
            return verify_agent_session(committed, traces, **kwargs, expect_reasoning_span=True)

        assert "Missing committed Vercel reasoning span" in verify_dedicated_reasoning()
        reasoning = _span("messages", "summary", "travel-agent", "vercel-ai.generation.reasoning", "INTERNAL",
                          parent="generation")
        reasoning["attributes"].update({"sp.observation.type": "reasoning", "sp.output": '{"text":"Fare comparison"}'})
        traces["messages"].append(reasoning)
        assert verify_dedicated_reasoning() == []

        traces["messages"].append({**reasoning, "span_id": "duplicate-summary"})
        assert any("unexpected or repeated reasoning output" in error for error in verify_dedicated_reasoning())
        traces["messages"].pop()

        model_attrs = generation["attributes"]
        original_messages = model_attrs["gen_ai.output.messages"]
        messages = json.loads(original_messages)
        messages[0]["parts"].extend([
            {"type": "reasoning", "content": "Checked availability"},
            {"type": "reasoning", "content": " "},
            {"type": "reasoning", "encrypted": "opaque"},
        ])
        model_attrs["gen_ai.output.messages"] = json.dumps(messages)
        model_attrs["ai.response.reasoning"] = "Duplicate legacy representation"
        second = {**reasoning, "span_id": "second-summary", "attributes": {
            **reasoning["attributes"], "sp.output": '{"text":"Checked availability"}',
        }}
        traces["messages"].append(second)
        assert verify_dedicated_reasoning() == []
        second["attributes"]["sp.output"] = '{"text":"Unrecorded summary"}'
        errors = verify_dedicated_reasoning()
        assert any("unexpected or repeated reasoning output" in error for error in errors)
        assert all("Unrecorded summary" not in error for error in errors)
        traces["messages"].pop()
        assert any("missing reasoning children" in error for error in verify_dedicated_reasoning())

        model_attrs["gen_ai.output.messages"] = '[{"role":"assistant","parts":[{"type":"text","content":"Offer found"}]}]'
        model_attrs["ai.response.reasoning"] = "Fare comparison"
        assert verify_dedicated_reasoning() == []
        model_attrs["gen_ai.output.messages"] = original_messages
        del model_attrs["ai.response.reasoning"]

        reasoning["parent_span_id"] = "missing-generation"
        assert any("no generating model parent" in error for error in verify_dedicated_reasoning())
        reasoning["parent_span_id"] = "agent"
        assert any("no generating model parent" in error for error in verify_dedicated_reasoning())
        reasoning["parent_span_id"] = "generation"
        reasoning["trace_id"] = "pay"
        assert any("no generating model parent" in error for error in verify_dedicated_reasoning())
        reasoning["trace_id"] = "messages"
        reasoning["attributes"]["session.id"] = "other-session"
        assert any("no generating model parent" in error for error in verify_dedicated_reasoning())
        reasoning["attributes"]["session.id"] = "session-1"
        reasoning["attributes"]["sp.output"] = '{"text":" "}'
        assert any("no nonempty text" in error for error in verify_dedicated_reasoning())
        traces["messages"].remove(reasoning)

    duplicate = _span("pay", "duplicate", "travel-agent", "POST /api/sessions/{sid}/pay", "SERVER", parent="web")
    traces["pay"].append(duplicate)
    assert any("Expected one agent pay SERVER span, found 2" in error
               for error in verify_agent_session([*spans, duplicate], traces, **kwargs))
    traces["pay"].remove(duplicate)
    approval = traces["approve"][2]
    approval["events"] = []
    traces["approve"][3]["parent_span_id"] = "web"
    traces["pay"].pop(4)  # A successful payment must include its order verification.
    traces["messages"][3]["attributes"]["gen_ai.operation.name"] = "chat"
    generation["attributes"].pop("output.value" if native_openinference else "gen_ai.output.messages")
    notification["events"] = [ev for ev in notification["events"] if ev["name"] != "http.request"]
    authorization["events"] = [ev for ev in authorization["events"] if ev["name"] != "http.response"]
    errors = verify_agent_session(spans, traces, **kwargs)
    assert any("AI API or instrumentation on REST span" in error for error in errors)
    assert any("Agent approve span agent must connect" in error for error in errors)
    assert any("Agent approve span agent is missing the browser's review request ID" in error for error in errors)
    assert any("Agent approve span agent is missing the verified booking outcome" in error for error in errors)
    assert any("Agent pay span agent has no REST order verification descendant" in error for error in errors)
    assert any("incomplete input/output" in error for error in errors)
    assert any("TICKET_ISSUED evidence" in error for error in errors)
    assert any(PAYMENT_AUTH in error and "response body" in error for error in errors)
    if not native_openinference:
        assert any("reasoning but none was captured" in error for error in errors)
