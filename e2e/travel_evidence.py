"""Verify the complete demo-ota journey against the committed session spans."""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import urlsplit

from invariants import (
    LEGACY_HTTP_BODY_ATTRIBUTES,
    _status_of,
    canonical_http_event_body,
    verify_capture_session_spans,
)
from travel_journey import (
    BOOK, BROWSER_SERVICE, DOCUMENT_NUMBER, ISSUE, ORDER, PAY, PAYMENT_AUTH, REST_SERVICE, SEARCH,
    BrowserJourneyResult, JourneyStep,
)

ORDER_CREATE = "/ndc/v21.3/ordercreate"
VERCEL_REASONING = "vercel-ai.generation.reasoning"

NOISE_PATHS = {
    "/favicon.ico",
    "/health",
    "/healthz",
    "/readyz",
    "/metrics",
    "/api/status",
    "/agent/api/status",
    "/v1/traces",
    "/v1/logs",
}


def span_path(span: Mapping[str, Any]) -> str:
    attrs = span.get("attributes") or {}
    for value in (
        attrs.get("url.path"),
        attrs.get("http.target"),
        attrs.get("url.full"),
        attrs.get("http.url"),
        attrs.get("http.route"),
        span.get("name"),
    ):
        if isinstance(value, str):
            path = urlsplit(value.split()[-1]).path if value.split() else ""
            if path.startswith("/"):
                return path
    return ""


def _body(span: Mapping[str, Any], direction: str) -> Any:
    content = canonical_http_event_body(span, direction)
    if isinstance(content, str):
        try:
            return json.loads(content)
        except ValueError:
            return None
    return content


def _contains_fields(value: Any, expected: Mapping[str, Any]) -> bool:
    return isinstance(value, dict) and all(
        key in value
        and (
            _contains_fields(value[key], field)
            if isinstance(field, dict)
            else value[key] == field
        )
        for key, field in expected.items()
    )


def _contains_object(value: Any, expected: Mapping[str, Any]) -> bool:
    if isinstance(value, dict):
        return _contains_fields(value, expected) or any(
            _contains_object(child, expected) for child in value.values()
        )
    if isinstance(value, list):
        return any(_contains_object(child, expected) for child in value)
    return False


def _check_payload(
    span: Mapping[str, Any],
    step_name: str,
    request: Mapping[str, Any],
    response: Mapping[str, Any],
) -> list[str]:
    attrs = span.get("attributes") or {}
    leaked = sorted(k for k in LEGACY_HTTP_BODY_ATTRIBUTES if k in attrs)
    errors = [
        f"{step_name}: {span.get('span_id')} missing or mismatched {direction} body fields {', '.join(expected)}"
        for direction, expected in (("request", request), ("response", response))
        if not _contains_object(_body(span, direction), expected)
    ]
    if leaked:
        errors.append(
            f"{step_name}: {span.get('span_id')} leaked HTTP body attributes into span.attributes: {leaked}"
        )
    return errors


def _is_descendant(span: Mapping[str, Any], ancestor_id: str, by_id: Mapping[str, Any]) -> bool:
    seen = set()
    parent = span.get("parent_span_id")
    while parent and parent not in seen:
        if parent == ancestor_id:
            return True
        seen.add(parent)
        parent = by_id.get(parent, {}).get("parent_span_id")
    return False


