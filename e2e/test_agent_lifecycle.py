"""E2E test for OTLP telemetry ingest, stored logs, and agent discovery."""

from __future__ import annotations

import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Callable, TypeVar

import httpx
import pytest

from clients import AuthSession, McpClient, TheLakeClient
from conftest import BlackboxEnv

pytestmark = pytest.mark.e2e

_T = TypeVar("_T")


def _logs_endpoint_for(traces_endpoint: str) -> str:
    return re.sub(r"/v1/traces/?$", "/v1/logs", traces_endpoint.strip())


def _poll_until(
    fn: Callable[[], _T],
    predicate: Callable[[_T], bool],
    *,
    description: str,
    timeout_s: float = 25.0,
    interval_s: float = 0.75,
) -> _T:
    deadline = time.monotonic() + timeout_s
    last_value: _T | None = None
    while True:
        last_value = fn()
        if predicate(last_value):
            return last_value
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"Timed out after {timeout_s:.1f}s waiting for {description}; last={last_value!r}"
            )
        time.sleep(min(interval_s, remaining))


def _sql_rows_contain_text(payload: object, expected: str) -> bool:
    if not isinstance(payload, dict):
        return False
    rows = payload.get("rows")
    if not isinstance(rows, list):
        rows = payload.get("logs")
    if not isinstance(rows, list):
        return False
    for row in rows:
        if isinstance(row, list) and any(expected in str(cell) for cell in row):
            return True
        if isinstance(row, dict) and any(expected in str(val) for val in row.values()):
            return True
    return False


def _trace_payload(
    *,
    agent_name: str,
    session_id: str,
    trace_id: str,
    span_id: str,
    now_ns: int,
) -> dict:
    return {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": agent_name}},
                        {"key": "agent.name", "value": {"stringValue": agent_name}},
                    ]
                },
                "scopeSpans": [
                    {
                        "scope": {"name": "blackbox-e2e-telemetry"},
                        "spans": [
                            {
                                "traceId": trace_id,
                                "spanId": span_id,
                                "name": "GET /lifecycle-check",
                                "kind": 3,
                                "startTimeUnixNano": str(now_ns),
                                "endTimeUnixNano": str(now_ns + 5_000_000),
                                "attributes": [
                                    {"key": "session.id", "value": {"stringValue": session_id}},
                                    {"key": "agent.name", "value": {"stringValue": agent_name}},
                                    {"key": "http.request.method", "value": {"stringValue": "GET"}},
                                    {"key": "http.response.status_code", "value": {"intValue": "200"}},
                                ],
                            }
                        ],
                    }
                ],
            }
        ]
    }


def _logs_payload(
    *,
    agent_name: str,
    session_id: str,
    trace_id: str,
    span_id: str,
    now_ns: int,
    message: str,
) -> dict:
    return {
        "resourceLogs": [
            {
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": agent_name}},
                        {"key": "agent.name", "value": {"stringValue": agent_name}},
                    ]
                },
                "scopeLogs": [
                    {
                        "scope": {"name": "blackbox-e2e-telemetry", "version": "1.0.0"},
                        "logRecords": [
                            {
                                "timeUnixNano": str(now_ns),
                                "observedTimeUnixNano": str(now_ns),
                                "severityNumber": 9,
                                "severityText": "INFO",
                                "body": {"stringValue": message},
                                "attributes": [
                                    {"key": "session.id", "value": {"stringValue": session_id}},
                                    {"key": "agent.name", "value": {"stringValue": agent_name}},
                                ],
                                "traceId": trace_id,
                                "spanId": span_id,
                            }
                        ],
                    }
                ],
            }
        ]
    }


