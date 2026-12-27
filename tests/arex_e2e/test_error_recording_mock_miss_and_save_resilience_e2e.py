"""Storage-agnostic E2E for error-request recording, mock-miss fail-only, and OTLP save resilience."""

from __future__ import annotations

import json
import time
import uuid
from typing import Any
from urllib.parse import quote

import pytest
import requests
from api_client import SpAPI
from fixture_helpers import bound_search_replay
from support import (
    APP_ID,
    OTA_BASE_URL,
    api_url,
    build_traceparent,
    fetch_servlet_replay_case_records,
    ota_request_headers,
    poll_until,
    post_recording,
    recreate_ota,
    register_app,
    sp_api_headers,
    unwrap_body,
)

SEARCH_ENDPOINT = "/api/flights/search"
ORDER_QUERY_ENDPOINT = "/api/flights/orders/query"


def _restart_ota_with_http_errors(enabled: bool) -> None:
    """Recreate travel-ota with SP_RECORD_HTTP_ERRORS toggled (same pattern as dedup E2E)."""
    recreate_ota(SP_RECORD_HTTP_ERRORS=str(enabled).lower())


def _send_error_order_query(trace_id: str, span_id: str) -> int:
    """Send a valid-schema query for a nonexistent order so travel-ota returns HTTP 400 directly."""
    headers = ota_request_headers(
        {
            "traceparent": build_traceparent(trace_id, span_id),
            "sp-force-record": "true",
            "Connection": "close",
        }
    )
    resp = requests.post(
        f"{OTA_BASE_URL.rstrip('/')}{ORDER_QUERY_ENDPOINT}",
        headers=headers,
        json={
            "confirmationNumber": f"NONEXISTENT-E2E-{trace_id[:8]}",
            "passengerLastName": "E2EPROBE",
        },
        timeout=30,
    )
    return resp.status_code


def _find_servlet_records_by_trace(
    session: requests.Session,
    app_id: str,
    trace_id: str,
    begin_ms: int,
    end_ms: int,
) -> list[dict[str, Any]]:
    resp = session.post(
        f"{api_url().rstrip('/')}/api/storage/replay/query/replayCase",
        headers=sp_api_headers(session),
        json={
            "appId": app_id,
            "beginTime": begin_ms,
            "endTime": end_ms,
            "pageSize": 200,
            "pageIndex": 0,
            "category": {
                "name": "Servlet",
                "entryPoint": True,
                "skipComparison": False,
            },
        },
        timeout=60,
    )
    resp.raise_for_status()
    records = unwrap_body(resp.json()).get("records") or []
    return [r for r in records if isinstance(r, dict) and str(r.get("traceId") or "") == trace_id]


def _otlp_servlet_payload(
    app_id: str,
    trace_id: str,
    span_id: str,
    operation: str,
    now_ms: int,
) -> dict[str, Any]:
    now_ns = str(now_ms * 1_000_000)
    end_ns = str((now_ms + 25) * 1_000_000)
    req_json = json.dumps({"body": '{"probe":true}', "attributes": {"HttpMethod": "POST"}})
    resp_json = json.dumps({"body": '{"ok":true}', "attributes": {"statusCode": 200}})
    tags_json = json.dumps({"sp_out": "ok"})
    attrs = [
        {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
        {"key": "sp_app_id", "value": {"stringValue": app_id}},
        {"key": "sp_trace_id", "value": {"stringValue": trace_id}},
        {"key": "sp_span_id", "value": {"stringValue": span_id}},
        {"key": "sp_segment_id", "value": {"stringValue": span_id}},
        {"key": "sp_operation_name", "value": {"stringValue": operation}},
        {"key": "sp_record_environment", "value": {"intValue": "0"}},
        {"key": "sp_creation_time", "value": {"intValue": str(now_ms)}},
        {"key": "sp_target_request_json", "value": {"stringValue": req_json}},
        {"key": "sp_target_response_json", "value": {"stringValue": resp_json}},
        {"key": "sp_tags_json", "value": {"stringValue": tags_json}},
    ]
    return {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": app_id}},
                    ]
                },
                "scopeSpans": [
                    {
                        "scope": {"name": "sp-e2e-save-resilience"},
                        "spans": [
                            {
                                "traceId": trace_id,
                                "spanId": span_id,
                                "name": operation,
                                "kind": 2,
                                "startTimeUnixNano": now_ns,
                                "endTimeUnixNano": end_ns,
                                "attributes": attrs,
                            }
                        ],
                    }
                ],
            }
        ]
    }


