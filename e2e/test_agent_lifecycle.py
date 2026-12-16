"""Live workspace, credential, and telemetry storage contracts."""

from __future__ import annotations

import base64
import hmac
import json
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, TypeVar

import httpx
import pytest
from playwright.sync_api import expect, sync_playwright

from clients import AuthSession, McpClient, TheLakeClient
from conftest import BlackboxEnv
from local_stack import LocalBlackboxStack, provision_workspace, start_local_blackbox_stack

pytestmark = pytest.mark.e2e

_T = TypeVar("_T")


def _workspace_headers(stack: LocalBlackboxStack, workspace_id: str) -> dict[str, str]:
    """Use the disposable server's service identity for workspace-scoped telemetry."""

    def encode(value: bytes) -> bytes:
        return base64.urlsafe_b64encode(value).rstrip(b"=")

    now = int(time.time())
    claims = {
        "iss": "softprobe-edge",
        "aud": "sp-backend",
        "sub": "blackbox-e2e-workspace",
        "workspace_id": workspace_id,
        "roles": ["owner"],
        "iat": now,
        "exp": now + 300,
    }
    token = b".".join((encode(b'{"alg":"HS256","typ":"JWT"}'), encode(json.dumps(claims).encode())))
    signature = encode(hmac.digest(stack.assertion_secret.encode(), token, "sha256"))
    return {"X-Softprobe-Assertion": b".".join((token, signature)).decode()}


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


def _ingest_test_span(
    client: httpx.Client,
    thelake_url: str,
    headers: dict[str, str],
    trace_id: str,
    session_id: str,
) -> str:
    span_id = uuid.uuid4().hex[:16]
    response = client.post(
        f"{thelake_url}/v1/traces",
        headers=headers,
        json=_trace_payload(
            agent_name="storage-contract",
            session_id=session_id,
            trace_id=trace_id,
            span_id=span_id,
            now_ns=time.time_ns(),
        ),
    )
    response.raise_for_status()
    return span_id


def test_embedded_explorer_labels_sql_and_language(local_stack: LocalBlackboxStack) -> None:
    session_id = str(uuid.uuid4())
    trace_id = uuid.uuid4().hex
    with httpx.Client(timeout=15.0) as client:
        span_id = _ingest_test_span(
            client, local_stack.direct_thelake_url,
            {"Authorization": f"Bearer {local_stack.agent_api_key}"},
            trace_id, session_id,
        )
        reader = TheLakeClient(local_stack.direct_thelake_url, "", client=client)
        assert {span["span_id"] for span in reader.poll_session_spans(session_id)} == {span_id}

    with sync_playwright() as playwright, playwright.chromium.launch() as browser:
        page = browser.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        session_url = f"{local_stack.explorer_url}/?productSession={session_id}"
        page.goto(session_url)

        labels = page.get_by_role("tab", name="Labels", exact=True)
        labels.click()
        page.get_by_text("Manage labels", exact=True).click()
        form = page.get_by_role("form", name="Create label")
        label_name = f"Review {session_id}"
        form.get_by_label("Label name").fill(label_name)
        form.locator("select[name=type]").select_option("text")
        form.get_by_role("button", name="Create label").click()
        card = page.locator("details.session-label-card").filter(has_text=label_name)
        card.locator(":scope > summary").click()
        card.locator("textarea[name=value]").fill("Verified from persisted telemetry")
        card.get_by_role("button", name="Save label").click()
        expect(card.get_by_role("status")).to_have_text("Saved.")

        page.goto(session_url)
        labels.click()
        expect(card.locator(":scope > summary")).to_contain_text("Verified from persisted telemetry", timeout=30_000)

        page.get_by_role("button", name="SQL", exact=True).click()
        if local_stack.storage_mode == "postgres-shared":
            page.get_by_role("button", name="Run", exact=True).click()
            expect(page.get_by_text("SQL is not available for your workspace.", exact=False)).to_be_visible()
        else:
            query = (
                f"SELECT span_id FROM traces WHERE session_id = '{session_id}' "
                "AND timestamp >= CAST((now() AT TIME ZONE 'UTC') - INTERVAL 1 HOUR AS TIMESTAMP_NS) "
                "AND timestamp < CAST(now() AT TIME ZONE 'UTC' AS TIMESTAMP_NS) LIMIT 10"
            )
            page.get_by_role("textbox", name="SQL", exact=True).fill(query)
            page.get_by_role("button", name="Run", exact=True).click()
            expect(page.get_by_role("gridcell", name=span_id, exact=True)).to_be_visible(timeout=30_000)

        page.get_by_role("button", name="Settings", exact=True).click()
        page.get_by_role("button", name="中文", exact=True).click()
        expect(page.get_by_role("button", name="SQL 查询", exact=True)).to_be_visible()
        page.reload()
        expect(page.get_by_role("button", name="SQL 查询", exact=True)).to_be_visible()
        assert not errors, f"Uncaught Explorer page errors: {errors}"