def _verify_telemetry_ingest_logs_and_agent_discovery(
    *,
    blackbox_env: BlackboxEnv,
    mcp_client: McpClient,
    thelake_client: TheLakeClient,
    ingestion_key: str,
    agent_name: str,
) -> tuple[str, str]:
    """Ingest OTLP trace+log payloads with spk_ key and assert telemetry, logs, and agent discovery."""
    traces_url = blackbox_env.traces_endpoint
    logs_url = _logs_endpoint_for(traces_url)
    temp_session_id = str(uuid.uuid4())
    trace_id = uuid.uuid4().hex
    span_id = uuid.uuid4().hex[:16]
    log_body = f"lifecycle log event for {agent_name}"
    now_ns = time.time_ns()

    with httpx.Client(timeout=15.0) as client:
        ingest_trace = client.post(
            traces_url,
            headers={"Authorization": f"Bearer {ingestion_key}"},
            json=_trace_payload(
                agent_name=agent_name,
                session_id=temp_session_id,
                trace_id=trace_id,
                span_id=span_id,
                now_ns=now_ns,
            ),
        )
        assert ingest_trace.status_code == 200, (
            f"Expected 200 trace ingest with workspace key, got "
            f"{ingest_trace.status_code}: {ingest_trace.text[:200]}"
        )

        ingest_log = client.post(
            logs_url,
            headers={"Authorization": f"Bearer {ingestion_key}"},
            json=_logs_payload(
                agent_name=agent_name,
                session_id=temp_session_id,
                trace_id=trace_id,
                span_id=span_id,
                now_ns=now_ns,
                message=log_body,
            ),
        )
        assert ingest_log.status_code == 200, (
            f"Expected 200 log ingest with workspace key, got "
            f"{ingest_log.status_code}: {ingest_log.text[:200]}"
        )

    now = datetime.now(timezone.utc)
    from_time = (now - timedelta(hours=1)).isoformat()
    to_time = (now + timedelta(minutes=15)).isoformat()

    spans = thelake_client.poll_session_spans(temp_session_id, timeout_s=45.0)
    matching = [s for s in spans if s.get("trace_id") == trace_id]
    assert matching, f"Expected trace {trace_id} under session {temp_session_id}"

    trace_detail = _poll_until(
        lambda: thelake_client.get_trace_details(trace_id, from_iso=from_time, to_iso=to_time),
        lambda payload: bool((payload or {}).get("spans")),
        description=f"/v1/traces/{trace_id} detail spans",
    )
    detail_spans = (trace_detail or {}).get("spans") or []
    assert any(
        (s.get("resource_attributes") or {}).get("agent.name") == agent_name
        or (s.get("attributes") or {}).get("agent.name") == agent_name
        for s in detail_spans
    ), f"Expected agent.name={agent_name!r} on /v1/traces/{trace_id} span details: {detail_spans!r}"

    with httpx.Client(timeout=15.0) as client:
        search_res = client.post(
            f"{blackbox_env.thelake_url.rstrip('/')}/v1/traces/search",
            json={
                "version": 1,
                "scope": "traces",
                "timeRange": {"from": from_time, "to": to_time},
                "filter": {"field": "trace_id", "op": "eq", "value": trace_id},
                "limit": 10,
            },
        )
        search_res.raise_for_status()
        rows = (search_res.json() or {}).get("rows") or []
        assert rows, f"Expected /v1/traces/search row for trace {trace_id}"
        row_summary = rows[0].get("summary") or {}
        row_cells = rows[0].get("cells") or {}
        assert row_summary.get("agentId") is None and not row_cells.get("agent_id"), (
            f"Workspace Ingestion Key trace must omit agent_id, got summary={row_summary!r}"
        )
        assert row_summary.get("agentName") == agent_name, (
            f"Expected agentName={agent_name!r} on /v1/traces/search summary, got {row_summary!r}"
        )

    sessions_result = _poll_until(
        lambda: mcp_client.search_sessions(
            from_time=from_time,
            to_time=to_time,
            agent_name=agent_name,
            limit=50,
        ),
        lambda payload: any(
            item.get("session_id") == temp_session_id
            for item in ((payload or {}).get("items") or [])
        ),
        description=f"search_sessions(agent_name={agent_name}) containing {temp_session_id}",
    )
    assert sessions_result

    agents_result = _poll_until(
        mcp_client.list_agents,
        lambda payload: any(
            a.get("name") == agent_name and a.get("source") == "telemetry"
            for a in ((payload or {}).get("agents") or [])
            if isinstance(a, dict)
        ),
        description=f"list_agents returning telemetry agent {agent_name}",
    )
    assert agents_result

    tag_values = _poll_until(
        lambda: mcp_client.call_tool(
            "list_trace_tag_values",
            {"tag": "agent.name", "from_time": from_time, "to_time": to_time},
        ),
        lambda payload: any(
            (item == agent_name or (isinstance(item, dict) and item.get("value") == agent_name))
            for item in ((payload or {}).get("tagValues") or [])
        ),
        description=f"list_trace_tag_values('agent.name') containing {agent_name}",
    )
    assert tag_values

    session_logs = _poll_until(
        lambda: mcp_client.call_tool(
            "logs_by_session",
            {"session_id": temp_session_id, "from": from_time, "to": to_time},
        ),
        lambda payload: _sql_rows_contain_text(payload, log_body),
        description=f"logs_by_session({temp_session_id}) containing ingested log body",
    )
    assert session_logs

    trace_logs = _poll_until(
        lambda: mcp_client.call_tool(
            "logs_by_trace",
            {"trace_id": trace_id, "from": from_time, "to": to_time},
        ),
        lambda payload: _sql_rows_contain_text(payload, log_body),
        description=f"logs_by_trace({trace_id}) containing ingested log body",
    )
    assert trace_logs
    return temp_session_id, trace_id


