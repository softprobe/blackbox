"""Unified log pipeline compose smoke tests."""

from __future__ import annotations

import requests
from fixture_helpers import ReplayFixture
from unified_log_pipeline_helpers import (
    BoundedLookupWindow,
    JourneyCorrelationIds,
    assert_multi_component_sources,
    assert_row_correlation_fields,
    fetch_recorder_logs_until_sources,
)


def test_trace_id_log_lookup_returns_agent_app_backend_sources(
    session: requests.Session,
    replay_fixture: ReplayFixture,
) -> None:
    """existing journey trace id queries logs from all v1 sources."""
    ids = JourneyCorrelationIds.from_replay_fixture(replay_fixture)
    window = BoundedLookupWindow.for_fixture(replay_fixture)

    rows = fetch_recorder_logs_until_sources(
        session,
        trace_id=ids.trace_id,
        since=window.since,
        until=window.until,
    )

    assert rows
    assert_multi_component_sources(rows)
    for row in rows:
        assert_row_correlation_fields(row, trace_id=ids.trace_id)
        body = str(row.get("body") or "")
        for forbidden in ("test_unified_log_pipeline", "::test_", "nodeid"):
            assert forbidden not in body, f"log body must not contain harness label {forbidden!r}"


def test_replay_journey_unchanged_with_log_pipeline_enabled(
    replay_fixture: ReplayFixture,
) -> None:
    """replay fixture still completes when unified log pipeline is enabled in compose."""
    assert replay_fixture.trace_id, "replay fixture must capture trace_id"
    assert replay_fixture.replay_id