def test_mock_miss_fail_only_policy_and_live_query_contract(
    session: requests.Session, recording_context: dict[str, int]
) -> None:
    """Verify MockPolicy rejects legacy fallback strategies, strips defaultResponse, and fails closed on miss."""
    api = SpAPI()
    api.login_guest()
    suffix = uuid.uuid4().hex[:8]
    created_policy_id: str | None = None

    try:
        # 1. Negative probes: PASS_THROUGH and RETURN_DEFAULT must be rejected on write.
        for strategy, extra in (
            ("PASS_THROUGH", {}),
            ("RETURN_DEFAULT", {"defaultResponse": {"statusCode": 200, "body": "{}"}}),
        ):
            res = api.post_json(
                "/api/mock-policies/policies",
                {
                    "apiVersion": "softprobe.ai/v1",
                    "kind": "MockPolicy",
                    "metadata": {
                        "name": f"e2e-reject-{strategy.lower()}-{suffix}",
                        "priority": 100,
                    },
                    "selector": {"appIds": [APP_ID]},
                    "spec": {"fallback": {"strategy": strategy, **extra}},
                },
            )
            rst = res.get("responseStatusType") or {}
            assert rst.get("responseCode") == 1, res
            desc = str(rst.get("responseDesc") or "")
            assert strategy in desc and "FAIL" in desc, res

        # 2. Positive migration probe: FAIL with leftover defaultResponse succeeds and strips defaultResponse.
        save_res = api.post_json(
            "/api/mock-policies/policies",
            {
                "apiVersion": "softprobe.ai/v1",
                "kind": "MockPolicy",
                "enabled": True,
                "metadata": {"name": f"e2e-fail-only-{suffix}", "priority": 100},
                "selector": {"appIds": [APP_ID]},
                "spec": {
                    "mockByDefault": True,
                    "fallback": {
                        "strategy": "FAIL",
                        "defaultResponse": {"statusCode": 200, "body": '{"legacy":true}'},
                    },
                },
            },
        )
        assert (save_res.get("responseStatusType") or {}).get("responseCode") == 0, save_res
        saved = save_res.get("body") or {}
        created_policy_id = str(saved.get("id") or "")
        assert created_policy_id, save_res
        assert saved.get("spec", {}).get("fallback") == {"strategy": "FAIL"}, saved

        by_id = api.get_json(f"/api/mock-policies/policies/{quote(created_policy_id, safe='')}")
        assert by_id.get("body", {}).get("spec", {}).get("fallback") == {"strategy": "FAIL"}, by_id

        yaml_headers = api._headers("")
        yaml_headers["Accept"] = "text/yaml, text/plain, */*"
        yaml_resp = api.session.get(
            f"{api.base}/api/mock-policies/policies/{quote(created_policy_id, safe='')}/yaml",
            headers=yaml_headers,
            timeout=30,
        )
        yaml_resp.raise_for_status()
        assert 'strategy: "FAIL"' in yaml_resp.text, yaml_resp.text
        assert "defaultResponse:" not in yaml_resp.text, yaml_resp.text

        # 3. Live agent mock-miss query (both normal and spRealCallAware=1) must fail closed & log audit tree.
        trace_id, replay_id = bound_search_replay(session, api, recording_context)
        for aware in (False, True):
            span_id = uuid.uuid4().hex[:16]
            mocker = {
                "categoryType": {"name": "Database", "entryPoint": False, "skipComparison": False},
                "appId": APP_ID,
                "traceId": trace_id,
                "replayId": replay_id,
                "spanId": span_id,
                "operationName": f"db@e2e_missing_{suffix}@Select@query",
                "targetRequest": {"body": "SELECT v FROM e2e_missing WHERE id = ?"},
                "targetResponse": {"attributes": {"spRealCallAware": "1"}} if aware else {},
            }
            q_resp = requests.post(
                f"{api.base}/api/storage/record/query",
                json=mocker,
                headers={
                    "Content-Type": "application/json",
                    "sp-mock-strategy-code": "0",
                    "sp-app-id": APP_ID,
                },
                timeout=30,
            )
            assert q_resp.status_code == 200, q_resp.text
            hdrs = {k.lower(): v for k, v in q_resp.headers.items()}
            assert hdrs.get("mustmock") == "", f"expected mustmock='', got {hdrs}"
            assert b"skipMock" not in q_resp.content and b"spRealCallId" not in q_resp.content

            def _poll_audit(span: str = span_id) -> list[dict[str, Any]] | None:
                tree = api.get_json(f"/api/storage/replay-mock-tree/{quote(replay_id, safe='')}")
                roots = (tree.get("body") or {}).get("roots") or []
                return [node for node in roots if node.get("spanId") == span] or None

            roots = poll_until(
                time.time() + 20,
                _poll_audit,
                f"mock-miss audit tree for {replay_id}/{span_id}",
            )
            outcomes = [(n.get("outcome"), n.get("fallbackStrategy")) for n in roots]
            assert outcomes == [("FORCE_MOCK_MISS", "FAIL")], (replay_id, outcomes)
    finally:
        if created_policy_id:
            api.session.delete(
                f"{api.base}/api/mock-policies/policies/{quote(created_policy_id, safe='')}",
                headers=api._headers(""),
                timeout=30,
            )


