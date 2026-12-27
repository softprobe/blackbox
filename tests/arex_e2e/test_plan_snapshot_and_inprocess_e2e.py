"""Storage-agnostic E2E for replay plan snapshots, traceview projection, and agent:// or mq:// plans."""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone

import requests
from api_client import SpAPI, string_field
from support import APP_ID, REPLAY_SOURCE_ENV, sp_api_headers, unwrap_body


def _gmt8_past_empty_window() -> tuple[str, str]:
    tz = timezone(timedelta(hours=8))
    end = datetime.now(tz=tz) - timedelta(days=2)
    start = end - timedelta(minutes=10)
    return start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S")


def test_replay_plan_snapshot_preserves_creation_parameters(
    session: requests.Session,
    replay_plan: dict[str, str],
) -> None:
    plan_id = replay_plan["plan_id"]
    response = session.get(
        f"{SpAPI().base}/api/replayPlanSnapshot",
        params={"planId": plan_id},
        headers=sp_api_headers(session),
        timeout=60,
    )
    response.raise_for_status()
    payload = response.json()
    assert payload.get("result") == 1, payload
    snapshot = payload.get("data")
    assert isinstance(snapshot, dict), payload
    assert str(snapshot.get("planId") or "") == str(plan_id)
    assert snapshot.get("targetEnv"), snapshot
    assert isinstance(snapshot.get("operationList"), list) and snapshot["operationList"], snapshot


def test_replay_plan_snapshot_rejects_missing_or_unknown_plan_id(
    session: requests.Session,
    require_stack: None,
) -> None:
    base = SpAPI().base
    blank_resp = session.get(
        f"{base}/api/replayPlanSnapshot",
        params={"planId": ""},
        headers=sp_api_headers(session),
        timeout=30,
    )
    blank_resp.raise_for_status()
    assert blank_resp.json().get("result") != 1, blank_resp.json()

    unknown_resp = session.get(
        f"{base}/api/replayPlanSnapshot",
        params={"planId": f"nonexistent-plan-{int(time.time() * 1000)}"},
        headers=sp_api_headers(session),
        timeout=30,
    )
    unknown_resp.raise_for_status()
    assert unknown_resp.json().get("result") != 1, unknown_resp.json()


def test_create_plan_accepts_inprocess_and_mq_wildcard_targets(
    recording_context: dict[str, int],
) -> None:
    """agent://* and mq://* targetEnv addresses must pass target URL validation."""
    api = SpAPI()
    api.login_guest()
    case_from, case_to = _gmt8_past_empty_window()

    bad_resp = api.session.post(
        f"{api.base}/api/createPlan",
        headers=api._headers(),
        json={
            "appId": APP_ID,
            "sourceEnv": REPLAY_SOURCE_ENV,
            "targetEnv": "badscheme://*",
            "operator": "ota-e2e-pytest",
            "replayPlanType": 0,
            "planName": f"bad-target-{int(time.time() * 1000)}",
            "caseSourceFrom": case_from,
            "caseSourceTo": case_to,
            "explicitCaseTimeRange": True,
            "caseSourceType": 0,
            "enableMock": True,
        },
        timeout=60,
    )
    bad_resp.raise_for_status()
    bad_doc = bad_resp.json()
    bad_reason = (bad_doc.get("data") or {}).get("reasonCode")
    assert bad_reason in (104, "104"), f"expected invalid targetEnv reasonCode 104, got {bad_doc}"

    for target_env in ("agent://*", "mq://*"):
        created_plan_id = ""
        try:
            response = api.session.post(
                f"{api.base}/api/createPlan",
                headers=api._headers(),
                json={
                    "appId": APP_ID,
                    "sourceEnv": REPLAY_SOURCE_ENV,
                    "targetEnv": target_env,
                    "operator": "ota-e2e-pytest",
                    "replayPlanType": 0,
                    "planName": f"wildcard-target-{int(time.time() * 1000)}",
                    "caseSourceFrom": case_from,
                    "caseSourceTo": case_to,
                    "explicitCaseTimeRange": True,
                    "caseSourceType": 0,
                    "enableMock": True,
                    "trafficColoring": {"x-sp-color": "canary"},
                },
                timeout=60,
            )
            response.raise_for_status()
            doc = response.json()
            inner = doc.get("data") if isinstance(doc.get("data"), dict) else {}
            reason = inner.get("reasonCode")
            created_plan_id = str(inner.get("replayPlanId") or "")
            assert reason in (0, 200, 101, "0", "200", "101") and reason != bad_reason, (
                f"targetEnv={target_env} failed validation (bad_reason={bad_reason}): {doc}"
            )
            if created_plan_id:
                snap = api.session.get(
                    f"{api.base}/api/replayPlanSnapshot",
                    params={"planId": created_plan_id},
                    headers=api._headers(""),
                    timeout=30,
                ).json()
                snap_data = snap.get("data") or {}
                # 回放机目标（agent:// / mq:// / inproc://）合并后，新写入统一存成 inproc://，
                # 原样回传是旧行为；两种都认，backend 新旧版本都能过。
                assert snap_data.get("targetEnv") in (target_env, "inproc://*"), snap
                assert snap_data.get("trafficColoring") == {"x-sp-color": "canary"}, snap
        finally:
            if created_plan_id:
                api.session.get(
                    f"{api.base}/api/stopPlan",
                    params={"planId": created_plan_id, "operator": "ota-e2e-pytest"},
                    headers=api._headers(""),
                    timeout=30,
                )


def test_replay_trace_view_projection_returns_tree(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]
    plan_item_id = api.first_plan_item_id(plan_id)
    cases = api.replay_cases(plan_item_id)
    assert cases, "expected at least one replayed case"
    first = cases[0]
    record_id = string_field(first, "recordId", "traceId")
    replay_id = string_field(first, "replayId", "targetRequestId")
    assert record_id, first

    resp = api.session.post(
        f"{api.base}/api/report/queryReplayTraceView",
        params={"appId": APP_ID},
        headers=api._headers(),
        json={
            "appId": APP_ID,
            "planId": plan_id,
            "planItemId": plan_item_id,
            "recordId": record_id,
            "replayId": replay_id,
        },
        timeout=60,
    )
    resp.raise_for_status()
    body = unwrap_body(resp.json())
    assert isinstance(body, dict), resp.json()
    assert body.get("traceId") == record_id, body
    assert body.get("recordTreeStatus") in ("OK", "FALLBACK_FROM_MOCKER"), body
    spans = body.get("spans")
    assert isinstance(spans, list) and len(spans) >= 1, body