def verify_http2_order_create(booking: JourneyStep, trace: Sequence[Mapping[str, Any]]) -> list[str]:
    """Check the stored HTTP/2 exchange against the browser's actual booking."""
    clients = [
        span for span in trace
        if span.get("span_kind") == "CLIENT" and span_path(span) == ORDER_CREATE
    ]
    prefix = f"OrderCreate trace={booking.trace_id}"
    if len(clients) != 1:
        return [f"{prefix}: expected one client span, found {len(clients)}"]
    span = clients[0]
    prefix += f" span={span.get('span_id')}"
    by_id = {item.get("span_id"): item for item in trace}
    servers = [
        item for item in trace
        if item.get("service_name") == REST_SERVICE and item.get("span_kind") == "SERVER"
        and span_path(item) == BOOK and _is_descendant(item, booking.browser_span_id, by_id)
    ]
    errors = []
    if len(servers) != 1 or not _is_descendant(span, servers[0]["span_id"], by_id):
        errors.append(f"{prefix}: client span is outside the browser and REST booking branch")
    attrs = span.get("attributes") or {}
    if span.get("trace_id") != booking.trace_id or span.get("service_name") != REST_SERVICE:
        errors.append(f"{prefix}: client span belongs to a different booking trace or service")
    if str(attrs.get("network.protocol.version")) not in {"2", "2.0"} or _status_of(span) != 200:
        errors.append(f"{prefix}: expected a successful HTTP/2 response")

    request = _body(span, "request")
    response = _body(span, "response")
    expected = {"IATA_OrderCreateRQ": {"Request": {}}}
    if not _contains_fields(request, expected) or any(
        not _contains_object(request, {ndc_field: booking.request_fields[web_field]})
        for ndc_field, web_field in (("OfferRefID", "flightId"), ("OfferItemRefID", "fareId"))
    ):
        errors.append(f"{prefix}: request body lacks the selected offer and fare")
    expected = {"IATA_OrderViewRS": {"Response": {"Order": {
        "OrderID": booking.response_fields["bookingId"],
        "BookingRefID": booking.response_fields["confirmationNumber"],
    }}}}
    if not _contains_fields(response, expected):
        errors.append(f"{prefix}: response body lacks the returned order and confirmation")
    leaked_document = DOCUMENT_NUMBER in json.dumps(attrs) or DOCUMENT_NUMBER in json.dumps(
        span.get("events") or []
    )
    leaked_body_attrs = sorted(k for k in LEGACY_HTTP_BODY_ATTRIBUTES if k in attrs)
    if leaked_body_attrs:
        errors.append(
            f"{prefix}: leaked HTTP body attributes into span.attributes: {leaked_body_attrs}"
        )
    for direction, body in (("request", request), ("response", response)):
        if not _contains_object(body, {"documentNumber": "[REDACTED]"}) or (
            leaked_document or f"sp_target_{direction}_json" in attrs
        ):
            errors.append(f"{prefix}: {direction} document number is missing masking evidence")
    return errors


def _check_payment_outcome(
    booking_id: str,
    trace: Sequence[Mapping[str, Any]],
    by_id: Mapping[str, Mapping[str, Any]],
    server_id: str,
    prefix: str,
) -> list[str]:
    errors = []
    for route in (PAYMENT_AUTH, ISSUE):
        downstream = [
            span for span in trace
            if span.get("service_name") == REST_SERVICE
            and span.get("span_kind") == "CLIENT"
            and span_path(span) == route
            and _is_descendant(span, server_id, by_id)
        ]
        if len(downstream) != 1:
            errors.append(f"{prefix}: expected one {route} client span; found {len(downstream)}")
            continue
        span = downstream[0]
        attrs = _body(span, "request")
        if not _contains_fields(attrs, {"bookingId": booking_id}):
            errors.append(f"{prefix}: {route} is missing the booked trip in its request body")
        if not (200 <= (_status_of(span) or 0) < 300):
            errors.append(f"{prefix}: {route} did not record a successful status")
        if _body(span, "response") is None and _status_of(span) != 204:
            errors.append(f"{prefix}: {route} did not capture a response body")
        if route == ISSUE and (not isinstance(attrs, dict) or "TICKET_ISSUED" not in attrs.values()):
            errors.append(f"{prefix}: {route} has no TICKET_ISSUED evidence")
    return errors


