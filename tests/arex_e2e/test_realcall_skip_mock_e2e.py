"""Java-agent E2E for real-call (skipMock) policy precedence, side-effect guards, and OTA replay."""

from __future__ import annotations

import time
import uuid
from typing import Any
from urllib.parse import quote

import pytest
import requests
from api_client import SpAPI
from fixture_helpers import (
    bound_search_replay,
    newest_search,
    replay_search,
    search_plan_case_replay_id,
)
from support import (
    APP_ID,
    poll_until,
)

pytestmark = pytest.mark.jvm_bytecode_only


def _collect_tree_nodes(roots: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    stack = [n for n in roots if isinstance(n, dict)]
    while stack:
        node = stack.pop()
        out.append(node)
        children = node.get("children")
        if isinstance(children, list):
            stack.extend(c for c in children if isinstance(c, dict))
    return out


def _poll_mock_tree_nodes(
    api: SpAPI, replay_id: str, timeout_sec: float = 20.0, *, span_id: str | None = None
) -> list[dict[str, Any]]:
    def _fetch() -> list[dict[str, Any]] | None:
        tree = api.get_json(f"/api/storage/replay-mock-tree/{quote(replay_id, safe='')}")
        roots = (tree.get("body") or {}).get("roots") or []
        nodes = _collect_tree_nodes(roots)
        if span_id:
            nodes = [node for node in nodes if node.get("spanId") == span_id]
        return nodes if nodes else None

    return poll_until(
        time.time() + timeout_sec,
        _fetch,
        f"replay-mock-tree entries for {replay_id}",
    )


def _agent_query(
    api: SpAPI,
    *,
    category: str,
    operation: str,
    replay_id: str,
    trace_id: str,
    span_id: str,
    aware: bool = True,
) -> requests.Response:
    mocker: dict[str, Any] = {
        "categoryType": {"name": category, "entryPoint": False, "skipComparison": False},
        "appId": APP_ID,
        "traceId": trace_id,
        "spanId": span_id,
        "replayId": replay_id,
        "operationName": operation,
        "targetRequest": {"body": '{"probe":true}'},
        "targetResponse": {"attributes": {"spRealCallAware": "1"}} if aware else {},
    }
    return requests.post(
        f"{api.base}/api/storage/record/query",
        json=mocker,
        headers={
            "Content-Type": "application/json",
            "sp-mock-strategy-code": "0",
            "sp-app-id": APP_ID,
        },
        timeout=30,
    )


def _recorded_trace_mocker_count(api: SpAPI, trace_id: str) -> int:
    overview = api.post_json(
        "/api/storage/record/overview",
        {"traceId": trace_id, "appId": APP_ID},
    )
    assert (overview.get("responseStatusType") or {}).get("responseCode") == 0, overview
    body = overview.get("body") or {}
    return int(body.get("totalCalls") or 0)


def test_skip_mock_policy_precedence_and_side_effect_guard(
    session: requests.Session, recording_context: dict[str, int]
) -> None:
    """Verify skipMock release, forceMock > skipMock precedence, and side-effect prefix guard."""
    api = SpAPI()
    api.login_guest()
    suffix = uuid.uuid4().hex[:8]
    policy_id: str | None = None

    try:
        save_res = api.post_json(
            "/api/mock-policies/policies",
            {
                "apiVersion": "softprobe.ai/v1",
                "kind": "MockPolicy",
                "enabled": True,
                "metadata": {"name": f"e2e-skipmock-guard-{suffix}", "priority": 10},
                "selector": {"appIds": [APP_ID]},
                "spec": {
                    "mockByDefault": True,
                    "operations": {
                        "skipMock": ["HttpClient:*"],
                        # Keep the setup replay on the recorded airline response.
                        "forceMock": ["HttpClient:**airshopping**", "HttpClient:**force-blocked**"],
                    },
                },
            },
        )
        assert (save_res.get("responseStatusType") or {}).get("responseCode") == 0, save_res
        policy_id = str((save_res.get("body") or {}).get("id") or "")
        assert policy_id, save_res
        trace_id, replay_id = bound_search_replay(session, api, recording_context)
        setup_http = [
            n
            for n in _poll_mock_tree_nodes(api, replay_id)
            if n.get("categoryType") == "HttpClient"
        ]
        assert setup_http and all(n.get("outcome") == "HIT" for n in setup_http), setup_http

        # 1. Normal HTTP call matches HttpClient:* -> released for real call (no mustmock, SKIP_MOCK audit).
        release_span = uuid.uuid4().hex[:16]
        r_rel = _agent_query(
            api,
            category="HttpClient",
            operation="https://example.test/api/search",
            replay_id=replay_id,
            trace_id=trace_id,
            span_id=release_span,
            aware=True,
        )
        assert r_rel.status_code == 200, r_rel.text
        rel_hdrs = {k.lower(): v for k, v in r_rel.headers.items()}
        assert "mustmock" not in rel_hdrs, f"expected release without mustmock, got {rel_hdrs}"
        assert len(r_rel.content) > 15, (
            f"expected non-empty skipMock payload, got {len(r_rel.content)}B"
        )
        rel_nodes = _poll_mock_tree_nodes(api, replay_id, span_id=release_span)
        assert [(n.get("outcome"), n.get("fallbackStrategy")) for n in rel_nodes] == [
            ("SKIP_MOCK", None)
        ], rel_nodes

        # 2. forceMock overrides broad skipMock (precedence: forceMock > skipMock).
        force_span = uuid.uuid4().hex[:16]
        r_force = _agent_query(
            api,
            category="HttpClient",
            operation="https://example.test/api/force-blocked/op",
            replay_id=replay_id,
            trace_id=trace_id,
            span_id=force_span,
            aware=True,
        )
        assert r_force.status_code == 200, r_force.text
        force_hdrs = {k.lower(): v for k, v in r_force.headers.items()}
        assert force_hdrs.get("mustmock") == "", f"expected forceMock mustmock='', got {force_hdrs}"
        force_nodes = _poll_mock_tree_nodes(api, replay_id, span_id=force_span)
        assert [n.get("outcome") for n in force_nodes] == ["FORCE_MOCK_MISS"], force_nodes

        # 3. Broad HttpClient:* must NOT release side-effect operations like Ftp.* unless prefixed explicitly.
        ftp_span = uuid.uuid4().hex[:16]
        r_ftp = _agent_query(
            api,
            category="HttpClient",
            operation="Ftp.upload",
            replay_id=replay_id,
            trace_id=trace_id,
            span_id=ftp_span,
            aware=True,
        )
        assert r_ftp.status_code == 200, r_ftp.text
        ftp_hdrs = {k.lower(): v for k, v in r_ftp.headers.items()}
        assert ftp_hdrs.get("mustmock") == "", (
            f"broad HttpClient:* must not release Ftp.upload: {ftp_hdrs}"
        )
        ftp_nodes = _poll_mock_tree_nodes(api, replay_id, span_id=ftp_span)
        assert [n.get("outcome") for n in ftp_nodes] == ["FORCE_MOCK_MISS"], ftp_nodes
    finally:
        if policy_id:
            api.session.delete(
                f"{api.base}/api/mock-policies/policies/{quote(policy_id, safe='')}",
                headers=api._headers(""),
                timeout=30,
            )


def test_travel_ota_skip_mock_real_call_replay_and_audit(
    session: requests.Session,
    recording_context: dict[str, int],
    replay_plan: dict[str, str],
) -> None:
    """Verify travel-ota /api/flights/search uses MOCK HIT by default and SKIP_MOCK real call when configured."""
    api = SpAPI()
    api.login_guest()

    # 1. Baseline replay (no skipMock rule): HttpClient dependency must be served by mock (HIT, no SKIP_MOCK).
    baseline_replay_id = search_plan_case_replay_id(api, replay_plan["plan_id"])
    baseline_nodes = _poll_mock_tree_nodes(api, baseline_replay_id, timeout_sec=30.0)
    baseline_http = [n for n in baseline_nodes if n.get("categoryType") == "HttpClient"]
    assert baseline_http, f"expected HttpClient mock decisions in baseline tree: {baseline_nodes}"
    assert all(n.get("outcome") == "HIT" for n in baseline_http), baseline_http

    # 2. Pick newest recorded /api/flights/search case and snapshot its recording call count.
    newest = newest_search(session, recording_context)
    trace_id = str(newest["traceId"])
    recorded_calls_before = _recorded_trace_mocker_count(api, trace_id)

    suffix = uuid.uuid4().hex[:8]
    policy_id: str | None = None
    try:
        # 3. Enable skipMock for HttpClient:* and run a targeted single-case replay plan.
        save_res = api.post_json(
            "/api/mock-policies/policies",
            {
                "apiVersion": "softprobe.ai/v1",
                "kind": "MockPolicy",
                "enabled": True,
                "metadata": {"name": f"e2e-ota-skipmock-{suffix}", "priority": 10},
                "selector": {"appIds": [APP_ID]},
                "spec": {
                    "mockByDefault": True,
                    "operations": {"skipMock": ["HttpClient:*"]},
                },
            },
        )
        assert (save_res.get("responseStatusType") or {}).get("responseCode") == 0, save_res
        policy_id = str((save_res.get("body") or {}).get("id") or "")
        assert policy_id, save_res
        time.sleep(2.0)

        realcall_replay_id = replay_search(session, api, newest)

        # 4. Audit tree for the real-call replay must show HttpClient SKIP_MOCK (not HIT).
        realcall_nodes = _poll_mock_tree_nodes(api, realcall_replay_id, timeout_sec=30.0)
        realcall_http = [n for n in realcall_nodes if n.get("categoryType") == "HttpClient"]
        assert realcall_http, f"expected HttpClient decisions in real-call tree: {realcall_nodes}"
        assert all(n.get("outcome") == "SKIP_MOCK" for n in realcall_http), realcall_http

        # 5. Real-call replay must not pollute the original recorded trace in storage.
        recorded_calls_after = _recorded_trace_mocker_count(api, trace_id)
        assert recorded_calls_after == recorded_calls_before, (
            f"recorded call count changed during real-call replay: "
            f"{recorded_calls_before} -> {recorded_calls_after}"
        )
    finally:
        if policy_id:
            api.session.delete(
                f"{api.base}/api/mock-policies/policies/{quote(policy_id, safe='')}",
                headers=api._headers(""),
                timeout=30,
            )
