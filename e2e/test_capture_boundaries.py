"""E2E tests for Blackbox ingest auth enforcement and HTTP error boundaries."""

from __future__ import annotations

import json
import re
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import httpx
import pytest

from clients import AuthSession, McpClient, TheLakeClient, extract_spans_payload
from conftest import BlackboxEnv
from runtime import LiveCaptureHandle

pytestmark = pytest.mark.e2e

_MINIMAL_OTLP_TRACES_PAYLOAD = {
    "resourceSpans": [
        {
            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "e2e-auth-probe"}}]},
            "scopeSpans": [
                {
                    "scope": {"name": "e2e"},
                    "spans": [
                        {
                            "traceId": "0102030405060708090a0b0c0d0e0f10",
                            "spanId": "0102030405060708",
                            "name": "e2e-auth-probe",
                            "kind": 1,
                            "startTimeUnixNano": "1700000000000000000",
                            "endTimeUnixNano": "1700000000001000000",
                        }
                    ],
                }
            ],
        }
    ]
}

_MINIMAL_OTLP_LOGS_PAYLOAD = {
    "resourceLogs": [
        {
            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "e2e-auth-probe"}}]},
            "scopeLogs": [
                {
                    "scope": {"name": "e2e"},
                    "logRecords": [
                        {
                            "timeUnixNano": "1700000000000000000",
                            "observedTimeUnixNano": "1700000000000000000",
                            "severityNumber": 9,
                            "severityText": "INFO",
                            "body": {"stringValue": "e2e-auth-log-probe"},
                            "traceId": "0102030405060708090a0b0c0d0e0f10",
                            "spanId": "0102030405060708",
                        }
                    ],
                }
            ],
        }
    ]
}


def _logs_endpoint_for(traces_endpoint: str) -> str:
    return re.sub(r"/v1/traces/?$", "/v1/logs", traces_endpoint.strip())


def test_get_trace_respects_bounds_session_and_pagination(
    blackbox_env: BlackboxEnv,
    auth_session: AuthSession,
    mcp_client: McpClient,
    thelake_client: TheLakeClient,
) -> None:
    trace_id = uuid4().hex
    session_ids = [str(uuid4()), str(uuid4())]
    now = datetime.now(timezone.utc)
    payload = deepcopy(_MINIMAL_OTLP_TRACES_PAYLOAD)
    spans = payload["resourceSpans"][0]["scopeSpans"][0]["spans"]
    spans.append(deepcopy(spans[0]))
    for index, span in enumerate(spans):
        start = int((now - timedelta(minutes=index * 10 + 1)).timestamp() * 1e9)
        span.update({
            "traceId": trace_id, "spanId": uuid4().hex[:16],
            "startTimeUnixNano": str(start), "endTimeUnixNano": str(start + 1_000_000),
            "attributes": [{"key": "session.id", "value": {"stringValue": session_ids[index]}}],
        })
    response = httpx.post(
        blackbox_env.traces_endpoint, json=payload, timeout=10,
        headers={"Authorization": f"Bearer {auth_session.agent_api_key}"},
    )
    response.raise_for_status()
    for session_id in session_ids:
        thelake_client.poll_session_spans(session_id)

    trace = mcp_client.get_trace(trace_id, **{
        "from": (now - timedelta(minutes=12)).isoformat(),
        "to": (now - timedelta(minutes=10)).isoformat(),
    })
    assert [span["span_id"] for span in trace["spans"]] == [spans[1]["spanId"]]

    scoped = mcp_client.get_trace(trace_id, session_id=session_ids[0])
    assert [span["span_id"] for span in scoped["spans"]] == [spans[0]["spanId"]]

    first = mcp_client.get_trace(trace_id, limit=1)
    assert len(first["spans"]) == 1
    assert first["next_span_cursor"]
    second = mcp_client.get_trace(trace_id, limit=1, cursor=first["next_span_cursor"])
    assert len(second["spans"]) == 1
    assert {first["spans"][0]["span_id"], second["spans"][0]["span_id"]} == {
        span["spanId"] for span in spans
    }
    assert second["next_span_cursor"] is None