def verify_travel_session(
    journey: BrowserJourneyResult,
    session_spans: Sequence[Mapping[str, Any]],
    traces: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    browser_payload_on_client: bool = False,
    client_service: str = BROWSER_SERVICE,
) -> list[str]:
    """Compare persisted evidence to the browser's actual actions and HTTP outcomes."""
    errors = verify_capture_session_spans(session_spans, journey.session_id)
    if tuple(step.route for step in journey.steps) != (SEARCH, BOOK, PAY, ORDER):
        errors.append("Expected search, booking, pay-and-issue and order lookup in order")
    if len({step.trace_id for step in journey.steps}) != len(journey.steps):
        errors.append("Business HTTP actions did not create distinct traces")
    session_trace_ids = {item.get("trace_id") for item in session_spans}
    for span in session_spans:
        if span.get("span_kind") in {"CLIENT", "SERVER"} and (
            (path := span_path(span)) in NOISE_PATHS or path.startswith("/static/")
        ):
            errors.append(f"Unexpected background HTTP span {span.get('span_id')} on {path}")

    for step in journey.steps:
        prefix = f"{step.name} trace={step.trace_id}"
        if step.trace_id not in session_trace_ids:
            errors.append(f"{prefix}: browser trace missing from session {journey.session_id}")
        trace = traces.get(step.trace_id, ())
        by_id = {span.get("span_id"): span for span in trace}
        duplicates = [span_id for span_id, count in Counter(s.get("span_id") for s in trace).items() if count > 1]
        if duplicates:
            errors.append(f"{prefix}: duplicate span IDs {duplicates}")

        browser = by_id.get(step.browser_span_id)
        if browser is None or browser.get("service_name") != client_service or browser.get("span_kind") != "CLIENT":
            errors.append(f"{prefix}: missing browser CLIENT span {step.browser_span_id}")
            continue
        if _status_of(browser) != step.status:
            errors.append(f"{prefix}: browser CLIENT status differs from HTTP {step.status}")

        payloads = [
            span for span in trace
            if span.get("name") == "softprobe.http.body.capture"
            and span.get("parent_span_id") == step.browser_span_id
        ]
        if browser_payload_on_client:
            body_span = browser
            if payloads or span_path(browser) != step.route:
                errors.append(f"{prefix}: expected browser bodies on the CLIENT span for {step.route}")
        elif len(payloads) != 1:
            body_span = None
            errors.append(f"{prefix}: expected one browser body span; found {len(payloads)}")
        else:
            body_span = payloads[0]
        if body_span is not None:
            browser_request = step.request_fields
            if step.route == PAY:
                browser_request = {
                    **browser_request,
                    "paymentDetails": {"cardNumber": "[REDACTED]", "cvv": "[REDACTED]"},
                }
            errors.extend(_check_payload(body_span, prefix, browser_request, step.response_fields))

        backend_spans = [
            span for span in trace
            if span.get("service_name") == REST_SERVICE
            and span.get("span_kind") == "SERVER"
            and span_path(span) == step.route
        ]
        if len(backend_spans) != 1:
            errors.append(f"{prefix}: expected one REST SERVER span; found {len(backend_spans)}")
            continue
        server = backend_spans[0]
        server_id = server.get("span_id")
        if _status_of(server) != step.status:
            errors.append(f"{prefix}: REST SERVER status differs from HTTP {step.status}")
        if not _is_descendant(server, step.browser_span_id, by_id):
            errors.append(f"{prefix}: REST SERVER span {server_id} is outside the browser call")
        errors.extend(_check_payload(server, prefix, step.request_fields, step.response_fields))

        if step.route == PAY:
            errors.extend(_check_payment_outcome(step.request_fields["bookingId"], trace, by_id, server_id, prefix))
    return errors


def verify_user_actions(journey: BrowserJourneyResult, spans: Sequence[Mapping[str, Any]]) -> list[str]:
    linked_calls = set()
    payment_inputs = []
    for span in spans:
        if span.get("name") != "softprobe.ui.action" or span.get("service_name") != BROWSER_SERVICE:
            continue
        body = (span.get("attributes") or {}).get("sp.ui.action.payload")
        if not isinstance(body, str):
            continue
        action = json.loads(body)
        verb = action["verb"]
        if verb["name"] == "click":
            linked_calls.update((link["traceId"], link.get("spanId")) for link in action["causedTraces"])
        elif verb["name"] == "fill" and action["startPath"] == "/payment.html":
            payment_inputs.append(verb["value"]["kind"])
    errors = [
        f"{step.name} trace={step.trace_id}: no browser click linked to {step.browser_span_id}"
        for step in journey.steps if (step.trace_id, step.browser_span_id) not in linked_calls
    ]
    if not payment_inputs or "literal" in payment_inputs:
        errors.append("Expected masked payment inputs in browser actions")
    return errors


