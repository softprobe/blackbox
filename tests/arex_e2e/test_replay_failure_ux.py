"""Replay failure observability through the Arex API."""

import time

import requests
from api_client import SpAPI, string_field
from support import (
    APP_ID,
    REPLAY_SOURCE_ENV,
    REPLAY_TARGET_ENV,
    _ms_to_gmt8_strings,
    build_replay_selection_all_endpoints,
    create_replay_plan,
    poll_replay_plan_finished,
    sp_api_headers,
)


def test_create_plan_rejects_empty_window(recording_context: dict[str, int]) -> None:
    """SC-001: createPlan fails with reasonCode 200 when window has no cases."""
    session = requests.Session()
    api = SpAPI()
    api.login_guest()
    session.headers.update(api.session.headers)

    future = int(time.time() * 1000) + 365 * 24 * 60 * 60 * 1000
    case_from, case_to = _ms_to_gmt8_strings(future, future + 3600_000)
    body = {
        "appId": APP_ID,
        "sourceEnv": REPLAY_SOURCE_ENV,
        "targetEnv": REPLAY_TARGET_ENV,
        "operator": "ota-e2e-pytest",
        "replayPlanType": 1,
        "planName": f"empty-window-e2e-{int(time.time())}",
        "caseSourceFrom": case_from,
        "caseSourceTo": case_to,
        "explicitCaseTimeRange": True,
        "caseSourceType": 1,
        "operationCaseInfoList": [],
        "enableMock": True,
    }
    r = session.post(
        f"{api.base}/api/createPlan",
        headers=sp_api_headers(session),
        json=body,
        timeout=120,
    )
    r.raise_for_status()
    data = r.json()
    assert isinstance(data, dict)
    assert data.get("result") != 1, f"expected createPlan failure, got {data}"
    inner = data.get("data") if isinstance(data.get("data"), dict) else {}
    reason = inner.get("reasonCode")
    assert reason in (200, 101, "200", "101"), f"expected empty-window reasonCode, got {data}"


def test_invalid_target_plan_surfaces_error_message(session, recording_context) -> None:
    selection = build_replay_selection_all_endpoints(session, **recording_context)
    plan_id = create_replay_plan(session, selection, target_env="http://127.0.0.1:9")
    plan = poll_replay_plan_finished(session, plan_id)
    assert int(plan["errorCaseCount"]) > 0, plan
    api = SpAPI()
    api.login_guest()
    report = api.tr_post("/api/report/queryPlanFailCase", {"planId": plan_id})
    assert any(row["diffResultCode"] == 2 for row in report["failCases"])
    rows = api.replay_cases(api.first_plan_item_id(plan_id))
    assert rows[0]["diffResultCode"] == 2
    assert string_field(rows[0], "errorMessage", "testMsg", "message").strip()
