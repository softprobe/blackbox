"""Unified log pipeline acceptance tests.

Reuses existing demo-ota journey trace ids — no extra record/replay roundtrips.
"""

from __future__ import annotations

import time
from typing import Any

import requests
from fixture_helpers import ReplayFixture
from support import api_url
from unified_log_pipeline_helpers import (
    DEFAULT_LOG_QUERY_POLL_SECONDS,
    DEFAULT_LOG_QUERY_WAIT_SECONDS,
    BoundedLookupWindow,
    JourneyCorrelationIds,
    assert_multi_component_sources,
    fetch_recorder_logs,
)


def test_acceptance_trace_id_query_wiring(
    session: requests.Session,
    replay_fixture: ReplayFixture,
) -> None:
    """trace-id API returns multi-source rows for an existing journey."""
    ids = JourneyCorrelationIds.from_replay_fixture(replay_fixture)
    window = BoundedLookupWindow.for_fixture(replay_fixture)

    payload = fetch_recorder_logs(
        session,
        trace_id=ids.trace_id,
        since=window.since,
        until=window.until,
    )
    rows = payload.get("rows") or []
    assert rows, "expected at least one log row for journey trace_id"
    assert_multi_component_sources(rows)
    assert payload.get("lookup", {}).get("type") == "trace"
    assert payload.get("lookup", {}).get("value") == ids.trace_id


def test_acceptance_replay_id_filter_scopes_rows_to_that_run(
    session: requests.Session,
    replay_fixture: ReplayFixture,
) -> None:
    """A replay ID retains the baseline. Adding mode=replay selects only that run."""
    window = BoundedLookupWindow.for_fixture(replay_fixture)
    ids = JourneyCorrelationIds.from_replay_fixture(replay_fixture)

    params = {
        "trace_id": ids.trace_id,
        "since": window.since,
        "until": window.until,
        "replay_id": replay_fixture.replay_id,
    }
    deadline = time.monotonic() + DEFAULT_LOG_QUERY_WAIT_SECONDS
    body: dict[str, Any] = {}
    rows: list[dict[str, Any]] = []
    while True:
        response = session.get(
            f"{api_url().rstrip('/')}/api/recorder/logs",
            params=params,
            timeout=30,
        )
        response.raise_for_status()
        body = response.json()
        if "responseStatusType" in body:
            break
        rows = body.get("rows") or []
        if any(r.get("replay_id") == replay_fixture.replay_id for r in rows):
            break
        if time.monotonic() >= deadline:
            break
        time.sleep(DEFAULT_LOG_QUERY_POLL_SECONDS)
    assert "responseStatusType" not in body, (
        f"replay_id must be accepted as a filter, got error envelope: {body}"
    )
    assert body.get("lookup", {}).get("value") == ids.trace_id
    rows = body.get("rows") or []
    assert rows, (
        "expected replay-run rows for the journey's replay_id "
        f"{replay_fixture.replay_id} — replay-side app/agent logs should be "
        "stamped with the run id"
    )
    leaked = [
        r.get("replay_id")
        for r in rows
        if r.get("replay_id") and r.get("replay_id") != replay_fixture.replay_id
    ]
    assert not leaked, f"replay_id filter leaked rows from other replay runs: {leaked[:5]}"
    assert any(r.get("replay_id") == replay_fixture.replay_id for r in rows), (
        f"expected at least one row stamped with replay_id {replay_fixture.replay_id}; "
        "got only baseline rows, which would also be the answer for a nonexistent run"
    )

    only_run = session.get(
        f"{api_url().rstrip('/')}/api/recorder/logs",
        params={
            "trace_id": ids.trace_id,
            "since": window.since,
            "until": window.until,
            "replay_id": replay_fixture.replay_id,
            "mode": "replay",
        },
        timeout=30,
    )
    only_run_body = only_run.json()
    assert "responseStatusType" not in only_run_body, (
        f"mode+replay_id must compose, got error envelope: {only_run_body}"
    )
    only_run_rows = only_run_body.get("rows") or []
    assert only_run_rows, "mode=replay&replay_id=X should still return that run's rows"
    assert all(r.get("replay_id") == replay_fixture.replay_id for r in only_run_rows), (
        "mode=replay&replay_id=X must yield exactly that run: "
        f"{[r.get('replay_id') for r in only_run_rows[:5]]}"
    )

    bogus = session.get(
        f"{api_url().rstrip('/')}/api/recorder/logs",
        params={
            "trace_id": ids.trace_id,
            "since": window.since,
            "until": window.until,
            "replay_id": "ffffffffffffffff",
            "mode": "replay",
        },
        timeout=30,
    )
    bogus_body = bogus.json()
    assert "responseStatusType" not in bogus_body
    assert not (bogus_body.get("rows") or []), (
        "unknown replay_id must yield empty rows, not an error"
    )
