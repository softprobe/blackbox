"""E2E suite for Blackbox MCP session, trace, and span query parity."""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from math import ceil, floor
from typing import Any
from uuid import uuid4

import httpx
import pytest

from clients import AuthSession, McpClient, TheLakeClient
from conftest import BlackboxEnv
from runtime import LiveCaptureHandle
from travel_journey import REST_SERVICE, SEARCH

pytestmark = pytest.mark.e2e


@pytest.mark.parametrize("capture_source", ["host_agent", "otel_sdk"])
def test_mobile_semantic_actions_round_trip(
    capture_source: str,
    blackbox_env: BlackboxEnv,
    auth_session: AuthSession,
    thelake_client: TheLakeClient,
    mcp_client: McpClient,
) -> None:
    """Read back an Android action and its linked service calls from the committed trace."""
    sid = f"mobile-{uuid4().hex}"
    action_trace_id, invite_trace_id = uuid4().hex, uuid4().hex
    start = time.time_ns() - 1_000_000
    app_id = "com.softprobe.fixture.invite"
    target_id = f"{app_id}:id/password_input"
    invite_url = "http://fixture.example.test/api/invites"

    def span(trace_id: str, name: str, kind: int, attrs: dict[str, str]) -> dict[str, Any]:
        return {
            "traceId": trace_id,
            "spanId": uuid4().hex[:16],
            "name": name,
            "kind": kind,
            "startTimeUnixNano": str(start),
            "endTimeUnixNano": str(start + 1_000_000),
            "attributes": [
                {"key": key, "value": {"stringValue": value}}
                for key, value in {"sp.session.id": sid, **attrs}.items()
            ],
        }

    action = span(action_trace_id, "softprobe.ui.action", 1, {
        "sp.observation.type": "ui_action",
        "sp.ui.action.schema": "sp-ui-action-1",
        "sp.ui.action.platform": "android",
        "sp.ui.action.capture_source": capture_source,
        "sp.ui.action.payload": "sp.json:" + json.dumps({
            "schemaVersion": "sp-ui-action-1",
            "verb": {
                "name": "fill",
                "target": {"name": "Password", "testId": target_id},
                "value": {"kind": "secret", "slot": "INVITE_PASSWORD"},
            },
            "causedTraces": [
                {"traceId": invite_trace_id, "method": "POST", "url": invite_url, "status": 200},
            ],
        }),
    })
    invite = span(invite_trace_id, "POST /api/invites", 2, {
        "http.request.method": "POST", "url.full": invite_url, "http.response.status_code": "200",
    })
    email = span(invite_trace_id, "POST /v1/email/send", 3, {
        "http.request.method": "POST",
        "url.full": "http://mail.example.test/v1/email/send?opaque-token=should-not-appear",
        "http.response.status_code": "200",
    })
    email["parentSpanId"] = invite["spanId"]
    payload = {
        "resourceSpans": [{
            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": app_id}}]},
            "scopeSpans": [{"spans": [action, invite, email]}],
        }],
    }
    result = httpx.post(
        blackbox_env.traces_endpoint, json=payload, timeout=10,
        headers={"Authorization": f"Bearer {auth_session.agent_api_key}"},
    )
    result.raise_for_status()
    thelake_client.poll_session_spans(sid, predicate=lambda spans: len(spans) == 3)
    deadline = time.monotonic() + 25
    while True:
        timeline = mcp_client.call_tool("get_session_semantic_actions", {"session_id": sid, "format": "text"})
        if "downstream: POST /v1/email/send [200]" in timeline or time.monotonic() >= deadline:
            break
        time.sleep(0.25)
    assert f"Platform: android | Capture: {capture_source} | Bundle: {app_id}" in timeline
    assert f'[testId="{target_id}"] = <secret:INVITE_PASSWORD>' in timeline
    assert f"-> trace {invite_trace_id} POST /api/invites [200]" in timeline
    assert "downstream: POST /v1/email/send [200]" in timeline
    assert "should-not-appear" not in timeline

    structured = mcp_client.call_tool("get_session_semantic_actions", {"session_id": sid, "format": "json"})
    assert structured["actions"][0]["causedTraceIds"] == [invite_trace_id]
    assert structured["causedTraces"][invite_trace_id]["downstream"] == ["POST /v1/email/send [200]"]