def _has_content(attrs: Mapping[str, Any], *keys: str) -> bool:
    for key in keys:
        value = attrs.get(key)
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except ValueError:
                value = value.strip()
        if value:
            return True
    return False


def _reasoning_in(value: Any) -> bool:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return False
    if isinstance(value, dict):
        if value.get("type") in ("reasoning", "thinking") and any(
            value.get(key) for key in ("text", "content", "summary")
        ):
            return True
        return any(_reasoning_in(child) for child in value.values())
    if isinstance(value, list):
        return any(_reasoning_in(child) for child in value)
    return False


def _reasoning_text(value: Any) -> str | None:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return None
    if isinstance(value, dict) and isinstance(text := value.get("text"), str) and text.strip():
        return text
    return None


def _vercel_reasoning_parts(attrs: Mapping[str, Any]) -> list[str]:
    messages = attrs.get("gen_ai.output.messages")
    if isinstance(messages, str):
        try:
            messages = json.loads(messages)
        except ValueError:
            messages = None
    parts = []
    for message in messages if isinstance(messages, list) else ():
        if not isinstance(message, dict) or message.get("role") != "assistant" or not isinstance(message.get("parts"), list):
            continue
        for part in message["parts"]:
            if isinstance(part, dict) and part.get("type") == "reasoning":
                content = part.get("content")
                if isinstance(content, str) and content.strip():
                    parts.append(content)
    if parts:
        return parts
    legacy = attrs.get("ai.response.reasoning")
    return [legacy] if isinstance(legacy, str) and legacy.strip() else []


def _span_session(span: Mapping[str, Any]) -> str | None:
    attrs = span.get("attributes") or {}
    return span.get("session_id") or attrs.get("session.id") or attrs.get("sp.session.id")


def _verify_vercel_reasoning(
    trace_id: str,
    session_id: str,
    models: Mapping[str, Mapping[str, Any]],
    children: Sequence[Mapping[str, Any]],
) -> list[str]:
    errors = []
    observed = {span_id: Counter() for span_id in models}
    for child in children:
        span_id = child.get("span_id")
        parent_id = child.get("parent_span_id")
        if parent_id == span_id or parent_id not in models or any(
            span.get("trace_id") != trace_id or _span_session(span) != session_id
            for span in (child, models[parent_id])
        ):
            errors.append(f"Vercel reasoning span {span_id} has no generating model parent in its trace and session")
            continue
        attrs = child.get("attributes") or {}
        if str(attrs.get("sp.observation.type") or child.get("span_type") or "").lower() != "reasoning":
            errors.append(f"Vercel reasoning span {span_id} has an unexpected observation type")
        text = _reasoning_text(attrs.get("sp.output"))
        if text is None:
            errors.append(f"Vercel reasoning span {span_id} has no nonempty text in sp.output")
        else:
            observed[parent_id][text] += 1

    for parent_id, model in models.items():
        expected = Counter(_vercel_reasoning_parts(model.get("attributes") or {}))
        if observed[parent_id] - expected:
            errors.append(f"Vercel generation span {parent_id} has unexpected or repeated reasoning output")
        if expected - observed[parent_id]:
            errors.append(f"Vercel generation span {parent_id} is missing reasoning children for recorded model output")
    return errors


