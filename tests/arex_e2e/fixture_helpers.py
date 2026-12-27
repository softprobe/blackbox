"""Discover replay fixture IDs through the Arex APIs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import requests
from api_client import SpAPI, string_field
from support import (
    SEARCH_SERVLET_ENDPOINT,
    create_replay_plan,
    fetch_agg_operations,
    fetch_records_for_operation,
    poll_replay_plan_finished,
)


@dataclass
class ReplayFixture:
    trace_id: str
    replay_id: str
    plan_id: str
    plan_item_id: str


CANONICAL_LOG_ENDPOINT = "/api/flights/search"


def _case_for_log_correlation(cases: list[dict[str, Any]]) -> dict[str, Any]:
    for case in cases:
        op = str(case.get("operationName") or case.get("operation") or "").replace(" ", "")
        if op == CANONICAL_LOG_ENDPOINT or op.endswith(CANONICAL_LOG_ENDPOINT):
            return case
    return cases[0]


def search_plan_case_replay_id(api: SpAPI, plan_id: str, *, trace_id: str | None = None) -> str:
    items_doc = api.tr_post("/api/report/queryPlanItemStatistics", {"planId": plan_id})
    items = items_doc.get("planItemStatisticList") or []
    target_item_id = ""
    for item in items:
        if not isinstance(item, dict):
            continue
        op = str(item.get("operationName") or "").replace(" ", "")
        if op == SEARCH_SERVLET_ENDPOINT or op.endswith(SEARCH_SERVLET_ENDPOINT):
            target_item_id = string_field(item, "planItemId", "id")
            if target_item_id:
                break
    if not target_item_id:
        target_item_id = api.first_plan_item_id(plan_id)

    cases = api.replay_cases(target_item_id)
    assert cases, f"expected replay cases for plan={plan_id} item={target_item_id}"
    if trace_id is not None:
        observed = [string_field(case, "traceId", "trace_id") for case in cases]
        assert observed == [trace_id], (plan_id, trace_id, observed)
    replay_id = string_field(cases[0], "replayId", "replay_id")
    assert replay_id, f"missing replayId in case row: {cases[0]}"
    return replay_id


def newest_search(session: requests.Session, recording_context: dict[str, int]) -> dict[str, Any]:
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]
    ops = fetch_agg_operations(session, begin_ms, end_ms)
    search_op = next(
        (
            o
            for o in ops
            if str(o.get("operationName") or "").replace(" ", "") == SEARCH_SERVLET_ENDPOINT
        ),
        None,
    )
    assert search_op, f"missing {SEARCH_SERVLET_ENDPOINT} in {ops}"
    recs = fetch_records_for_operation(session, search_op, begin_ms, end_ms)
    assert recs, f"no recorded cases for {SEARCH_SERVLET_ENDPOINT}"
    record = max(recs, key=lambda x: int(x.get("createTime") or 0))
    return {**record, "createTime": record.get("createTime") or begin_ms}


def replay_search(session: requests.Session, api: SpAPI, record: dict[str, Any]) -> str:
    create_time = int(record["createTime"])
    selection = {
        "caseSourceFrom": max(0, create_time - 60_000),
        "caseSourceTo": create_time + 60_000,
        "selectedRecordCount": 1,
        "operationCaseInfoList": [
            {"operationId": record["operationId"], "traceIdList": [record["traceId"]]},
        ],
    }
    # BY_ROLLING_CASE selects the recorded trace. BY_OPERATION replays the whole window.
    plan_id = create_replay_plan(session, selection, replay_plan_type=3)
    plan_stats = poll_replay_plan_finished(session, plan_id)
    assert int(plan_stats.get("totalCaseCount") or 0) == 1, plan_stats
    return search_plan_case_replay_id(api, plan_id, trace_id=record["traceId"])


def bound_search_replay(
    session: requests.Session, api: SpAPI, recording_context: dict[str, int]
) -> tuple[str, str]:
    """Schedule after saving the policy so the binding contains that snapshot."""
    record = newest_search(session, recording_context)
    replay_id = replay_search(session, api, record)
    assert len(replay_id) == 16 and replay_id != record["traceId"], replay_id
    return str(record["traceId"]), replay_id


def build_replay_fixture(plan_id: str) -> ReplayFixture:
    api = SpAPI()
    api.login_guest()
    item_id = api.first_plan_item_id(plan_id)
    case = _case_for_log_correlation(api.replay_cases(item_id))
    assert case["traceId"] and case["replayId"]
    return ReplayFixture(case["traceId"], case["replayId"], plan_id, item_id)