def test_mcp_queries_match_ingested_session(
    live_capture_runtime: LiveCaptureHandle,
    captured_session,
    thelake_client: TheLakeClient,
    mcp_client: McpClient,
) -> None:
    """Verify MCP tools list, session/trace/span lookup, agents, prompts, and TheLake parity."""
    tools = mcp_client.list_tools()
    tool_names = {tool.get("name") for tool in tools}
    for required in (
        "whoami",
        "search_sessions",
        "get_session",
        "get_session_spans",
        "get_session_ui_recording",
        "search_spans",
        "search_traces",
        "get_trace",
        "get_span",
        "logs_by_session",
        "logs_by_trace",
        "list_services",
        "list_agents",
        "list_trace_tags",
        "list_trace_tag_values",
        "get_session_semantic_actions",
    ):
        assert required in tool_names, f"Missing required MCP tool {required!r}"
    assert "create_agent" not in tool_names, "Removed create_agent tool must not be exposed"

    cloud_only_tools = (
        "list_workspaces",
        "select_workspace",
        "list_ingestion_keys",
        "create_ingestion_key",
        "get_ingestion_key",
        "rotate_ingestion_key",
        "bootstrap_project",
    )
    assert tool_names.isdisjoint(cloud_only_tools)

    identity = mcp_client.whoami()
    assert identity.get("ok") is True

    services_payload = mcp_client.call_tool("list_services")
    services = (services_payload or {}).get("services")
    assert isinstance(services, list), f"Expected list from MCP list_services, got {services_payload}"

    agents_payload = mcp_client.list_agents()
    agents = (agents_payload or {}).get("agents")
    assert isinstance(agents, list), f"Expected list from MCP list_agents, got {agents_payload}"
    for agent_entry in agents:
        assert isinstance(agent_entry.get("name"), str) and agent_entry.get("source") == "telemetry", (
            f"Expected telemetry-derived {{name, source: 'telemetry'}} entry in list_agents, got {agent_entry}"
        )

    sid = captured_session.session_id
    target_trace_id = captured_session.trace_id
    assert target_trace_id

    def is_flight_search_span(span: dict[str, Any]) -> bool:
        return (
            span.get("trace_id") == target_trace_id
            and span.get("service_name") == REST_SERVICE
            and span.get("span_kind") == "SERVER"
            and SEARCH in str(span.get("name") or "")
            and span.get("status_code") in {"OK", "UNSET"}
        )

    thelake_spans = thelake_client.poll_session_spans(
        sid,
        from_iso=captured_session.from_iso,
        to_iso=captured_session.to_iso,
        predicate=lambda spans: any(is_flight_search_span(span) for span in spans),
    )
    assert thelake_spans

    session_payload = mcp_client.get_session(sid)
    assert session_payload.get("session_id") == sid
    assert session_payload.get("spans"), f"MCP get_session returned no spans for {sid}"

    mcp_spans = mcp_client.get_session_spans(sid)
    assert mcp_spans, f"MCP get_session_spans returned empty for {sid}"

    action_text = mcp_client.call_tool("get_session_semantic_actions", {"session_id": sid, "format": "text"})
    assert isinstance(action_text, str)
    assert action_text.startswith(f"Session: {sid}")
    assert "[FLOW 1]" in action_text and "-> trace " in action_text
    assert "get_trace(trace_id)" in action_text
    structured_actions = mcp_client.call_tool("get_session_semantic_actions", {"session_id": sid, "format": "json"})
    assert structured_actions["session_id"] == sid and structured_actions["actions"]
    assert any(
        (span.get("session_id") or (span.get("attributes") or {}).get("session.id")) == sid
        for span in mcp_spans
    )

    thelake_span_ids = {s.get("span_id") for s in thelake_spans if s.get("span_id")}
    mcp_span_ids = {s.get("span_id") for s in mcp_spans if s.get("span_id")}
    assert thelake_span_ids & mcp_span_ids, "Expected overlapping span_ids between TheLake and MCP"

    trace_payload = mcp_client.get_trace(target_trace_id)
    trace_spans = trace_payload.get("spans") or []
    assert any("/api/flights/search" in str(s.get("name") or "") for s in trace_spans), (
        f"Expected POST /api/flights/search in MCP get_trace({target_trace_id})"
    )

    first_span = mcp_spans[0]
    if first_span.get("span_id"):
        span_payload = mcp_client.get_span(
            first_span["span_id"],
            trace_id=first_span.get("trace_id"),
        )
        assert span_payload

    now = datetime.now(timezone.utc)
    from_time = (now - timedelta(hours=1)).isoformat()
    to_time = (now + timedelta(minutes=5)).isoformat()
    sessions_payload = mcp_client.search_sessions(
        query=sid, from_time=from_time, to_time=to_time, limit=50
    )
    items = (sessions_payload or {}).get("items") or []
    assert any(item.get("session_id") == sid for item in items), (
        f"Expected captured session {sid} in MCP search_sessions results"
    )

    search_spans_payload = mcp_client.call_tool(
        "search_spans",
        {
            "from_time": captured_session.from_iso,
            "to_time": captured_session.to_iso,
            "session_id": sid,
            "trace_id": target_trace_id,
            "limit": 50,
        },
    )
    searched_spans = (search_spans_payload or {}).get("items") or (search_spans_payload or {}).get("spans") or []
    assert searched_spans and all(
        s.get("trace_id") == target_trace_id and s.get("session_id") == sid
        for s in searched_spans
    ), f"Expected only trace {target_trace_id} from session {sid} in MCP search_spans results"
    assert any(
        "/api/flights/search" in str(s.get("name") or "")
        for s in searched_spans
    ), f"Expected the flight search server span in MCP search_spans for {target_trace_id}"

    search_span = next(span for span in thelake_spans if is_flight_search_span(span))
    filters = {
        "from_time": captured_session.from_iso,
        "to_time": captured_session.to_iso,
        "session_id": sid,
        "trace_id": target_trace_id,
        "name": search_span["name"],
        "service": REST_SERVICE,
        "status": search_span["status_code"].lower(),
    }
    matches = mcp_client.call_tool("search_spans", filters)["items"]
    assert any(span["span_id"] == search_span["span_id"] for span in matches)
    for field, value in (
        ("name", "no such span name"),
        ("service", "no-such-service"),
        ("status", "error"),
    ):
        result = mcp_client.call_tool("search_spans", {**filters, field: value})
        assert result["items"] == [], f"search_spans ignored the {field} filter"

    trace_tags_payload = mcp_client.call_tool(
        "list_trace_tags", {"from_time": from_time, "to_time": to_time}
    )
    assert isinstance((trace_tags_payload or {}).get("tagNames"), list), (
        f"Expected tagNames list from list_trace_tags, got {trace_tags_payload!r}"
    )
    service_values_payload = mcp_client.call_tool(
        "list_trace_tag_values",
        {"tag": "service.name", "from_time": from_time, "to_time": to_time},
    )
    service_values = (service_values_payload or {}).get("tagValues") or []
    assert any(
        val in ("travel-ota", "travel-ota-web")
        or (isinstance(val, dict) and val.get("value") in ("travel-ota", "travel-ota-web"))
        for val in service_values
    ), f"Expected travel-ota service in list_trace_tag_values('service.name'), got {service_values!r}"

    prompts = mcp_client._rpc("prompts/list", {})
    assert any(pr.get("name") == "generate_e2e_test" for pr in (prompts or {}).get("prompts") or [])
    rendered = mcp_client._rpc(
        "prompts/get",
        {
            "name": "generate_e2e_test",
            "arguments": {
                "session_id": sid,
                "platform": "web",
                "target_url": live_capture_runtime.demo_url,
            },
        },
    )
    prompt_text = rendered["messages"][0]["content"]["text"]
    assert "get_session_semantic_actions" in prompt_text
    assert sid in prompt_text

    # Tempo accepts whole seconds. Keep the final partial second in the query.
    start = floor(datetime.fromisoformat(captured_session.from_iso).timestamp())
    end = ceil(datetime.fromisoformat(captured_session.to_iso).timestamp())
    trace_search_args = {
        "query": f'{{ resource.service.name = "{REST_SERVICE}" }}',
        "start": str(start),
        "end": str(end),
        "limit": 20,
    }
    expected = {step.trace_id for step in captured_session.steps}
    # The browser finishing its last request does not mean the backend spans
    # for that request are committed and visible to TraceQL yet.
    deadline = time.monotonic() + 25.0
    while True:
        trace_search = mcp_client.call_tool("search_traces", trace_search_args)
        returned = {trace.get("traceID") for trace in (trace_search or {}).get("traces") or []}
        missing = expected - returned
        if not missing:
            break
        remaining = deadline - time.monotonic()
        assert remaining > 0, f"MCP search_traces missed business traces {sorted(missing)}"
        time.sleep(min(0.75, remaining))

    sem = mcp_client.call_tool(
        "get_session_semantic_actions",
        {"session_id": sid, "format": "json"},
    )
    assert sem.get("session_id") == sid
    assert isinstance(sem.get("actions"), list) and len(sem["actions"]) >= 1