def _verify_agent_checkout(
    rest_span: Mapping[str, Any],
    by_id: Mapping[str, Mapping[str, Any]],
    browser_calls: Mapping[str, Mapping[str, Any]],
    *,
    action: str,
    booking_id: str,
    confirmation: str,
    payment_status: str,
) -> list[str]:
    suffix = f"/{action}"
    candidates = [
        span for span in by_id.values()
        if span.get("service_name") == "travel-agent" and span.get("span_kind") == "SERVER"
        and span_path(span).endswith(suffix)
    ]
    if len(candidates) != 1:
        return [f"Expected one agent {action} SERVER span, found {len(candidates)} on {rest_span.get('trace_id')}"]

    agent = candidates[0]
    agent_id = agent["span_id"]
    browser_id = agent.get("parent_span_id")
    browser = browser_calls.get(browser_id, {})
    errors = []
    if not span_path(browser).endswith(suffix) or not _is_descendant(rest_span, agent_id, by_id):
        errors.append(f"Agent {action} span {agent_id} must connect the browser action to its REST operation")
    if not any(
        span.get("service_name") == REST_SERVICE and span.get("span_kind") == "SERVER"
        and span_path(span) == ORDER and _is_descendant(span, agent_id, by_id)
        for span in by_id.values()
    ):
        errors.append(f"Agent {action} span {agent_id} has no REST order verification descendant")

    browser_body = next((
        _body(span, "request") for span in by_id.values()
        if span.get("name") == "softprobe.http.body.capture" and span.get("parent_span_id") == browser_id
    ), None)
    request_id = browser_body.get("requestId") if isinstance(browser_body, dict) else None
    if not request_id or not _contains_fields(_body(agent, "request"), {"requestId": request_id}):
        errors.append(f"Agent {action} span {agent_id} is missing the browser's review request ID")
    expected_booking = {"bookingId": booking_id, "confirmationNumber": confirmation, "paymentStatus": payment_status}
    if not _contains_fields(_body(agent, "response"), {"booking": expected_booking}):
        errors.append(f"Agent {action} span {agent_id} is missing the verified booking outcome in its response")
    return errors


