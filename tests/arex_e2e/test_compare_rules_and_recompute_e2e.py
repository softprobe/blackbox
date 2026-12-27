"""Exercise compare rule and recomputation contracts over HTTP."""

from __future__ import annotations

import time
from urllib.parse import quote

from api_client import SpAPI, string_field
from support import APP_ID, unwrap_body


def test_compare_rule_templates_and_functions_contract(require_stack: None) -> None:
    api = SpAPI()
    api.login_guest()
    templates_doc = api.get_json("/api/compare-rules/templates")
    templates = unwrap_body(templates_doc)
    if isinstance(templates_doc.get("body"), list):
        templates = templates_doc["body"]
    assert isinstance(templates, list) and len(templates) >= 4, templates_doc
    expressions = [
        str(item.get("expression") or "") for item in templates if isinstance(item, dict)
    ]
    assert any("toTimestamp" in expr for expr in expressions), expressions

    funcs_doc = api.get_json("/api/compare-rules/functions")
    funcs = funcs_doc.get("body")
    assert isinstance(funcs, list) and any("isUUID" in str(fn) for fn in funcs), funcs_doc


def test_plan_scoped_quick_ignore_and_symmetric_unignore_roundtrip(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]
    probe_leaf = f"e2eIgnoreProbe{int(time.time() * 1000)}"
    field_path = f"data.{probe_leaf}"
    expected_pointer = f"/data/{probe_leaf}"

    try:
        ignore_doc = api.tr_post(
            "/api/compare-rules/quick-ignore-field",
            {
                "appId": APP_ID,
                "planId": plan_id,
                "fieldPath": field_path,
            },
        )
        assert ignore_doc.get("id"), ignore_doc
        policy_id = str(ignore_doc["id"])

        yaml_resp = api.get_json(f"/api/compare-rules/policies/{quote(policy_id, safe='')}/export")
        yaml_body = yaml_resp.get("body")
        assert isinstance(yaml_body, str) and expected_pointer in yaml_body, yaml_resp
        assert f'planId: "{plan_id}"' in yaml_body, yaml_body

        unignore_doc = api.tr_post(
            "/api/compare-rules/quick-unignore-field",
            {
                "appId": APP_ID,
                "planId": plan_id,
                "fieldPath": field_path,
            },
        )
        assert unignore_doc.get("removedScope") == "plan", unignore_doc

        second_unignore = api.tr_post(
            "/api/compare-rules/quick-unignore-field",
            {
                "appId": APP_ID,
                "planId": plan_id,
                "fieldPath": field_path,
            },
        )
        assert second_unignore.get("removedScope") == "", second_unignore
    finally:
        api.post_json(
            "/api/compare-rules/quick-unignore-field",
            {"appId": APP_ID, "planId": plan_id, "fieldPath": field_path},
        )


def test_case_ignored_summary_and_recompare_progress_contract(
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    plan_id = replay_plan["plan_id"]
    plan_item_id = api.first_plan_item_id(plan_id)

    progress_doc = api.get_json(f"/api/report/recompareProgress/{quote(plan_id, safe='')}")
    assert progress_doc.get("responseStatusType", {}).get("responseCode") == 0, progress_doc

    cases = api.replay_cases(plan_item_id)
    assert cases, "expected replay cases for ignored-summary check"
    replay_id = string_field(cases[0], "replayId", "targetRequestId", "recordId")
    if replay_id:
        summary_doc = api.get_json(
            f"/api/report/queryCaseIgnoredSummary/{quote(plan_id, safe='')}/"
            f"{quote(plan_item_id, safe='')}/{quote(replay_id, safe='')}"
        )
        assert summary_doc.get("responseStatusType", {}).get("responseCode") == 0, summary_doc