def test_otlp_duplicate_redelivery_preserves_existing_and_sibling_cases(
    session: requests.Session,
    require_stack: None,
) -> None:
    """Verify duplicate OTLP recording delivery does not wipe the case or sibling cases."""
    suffix = uuid.uuid4().hex[:8]
    app_primary = f"e2e-save-primary-{suffix}"
    app_sibling = f"e2e-save-sibling-{suffix}"
    trace_a = uuid.uuid4().hex
    trace_b = uuid.uuid4().hex
    span_a = uuid.uuid4().hex[:16]
    span_b = uuid.uuid4().hex[:16]
    span_c = uuid.uuid4().hex[:16]
    op = f"/api/e2e/save-resilience/{suffix}"

    now_ms = int(time.time() * 1000)
    begin_ms = now_ms - 60_000

    p_primary_a = _otlp_servlet_payload(app_primary, trace_a, span_a, op, now_ms)
    p_primary_b = _otlp_servlet_payload(app_primary, trace_b, span_b, op, now_ms + 10)
    p_sibling_a = _otlp_servlet_payload(app_sibling, trace_a, span_c, op, now_ms + 20)

    for payload in (p_primary_a, p_primary_b, p_sibling_a):
        r = post_recording(payload)
        assert r.status_code == 200, (r.status_code, r.text)

    end_ms = int(time.time() * 1000) + 60_000

    for target_app, target_trace in (
        (app_primary, trace_a),
        (app_primary, trace_b),
        (app_sibling, trace_a),
    ):
        poll_until(
            time.time() + 30,
            lambda a=target_app, t=target_trace: (
                _find_servlet_records_by_trace(session, a, t, begin_ms, end_ms) or None
            ),
            f"initial OTLP ingest for ({target_app}, {target_trace})",
        )

    # Re-deliver the exact same span with the same trace, span and application IDs.
    dup_resp = post_recording(p_primary_a)
    assert dup_resp.status_code == 200, (dup_resp.status_code, dup_resp.text)
    time.sleep(2.0)

    # None of the three entry cases may be wiped (duplicate key is conservatively non-compensatable).
    assert len(_find_servlet_records_by_trace(session, app_primary, trace_a, begin_ms, end_ms)) == 1
    assert len(_find_servlet_records_by_trace(session, app_primary, trace_b, begin_ms, end_ms)) == 1
    assert len(_find_servlet_records_by_trace(session, app_sibling, trace_a, begin_ms, end_ms)) == 1


@pytest.mark.jvm_bytecode_only
@pytest.mark.order("second_to_last")
def test_http_error_recording_switch_and_servlet_outcome_tags(
    session: requests.Session,
    recording_context: dict[str, int],
) -> None:
    """Verify sp_out=ok on 200 recordings, default 4xx skip, and sp.record.http.errors=true 4xx recording."""
    # 1. Existing 200 /api/flights/search recordings carry sp_out=ok.
    ok_records = fetch_servlet_replay_case_records(
        session,
        recording_context["begin_ms"],
        recording_context["end_ms"],
        operation_name=SEARCH_ENDPOINT,
    )
    assert ok_records, "expected at least one recorded 200 /api/flights/search case"
    ok_tags = [r.get("tags") or {} for r in ok_records if isinstance(r.get("tags"), dict)]
    assert any(t.get("sp_out") == "ok" for t in ok_tags), f"expected sp_out=ok in {ok_tags[:5]}"

    # 2. With default sp.record.http.errors=false, HTTP 400 must NOT be recorded.
    off_begin_ms = int(time.time() * 1000) - 5_000
    err_trace_off = uuid.uuid4().hex
    status_off = _send_error_order_query(err_trace_off, uuid.uuid4().hex[:16])
    assert status_off == 400, f"expected 400 on nonexistent order query, got {status_off}"
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        off_end_ms = int(time.time() * 1000) + 5_000
        assert not _find_servlet_records_by_trace(
            session, APP_ID, err_trace_off, off_begin_ms, off_end_ms
        ), f"Unexpected HTTP 400 recording for {err_trace_off}"
        time.sleep(0.25)

    # 3. With sp.record.http.errors=true, HTTP 400 IS recorded with sp_out=error and sp_out_status=400.
    try:
        _restart_ota_with_http_errors(True)
        register_app(session)
        # Trigger lazy DispatcherServlet + agent sp.dependency.init and let policy refresh settle.
        requests.get(f"{OTA_BASE_URL.rstrip('/')}/", timeout=10)
        on_begin_ms = int(time.time() * 1000) - 5_000
        err_trace_on = uuid.uuid4().hex
        status_on = _send_error_order_query(err_trace_on, uuid.uuid4().hex[:16])
        assert status_on == 400, f"expected 400 on nonexistent order query, got {status_on}"

        err_records = poll_until(
            time.time() + 45,
            lambda: (
                _find_servlet_records_by_trace(
                    session,
                    APP_ID,
                    err_trace_on,
                    on_begin_ms,
                    int(time.time() * 1000) + 5_000,
                )
                or None
            ),
            f"recorded HTTP 400 Servlet trace {err_trace_on}",
        )
        tags = err_records[0].get("tags") or {}
        assert tags.get("sp_out") == "error", err_records[0]
        assert str(tags.get("sp_out_status") or "") == "400", err_records[0]
    finally:
        _restart_ota_with_http_errors(False)
        register_app(session)