def test_workspace_key_lifecycle_and_persisted_telemetry(
    blackbox_env: BlackboxEnv,
    auth_session: AuthSession,
    mcp_client: McpClient,
    thelake_client: TheLakeClient,
) -> None:
    """Mint a key, verify its stored telemetry, then verify rotation and revocation."""
    agent_name = f"e2e-local-agent-{uuid.uuid4().hex[:8]}"
    keys_url = f"{blackbox_env.explorer_url}/api/workspaces/{auth_session.workspace_id}/ingestion-keys"
    metrics_url = f"{blackbox_env.thelake_url}/v1/metrics"
    with httpx.Client(timeout=15.0) as client:
        def ingest_status(key: str) -> int:
            return client.post(
                metrics_url,
                headers={"Authorization": f"Bearer {key}"},
                json={"resourceMetrics": []},
            ).status_code

        created = client.post(keys_url, json={"name": agent_name})
        assert created.status_code == 201
        active_key_id = created.json()["key"]["keyId"]
        key = created.json()["ingestionKey"]
        cleanup_url: str | None = f"{keys_url}/{active_key_id}"
        try:
            _verify_telemetry_ingest_logs_and_agent_discovery(
                blackbox_env=blackbox_env,
                mcp_client=mcp_client,
                thelake_client=thelake_client,
                ingestion_key=key,
                agent_name=agent_name,
            )

            rotated = client.post(f"{cleanup_url}/rotate", json={})
            assert rotated.status_code == 200
            rotated_key = rotated.json()["ingestionKey"]
            cleanup_url = f"{keys_url}/{rotated.json()['key']['keyId']}"
            _poll_until(
                lambda: ingest_status(key),
                lambda status: status in (401, 403),
                description="ingest rejection for the rotated key",
            )
            assert ingest_status(rotated_key) == 200

            revoked = client.delete(cleanup_url)
            assert revoked.status_code == 200
            cleanup_url = None
            _poll_until(
                lambda: ingest_status(rotated_key),
                lambda status: status in (401, 403),
                description="ingest rejection for the revoked key",
            )
        finally:
            if cleanup_url is not None:
                client.delete(cleanup_url).raise_for_status()
