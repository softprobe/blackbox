"""Storage-agnostic E2E for retention config, record browse fragments, metrics buckets, and completeness."""

from __future__ import annotations

from urllib.parse import urlencode

import requests
from api_client import SpAPI
from support import (
    APP_ID,
    fetch_agg_operations,
    fetch_records_for_operation,
    unwrap_body,
)


def test_retention_config_roundtrip_and_bounds_validation(require_stack: None) -> None:
    guest_api = SpAPI()
    guest_api.login_guest()
    guest_resp = guest_api.get_json("/api/config/retention")
    assert guest_resp.get("responseStatusType", {}).get("responseCode") != 0, guest_resp

    api = SpAPI()
    initial_resp = api.get_json("/api/config/retention")
    assert initial_resp.get("responseStatusType", {}).get("responseCode") == 0, initial_resp
    initial_body = initial_resp.get("body") if isinstance(initial_resp.get("body"), dict) else {}

    try:
        invalid_neg = api.session.put(
            f"{api.base}/api/config/retention",
            headers=api._headers(),
            json={"recordingDays": -1, "logDays": 7, "replayDays": 14},
            timeout=30,
        )
        invalid_neg.raise_for_status()
        assert invalid_neg.json().get("responseStatusType", {}).get("responseCode") != 0, (
            invalid_neg.json()
        )

        invalid_huge = api.session.put(
            f"{api.base}/api/config/retention",
            headers=api._headers(),
            json={"recordingDays": 10001, "logDays": 7, "replayDays": 14},
            timeout=30,
        )
        invalid_huge.raise_for_status()
        assert invalid_huge.json().get("responseStatusType", {}).get("responseCode") != 0, (
            invalid_huge.json()
        )

        valid_put = api.session.put(
            f"{api.base}/api/config/retention",
            headers=api._headers(),
            json={"recordingDays": 14, "logDays": 30, "replayDays": 14},
            timeout=30,
        )
        valid_put.raise_for_status()
        assert valid_put.json().get("responseStatusType", {}).get("responseCode") == 0, (
            valid_put.json()
        )

        readback = unwrap_body(api.get_json("/api/config/retention"))
        assert readback.get("recordingDays") == 14, readback
        assert readback.get("logDays") == 30, readback
        assert readback.get("replayDays") == 14, readback
    finally:
        api.session.put(
            f"{api.base}/api/config/retention",
            headers=api._headers(),
            json={
                "recordingDays": initial_body.get("recordingDays"),
                "logDays": initial_body.get("logDays"),
                "replayDays": initial_body.get("replayDays"),
            },
            timeout=30,
        )


