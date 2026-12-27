"""Asserts AI diagnosis, noise triage, findings, and AI cost through public HTTP only across storage engines."""

from __future__ import annotations

from urllib.parse import quote

from api_client import SpAPI
from support import APP_ID, unwrap_body


def test_noise_triage_status_and_settings_roundtrip(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]

    status_doc = api.get_json(f"/api/report/noise-triage/{quote(plan_id, safe='')}")
    assert status_doc.get("responseStatusType", {}).get("responseCode") == 0, status_doc

    initial_settings_doc = api.get_json(
        f"/api/report/noise-triage/settings/{quote(APP_ID, safe='')}"
    )
    assert initial_settings_doc.get("responseStatusType", {}).get("responseCode") == 0, (
        initial_settings_doc
    )
    initial = unwrap_body(initial_settings_doc)

    try:
        updated_doc = api.post_json(
            f"/api/report/noise-triage/settings/{quote(APP_ID, safe='')}",
            {"autoTriageEnabled": False, "dailyRunLimit": 7},
        )
        assert updated_doc.get("responseStatusType", {}).get("responseCode") == 0, updated_doc
        readback = unwrap_body(
            api.get_json(f"/api/report/noise-triage/settings/{quote(APP_ID, safe='')}")
        )
        assert readback.get("autoTriageEnabled") is False, readback
        assert int(readback.get("dailyRunLimit") or 0) == 7, readback
    finally:
        api.post_json(
            f"/api/report/noise-triage/settings/{quote(APP_ID, safe='')}",
            {
                "autoTriageEnabled": initial.get("autoTriageEnabled", False),
                "dailyRunLimit": initial.get("dailyRunLimit", 5),
                "model": initial.get("model"),
            },
        )


def test_diagnosis_status_findings_and_large_case_progress_contracts(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]

    diag_doc = api.get_json(f"/api/report/diagnosis/{quote(plan_id, safe='')}")
    assert diag_doc.get("responseStatusType", {}).get("responseCode") == 0, diag_doc

    findings_doc = api.post_json(
        "/api/report/queryReplayFindings",
        {"planId": plan_id},
    )
    assert findings_doc.get("responseStatusType", {}).get("responseCode") == 0, findings_doc

    large_doc = api.get_json(f"/api/report/largeCaseProgress/{quote(plan_id, safe='')}")
    assert large_doc.get("responseStatusType", {}).get("responseCode") == 0, large_doc
    large_body = large_doc.get("body")
    assert isinstance(large_body, dict) and isinstance(large_body.get("items"), list), large_doc


def test_ai_cost_policy_prices_and_stats_roundtrip(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]

    global_doc = api.get_json("/api/report/ai-cost/policy")
    assert global_doc.get("responseStatusType", {}).get("responseCode") == 0, global_doc
    global_policy = unwrap_body(global_doc)
    assert isinstance(global_policy.get("version"), int), global_policy
    currency = global_policy.get("currency") or "USD"

    app_policy_path = f"/api/report/ai-cost/apps/{quote(APP_ID, safe='')}/policy"
    initial_app_doc = api.get_json(app_policy_path)
    assert initial_app_doc.get("responseStatusType", {}).get("responseCode") == 0, initial_app_doc
    initial_app = unwrap_body(initial_app_doc)
    initial_version = int(initial_app.get("version") or 0)
    headers = {**api._headers(), "appId": APP_ID}

    saved_version = initial_version
    try:
        put_resp = api.session.put(
            f"{api.base}{app_policy_path}",
            headers=headers,
            json={
                "daily": {"mode": "CUSTOM", "usd": 12.5},
                "monthly": {"mode": "INHERIT", "usd": None},
                "diagnosisRun": {"mode": "INHERIT", "usd": None},
                "triageRun": {"mode": "INHERIT", "usd": None},
                "version": initial_version,
                "currency": currency,
            },
            timeout=60,
        )
        put_resp.raise_for_status()
        put_doc = put_resp.json()
        assert put_doc.get("responseStatusType", {}).get("responseCode") == 0, put_doc
        saved = unwrap_body(put_doc)
        assert saved.get("outcome") == "SAVED", saved
        updated_policy = saved.get("policy") or {}
        saved_version = int(updated_policy.get("version") or 0)
        assert saved_version == initial_version + 1, saved
        assert (updated_policy.get("daily") or {}).get("mode") == "CUSTOM", updated_policy
        assert float((updated_policy.get("daily") or {}).get("usd") or 0.0) == 12.5, updated_policy

        stale_resp = api.session.put(
            f"{api.base}{app_policy_path}",
            headers=headers,
            json={
                "daily": {"mode": "CUSTOM", "usd": 99.0},
                "monthly": {"mode": "INHERIT", "usd": None},
                "diagnosisRun": {"mode": "INHERIT", "usd": None},
                "triageRun": {"mode": "INHERIT", "usd": None},
                "version": initial_version,
                "currency": currency,
            },
            timeout=60,
        )
        stale_resp.raise_for_status()
        stale_body = unwrap_body(stale_resp.json())
        assert stale_body.get("outcome") == "VERSION_CONFLICT", stale_body
    finally:
        api.session.put(
            f"{api.base}{app_policy_path}",
            headers=headers,
            json={
                "daily": initial_app.get("daily") or {"mode": "INHERIT", "usd": None},
                "monthly": initial_app.get("monthly") or {"mode": "INHERIT", "usd": None},
                "diagnosisRun": initial_app.get("diagnosisRun") or {"mode": "INHERIT", "usd": None},
                "triageRun": initial_app.get("triageRun") or {"mode": "INHERIT", "usd": None},
                "version": saved_version,
                "currency": initial_app.get("currency") or currency,
            },
            timeout=60,
        )

    overview_doc = api.get_json(f"/api/report/ai-cost/overview?appId={quote(APP_ID, safe='')}")
    assert overview_doc.get("responseStatusType", {}).get("responseCode") == 0, overview_doc

    prices_doc = api.get_json("/api/report/ai-cost/prices")
    assert prices_doc.get("responseStatusType", {}).get("responseCode") == 0, prices_doc
    prices_body = unwrap_body(prices_doc)
    assert isinstance(prices_body.get("prices"), list), prices_body

    plan_cost_doc = api.get_json(f"/api/report/ai-cost/plans/{quote(plan_id, safe='')}")
    assert plan_cost_doc.get("responseStatusType", {}).get("responseCode") == 0, plan_cost_doc

    changes_doc = api.get_json(
        f"/api/report/ai-cost/changes?appId={quote(APP_ID, safe='')}&limit=10"
    )
    assert changes_doc.get("responseStatusType", {}).get("responseCode") == 0, changes_doc
    changes_list = changes_doc.get("body")
    assert isinstance(changes_list, list) and len(changes_list) >= 1, changes_doc