def verify_agent_session(
    session_spans: Sequence[Mapping[str, Any]],
    traces: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    session_id: str,
    booking_id: str,
    confirmation: str,
    from_airport: str,
    to_airport: str,
    expect_reasoning: bool = False,
    expect_reasoning_span: bool = False,
) -> list[str]:
    """Apply the same stored-evidence checks to a published demo-ota AI flavor."""
    errors = verify_capture_session_spans(session_spans, session_id)
    if not session_spans:
        return errors

    agent_service = "travel-agent"
    chat_service = "travel-web"
    stages: set[str] = set()
    tools: set[str] = set()
    generations = 0
    reasoning = False
    dedicated_reasoning = False
    expected_fields = {
        SEARCH: ({"fromCity": from_airport, "toCity": to_airport}, {}),
        BOOK: ({}, {"bookingId": booking_id, "confirmationNumber": confirmation}),
        ORDER: ({"confirmationNumber": confirmation}, {"confirmationNumber": confirmation}),
        PAY: ({"bookingId": booking_id}, {"bookingId": booking_id, "status": "SUCCESS"}),
    }
    for trace_id, trace in traces.items():
        by_id = {span.get("span_id"): span for span in trace}
        generation_spans = {}
        reasoning_spans = []
        if len(by_id) != len(trace):
            errors.append(f"Trace {trace_id} has duplicate span IDs")
        browser_calls = {
            span.get("span_id"): span
            for span in trace
            if span.get("service_name") == chat_service
            and span.get("span_kind") == "CLIENT"
            and span_path(span).startswith("/agent/api/sessions/")
        }
        agent_ids = {
            span.get("span_id")
            for span in trace if span.get("service_name") == agent_service
        }
        for span in trace:
            path = span_path(span)
            attrs = span.get("attributes") or {}
            service = span.get("service_name")
            span_id = span.get("span_id")
            if span.get("span_kind") in {"CLIENT", "SERVER"} and (
                path in NOISE_PATHS or path.startswith("/static/")
            ):
                errors.append(f"Unexpected background HTTP span {span_id} on {path}")
            if service == REST_SERVICE:
                if path.startswith(("/agent/api/", "/api/sessions")) or any(key.startswith("gen_ai.") for key in attrs):
                    errors.append(f"AI API or instrumentation on REST span {span_id}")
                if path in expected_fields and span.get("span_kind") == "SERVER":
                    stages.add(path)
                    for ancestor in (browser_calls, agent_ids):
                        if not any(_is_descendant(span, ancestor_id, by_id) for ancestor_id in ancestor):
                            errors.append(f"REST span {span_id} on {path} is missing a browser or agent ancestor")
                            break
                    for browser_id in browser_calls:
                        if _is_descendant(span, browser_id, by_id) and not any(
                            child.get("name") == "softprobe.http.body.capture"
                            and child.get("parent_span_id") == browser_id
                            and _body(child, "request") is not None
                            and _body(child, "response") is not None
                            for child in trace
                        ):
                            errors.append(f"Browser call {browser_id} has incomplete HTTP payload evidence")
                    errors.extend(_check_payload(span, path, *expected_fields[path]))
                    if path in (BOOK, PAY):
                        action, payment_status = ("approve", "PENDING") if path == BOOK else ("pay", "PAID")
                        errors.extend(_verify_agent_checkout(
                            span, by_id, browser_calls, action=action, booking_id=booking_id,
                            confirmation=confirmation, payment_status=payment_status,
                        ))
                    if path == PAY:
                        errors.extend(_check_payment_outcome(
                            booking_id, trace, by_id, span_id, f"pay trace={trace_id}",
                        ))
            if service != agent_service:
                continue

            span_type = str(span.get("span_type") or attrs.get("sp.observation.type") or "").lower()
            tool_name = attrs.get("gen_ai.tool.name") or attrs.get("sp.tool.name") or attrs.get("ai.toolCall.name")
            openinference_kind = attrs.get("openinference.span.kind")
            if not tool_name and openinference_kind == "TOOL":
                tool_name = attrs.get("tool.name")
            if isinstance(tool_name, str):
                tools.add(tool_name)
                if not (
                    _has_content(attrs, "sp.input", "gen_ai.tool.call.arguments", "ai.toolCall.args", "input.value")
                    and _has_content(attrs, "sp.output", "gen_ai.tool.call.result", "ai.toolCall.result", "output.value")
                ):
                    errors.append(f"Tool span {span_id} has incomplete input/output evidence")
            elif span_type == "generation" or attrs.get("gen_ai.operation.name") in {"chat", "generate_content", "text_completion"}:
                generations += 1
                if expect_reasoning_span:
                    generation_spans[span_id] = span
                native_messages = openinference_kind == "LLM" and _has_content(attrs, "input.value") and _has_content(attrs, "output.value")
                if not (
                    native_messages or (
                        _has_content(attrs, "sp.input", "gen_ai.input.messages", "ai.prompt", "ai.prompt.messages", "llm.input_messages.0.message.content")
                        and _has_content(attrs, "sp.output", "gen_ai.output.messages", "ai.response.text", "ai.response.toolCalls", "llm.output_messages.0.message.content")
                    )
                ):
                    errors.append(f"Generation span {span_id} has incomplete input/output evidence")

            name = str(span.get("name") or "").lower()
            if expect_reasoning_span and name == VERCEL_REASONING:
                reasoning_spans.append(span)
            recorded_reasoning = _reasoning_in(attrs.get("gen_ai.output.messages")) or _has_content(
                attrs, "ai.response.reasoning", "gen_ai.completion.0.reasoning_content"
            )
            if name.endswith((".reasoning", ".thinking")) or span_type == "reasoning":
                if not (_has_content(attrs, "sp.output", "output.value") or recorded_reasoning):
                    errors.append(f"Reasoning span {span_id} has no captured output")
                else:
                    reasoning = True
            reasoning |= recorded_reasoning

        if expect_reasoning_span:
            dedicated_reasoning |= bool(reasoning_spans)
            errors.extend(_verify_vercel_reasoning(trace_id, session_id, generation_spans, reasoning_spans))

    errors.extend(f"Missing REST stage {path}" for path in expected_fields if path not in stages)
    if not generations:
        errors.append("Missing agent generation spans")
    for required in ("travel_search", "travel_prepare"):
        if required not in tools:
            errors.append(f"Missing agent tool {required}")
    if expect_reasoning and not reasoning:
        errors.append("Provider emitted reasoning but none was captured")
    if expect_reasoning_span and not dedicated_reasoning:
        errors.append("Missing committed Vercel reasoning span")
    return errors