def test_record_browse_overview_calls_and_missing_trace_contract(
    session: requests.Session,
    recording_context: dict[str, int],
) -> None:
    api = SpAPI()
    api.login_guest()
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]
    operations = fetch_agg_operations(session, begin_ms, end_ms)
    search_op = next(
        (
            op
            for op in operations
            if str(op.get("operationName") or "").replace(" ", "") == "/api/flights/search"
        ),
        None,
    )
    assert search_op, f"missing /api/flights/search in {operations}"
    records = fetch_records_for_operation(session, search_op, begin_ms, end_ms)
    assert records, "expected at least one recorded search trace"
    trace_id = str(records[0]["traceId"])

    overview_doc = api.post_json(
        "/api/storage/record/overview",
        {"traceId": trace_id, "appId": APP_ID},
    )
    assert overview_doc.get("responseStatusType", {}).get("responseCode") == 0, overview_doc
    overview = overview_doc.get("body")
    assert isinstance(overview, dict), overview_doc
    assert int(overview.get("totalCalls") or 0) >= 1, overview
    assert int(overview.get("totalBodyChars") or 0) > 0, overview
    assert isinstance(overview.get("categories"), list) and len(overview["categories"]) >= 1, (
        overview
    )

    calls_doc = api.post_json(
        "/api/storage/record/calls",
        {"traceId": trace_id, "category": "Servlet", "limit": 10, "appId": APP_ID},
    )
    assert calls_doc.get("responseStatusType", {}).get("responseCode") == 0, calls_doc
    calls_body = calls_doc.get("body")
    assert isinstance(calls_body, dict), calls_doc
    items = calls_body.get("items")
    assert isinstance(items, list) and len(items) >= 1, calls_body
    first_call = items[0]
    assert first_call.get("id") and first_call.get("operationName"), first_call

    frag_doc = api.get_json(
        f"/api/storage/record/body?{urlencode({'traceId': trace_id, 'category': 'Servlet', 'id': first_call['id'], 'side': 'response', 'appId': APP_ID})}"
    )
    assert frag_doc.get("responseStatusType", {}).get("responseCode") == 0, frag_doc
    frag = frag_doc.get("body")
    assert isinstance(frag, dict) and int(frag.get("totalChars") or 0) > 0, frag_doc
    assert isinstance(frag.get("text"), str) and len(frag["text"]) > 0, frag

    # Backend storage auth hardening guards /api/storage/record/overview
    # with APP_ACCESS and fails closed (responseCode=2, No permission) whenever traceId cannot
    # be resolved to a stored app for non-super-admin callers (including guest and selfhost
    # anonymous sessions), blocking decoy-appId trace existence probes.
    missing_doc = api.post_json(
        "/api/storage/record/overview",
        {"traceId": "missing-trace-0000000000000000", "appId": APP_ID},
    )
    assert missing_doc.get("responseStatusType", {}).get("responseCode") == 2, missing_doc
    assert missing_doc.get("responseStatusType", {}).get("responseDesc") == "No permission", (
        missing_doc
    )
    assert missing_doc.get("body") is None, missing_doc


def test_record_rate_buckets_versions_and_completeness_endpoints(
    recording_context: dict[str, int],
    replay_plan: dict[str, str],
) -> None:
    api = SpAPI()
    api.login_guest()
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]

    bucket_ms = 60_000
    bucket_begin_ms = (begin_ms // bucket_ms) * bucket_ms
    bucket_end_ms = ((end_ms // bucket_ms) + 1) * bucket_ms
    buckets_doc = api.post_json(
        "/api/report/recordRateBuckets",
        {"appId": APP_ID, "beginTime": bucket_begin_ms, "endTime": bucket_end_ms},
    )
    assert buckets_doc.get("responseStatusType", {}).get("responseCode") == 0, buckets_doc
    buckets_body = unwrap_body(buckets_doc)
    buckets = buckets_body.get("buckets")
    assert isinstance(buckets, list) and len(buckets) >= 1, buckets_doc
    assert sum(int(b.get("count") or 0) for b in buckets if isinstance(b, dict)) >= 1, buckets_body

    count_doc = api.tr_post(
        "/api/report/countRecord",
        {"appId": APP_ID, "beginTime": begin_ms, "endTime": end_ms},
    )
    assert isinstance(count_doc, dict), count_doc
    assert int(count_doc.get("recordedCaseCount") or 0) >= 1, count_doc

    missing_window_versions = api.post_json(
        "/api/report/listRecordVersions",
        {"appId": APP_ID, "categories": ["Servlet"]},
    )
    assert missing_window_versions.get("responseStatusType", {}).get("responseCode") != 0, (
        missing_window_versions
    )

    valid_versions = api.post_json(
        "/api/report/listRecordVersions",
        {
            "appId": APP_ID,
            "categories": ["Servlet"],
            "beginTime": begin_ms,
            "endTime": end_ms,
        },
    )
    assert valid_versions.get("responseStatusType", {}).get("responseCode") == 0, valid_versions
    versions_body = unwrap_body(valid_versions)
    assert versions_body.get("countsAvailable") is True, versions_body
    version_items = versions_body.get("versions") or []
    unknown_count = int(versions_body.get("unknownVersionCount") or 0)
    total_versioned = (
        sum(int(v.get("count") or 0) for v in version_items if isinstance(v, dict)) + unknown_count
    )
    assert total_versioned >= 1, versions_body

    incomplete_doc = api.post_json(
        "/api/report/queryRecordIncompleteCases",
        {"planId": replay_plan["plan_id"]},
    )
    assert incomplete_doc.get("responseStatusType", {}).get("responseCode") == 0, incomplete_doc
