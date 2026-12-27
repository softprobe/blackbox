"""CI replay contract for the manual Pinned suite."""

from __future__ import annotations

import time
from urllib.parse import quote

from api_client import SpAPI
from support import (
    APP_ID,
    api_url,
    create_replay_plan,
    fetch_agg_operations,
    fetch_records_for_operation,
    poll_replay_plan_finished,
    sp_api_headers,
    unwrap_body,
)


def test_replays_manual_pinned_suite(session, recording_context: dict[str, int]) -> None:
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]
    operations = fetch_agg_operations(session, begin_ms, end_ms)
    search = next(
        (
            op
            for op in operations
            if str(op.get("operationName") or "").replace(" ", "") == "/api/flights/search"
        ),
        None,
    )
    assert search, "recording fixture must contain the search Servlet operation"
    records = fetch_records_for_operation(session, search, begin_ms, end_ms)
    assert records, "recording fixture must contain a search case"

    source_trace_id = str(records[0]["traceId"])
    pinned_trace_id = f"ci-pinned-{int(time.time() * 1000)}"
    pin_response = session.post(
        f"{api_url().rstrip('/')}/api/storage/edit/pinned/"
        f"{quote(source_trace_id, safe='')}/{quote(pinned_trace_id, safe='')}/",
        headers=sp_api_headers(session),
        timeout=120,
    )
    pin_response.raise_for_status()

    try:
        pinned_response = session.post(
            f"{api_url().rstrip('/')}/api/storage/replay/query/replayCase",
            headers=sp_api_headers(session),
            json={
                "appId": APP_ID,
                "beginTime": 0,
                "endTime": int(time.time() * 1000) + 60_000,
                "pageSize": 50,
                "pageIndex": 1,
                "sourceProvider": "Pinned",
                "category": {"name": "Servlet", "entryPoint": True, "skipComparison": False},
            },
            timeout=120,
        )
        pinned_response.raise_for_status()
        pinned_records = unwrap_body(pinned_response.json()).get("records") or []
        assert any(
            isinstance(record, dict) and record.get("traceId") == pinned_trace_id
            for record in pinned_records
        ), f"new pinned case was not returned: {pinned_records}"

        plan_id = create_replay_plan(
            session,
            {
                "caseSourceFrom": begin_ms,
                "caseSourceTo": end_ms,
                "selectedRecordCount": 1,
                "operationCaseInfoList": [
                    {"operationId": records[0]["operationId"], "traceIdList": [pinned_trace_id]}
                ],
            },
            replay_plan_type=2,
        )
        plan = poll_replay_plan_finished(session, plan_id)
        assert int(plan["totalCaseCount"]) == 1, plan
        api = SpAPI()
        api.login_guest()
        cases = api.replay_cases(api.first_plan_item_id(plan_id))
        assert [case["traceId"] for case in cases] == [pinned_trace_id]
    finally:
        cleanup = session.get(
            f"{api_url().rstrip('/')}/api/storage/edit/removeAll/",
            params={"srcProviderName": "Pinned", "traceId": pinned_trace_id},
            headers=sp_api_headers(session),
            timeout=120,
        )
        cleanup.raise_for_status()