def test_trace_persistence_and_ingestion_after_restart(storage_mode: str, blackbox_image: str) -> None:
    stack = start_local_blackbox_stack(storage_mode=storage_mode, image=blackbox_image)
    trace_id = uuid.uuid4().hex
    session_id = str(uuid.uuid4())
    ingestion_key = stack.agent_api_key

    try:
        with httpx.Client(timeout=15.0) as client:
            headers = {"Authorization": f"Bearer {ingestion_key}"}
            first_span = _ingest_test_span(client, stack.direct_thelake_url, headers, trace_id, session_id)
            reader = TheLakeClient(stack.direct_thelake_url, "", client=client)
            assert {span["span_id"] for span in reader.poll_session_spans(session_id)} == {first_span}

        stack.restart()

        with httpx.Client(timeout=15.0) as client:
            reader = TheLakeClient(stack.direct_thelake_url, "", client=client)
            assert {span["span_id"] for span in reader.poll_session_spans(session_id)} == {first_span}
            if storage_mode == "sqlite-isolated":
                workspace_id, _, ingestion_key = provision_workspace(explorer_url=stack.explorer_url)
                assert workspace_id == stack.workspace_id
            headers = {"Authorization": f"Bearer {ingestion_key}"}
            new_session = str(uuid.uuid4())
            second_span = _ingest_test_span(client, stack.direct_thelake_url, headers, uuid.uuid4().hex, new_session)
            assert {span["span_id"] for span in reader.poll_session_spans(new_session)} == {second_span}
    finally:
        stack.stop()


def test_workspace_storage_contract(
    local_stack: LocalBlackboxStack, blackbox_env: BlackboxEnv
) -> None:
    primary = local_stack.workspace_id

    with httpx.Client(timeout=15.0) as client:
        if local_stack.storage_mode == "sqlite-isolated":
            catalog = local_stack.workdir / "sqlite-db" / "catalog.sqlite"
            with catalog.open("rb") as file:
                assert file.read(16) == b"SQLite format 3\0"
            workspaces = client.get(f"{blackbox_env.explorer_url}/api/workspaces")
            workspaces.raise_for_status()
            assert [workspace["id"] for workspace in workspaces.json()["workspaces"]] == [primary]
            return

        control_url = f"{blackbox_env.thelake_url}/v1/workspaces"
        admin_headers = {"Authorization": f"Bearer {local_stack.admin_api_key}"}
        primary_binding = client.post(control_url, headers=admin_headers, json={"workspaceId": primary})
        primary_binding.raise_for_status()
        assert primary_binding.json()["status"] == "exists"

        peer = uuid.uuid4()
        peer_request = {"workspaceId": str(peer)}
        shared = local_stack.storage_mode == "postgres-shared"
        if not shared:
            peer_request["storageHints"] = {
                "ducklakeMetadataSchema": f"bb_e2e_{peer.hex}",
                "ducklakeDataPath": f"/work/ducklake-data/{peer}/",
            }
        peer_binding = client.post(control_url, headers=admin_headers, json=peer_request)
        peer_binding.raise_for_status()
        assert peer_binding.json()["status"] == "created"

        scopes = [binding.json()["scope"] for binding in (primary_binding, peer_binding)]
        for field in ("ducklakeMetadataSchema", "ducklakeDataPath"):
            assert (scopes[0][field] == scopes[1][field]) == shared

        trace_id = uuid.uuid4().hex
        session_id = str(uuid.uuid4())
        reads = []
        for workspace in (primary, str(peer)):
            headers = _workspace_headers(local_stack, workspace)
            span_id = _ingest_test_span(client, blackbox_env.thelake_url, headers, trace_id, session_id)
            reads.append((headers, span_id))

        now = datetime.now(timezone.utc)
        params = {
            "from": (now - timedelta(minutes=5)).isoformat(),
            "to": (now + timedelta(minutes=5)).isoformat(),
        }

        def visible_spans(path: str, headers: dict[str, str]) -> set[str]:
            response = client.get(
                f"{blackbox_env.thelake_url}{path}", headers=headers, params=params,
            )
            if response.status_code == 404:
                return set()
            response.raise_for_status()
            return {span["span_id"] for span in response.json()["spans"]}

        for path in (f"/v1/traces/{trace_id}", f"/v1/sessions/{session_id}"):
            for headers, span_id in reads:
                _poll_until(
                    lambda: visible_spans(path, headers), lambda spans: span_id in spans,
                    description=f"the workspace's committed span at {path}",
                )
            for headers, span_id in reads:
                assert visible_spans(path, headers) == {span_id}

        for scope in scopes:
            data_path = Path(scope["ducklakeDataPath"]).relative_to("/work")
            assert any((local_stack.workdir / data_path).rglob("*.parquet"))