def test_thelake_rejects_invalid_agent_key(blackbox_env: BlackboxEnv) -> None:
    """TheLake rejects invalid workspace ingestion keys on trace and log ingest."""
    traces_url = blackbox_env.traces_endpoint
    logs_url = _logs_endpoint_for(traces_url)
    with httpx.Client(timeout=15.0) as client:
        for url, payload in (
            (traces_url, _MINIMAL_OTLP_TRACES_PAYLOAD),
            (logs_url, _MINIMAL_OTLP_LOGS_PAYLOAD),
        ):
            bad_key = client.post(
                url,
                headers={"Authorization": "Bearer spk_invalid_e2e_guardrail_key"},
                json=payload,
            )
            assert bad_key.status_code in (401, 403), (
                f"Expected 401/403 for invalid Workspace Ingestion Key on {url}, got {bad_key.status_code}"
            )


def test_valid_agent_key_is_ingest_only(
    blackbox_env: BlackboxEnv,
    auth_session: AuthSession,
) -> None:
    """Valid Workspace Ingestion Key must allow OTLP ingest and be denied on read/admin routes."""
    agent_key = auth_session.agent_api_key
    assert agent_key, "Expected non-empty agent_api_key in AuthSession"
    headers = {"Authorization": f"Bearer {agent_key}"}
    traces_url = blackbox_env.traces_endpoint
    logs_url = _logs_endpoint_for(traces_url)
    thelake_base = blackbox_env.thelake_url.rstrip("/")
    explorer_base = blackbox_env.explorer_url.rstrip("/")

    with httpx.Client(timeout=15.0) as client:
        ingest_traces = client.post(traces_url, headers=headers, json=_MINIMAL_OTLP_TRACES_PAYLOAD)
        assert ingest_traces.status_code == 200, (
            f"Expected 200 for valid Workspace Ingestion Key trace ingest, got {ingest_traces.status_code}: {ingest_traces.text[:200]}"
        )

        ingest_logs = client.post(logs_url, headers=headers, json=_MINIMAL_OTLP_LOGS_PAYLOAD)
        assert ingest_logs.status_code == 200, (
            f"Expected 200 for valid Workspace Ingestion Key log ingest, got {ingest_logs.status_code}: {ingest_logs.text[:200]}"
        )

        read_traces = client.post(f"{thelake_base}/v1/traces/search", headers=headers, json={"limit": 1})
        assert read_traces.status_code in (401, 403), (
            f"Expected 401/403 when Workspace Ingestion Key reads /v1/traces/search, got {read_traces.status_code}"
        )

        read_sessions = client.post(f"{thelake_base}/v1/sessions/search", headers=headers, json={"limit": 1})
        assert read_sessions.status_code in (401, 403), (
            f"Expected 401/403 when Workspace Ingestion Key reads /v1/sessions/search, got {read_sessions.status_code}"
        )

        list_workspaces = client.get(f"{explorer_base}/api/workspaces", headers=headers)
        assert list_workspaces.status_code in (401, 403), (
            f"Expected 401/403 when Workspace Ingestion Key calls /api/workspaces, got {list_workspaces.status_code}"
        )

        list_keys = client.get(
            f"{explorer_base}/api/workspaces/{auth_session.workspace_id}/ingestion-keys",
            headers=headers,
        )
        assert list_keys.status_code in (401, 403), (
            f"Expected 401/403 when Workspace Ingestion Key calls /ingestion-keys, got {list_keys.status_code}"
        )

        list_agents = client.get(f"{explorer_base}/api/agents", headers=headers)
        assert list_agents.status_code in (401, 403), (
            f"Expected 401/403 when Workspace Ingestion Key calls /api/agents, got {list_agents.status_code}"
        )


def test_otlp_json_preserves_pi_array_attributes(
    blackbox_env: BlackboxEnv,
    auth_session: AuthSession,
    thelake_client: TheLakeClient,
) -> None:
    payload = deepcopy(_MINIMAL_OTLP_TRACES_PAYLOAD)
    span = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    now = datetime.now(timezone.utc)
    now_nanos = int(now.timestamp() * 1_000_000_000)
    session_id = str(uuid4())
    trace_id = uuid4().hex
    span_id = uuid4().hex[:16]
    span.update(
        traceId=trace_id, spanId=span_id, name="pi.generation",
        startTimeUnixNano=str(now_nanos), endTimeUnixNano=str(now_nanos + 1_000_000),
        attributes=[
            {"key": "sp.session.id", "value": {"stringValue": session_id}},
            {"key": "gen_ai.response.finish_reasons",
             "value": {"arrayValue": {"values": [{"stringValue": "toolUse"}]}}},
            {"key": "sp.tool.call_names",
             "value": {"arrayValue": {"values": [{"stringValue": "travel_search"}]}}},
        ],
    )
    with httpx.Client(timeout=15.0) as client:
        ingested = client.post(
            blackbox_env.traces_endpoint,
            headers={"Authorization": f"Bearer {auth_session.agent_api_key}"},
            json=payload,
        )
        assert ingested.status_code == 200, ingested.text[:200]

    window = {
        "from_iso": (now - timedelta(seconds=5)).isoformat(),
        "to_iso": (now + timedelta(seconds=5)).isoformat(),
    }
    thelake_client.poll_session_spans(session_id, **window)
    stored = extract_spans_payload(thelake_client.get_trace_details(trace_id, **window))
    assert len(stored) == 1 and stored[0]["span_id"] == span_id
    attributes = stored[0]["attributes"]
    for key, expected in (
        ("gen_ai.response.finish_reasons", ["toolUse"]),
        ("sp.tool.call_names", ["travel_search"]),
    ):
        value = attributes[key]
        assert (json.loads(value) if isinstance(value, str) else value) == expected


def test_grafana_tempo_connection_check(blackbox_env: BlackboxEnv) -> None:
    with httpx.Client(timeout=15.0) as client:
        for base_url in {blackbox_env.explorer_url, blackbox_env.thelake_url}:
            response = client.get(f"{base_url.rstrip('/')}/api/echo")
            assert response.status_code == 200, response.text
            assert response.text == "echo"


def test_thelake_cors_preflight_allows_browser_origin(
    blackbox_env: BlackboxEnv,
) -> None:
    """CORS preflight on /v1/traces must allow the browser origin and authorization header."""
    traces_url = blackbox_env.traces_endpoint
    browser_origin = "http://127.0.0.1:54321"
    with httpx.Client(timeout=15.0) as client:
        res = client.options(
            traces_url,
            headers={
                "Origin": browser_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
        )
        assert res.status_code in (200, 204), f"Expected 200/204 preflight, got {res.status_code}"
        assert res.headers.get("access-control-allow-origin") in (browser_origin, "*"), (
            f"Unexpected access-control-allow-origin={res.headers.get('access-control-allow-origin')!r}"
        )


def test_demo_ota_invalid_search_returns_400(live_capture_runtime: LiveCaptureHandle) -> None:
    """Travel OTA must reject an invalid search payload with HTTP 400."""
    origin = live_capture_runtime.demo_url.rstrip("/")
    with httpx.Client(timeout=30.0) as client:
        res = client.post(
            f"{origin}/api/flights/search",
            headers={
                "Origin": origin,
                "Referer": f"{origin}/index.html",
                "Content-Type": "application/json",
            },
            json={},
        )
        assert res.status_code in (400, 422), (
            f"Expected HTTP 400/422 for empty flight search payload, got {res.status_code}: {res.text[:200]}"
        )
