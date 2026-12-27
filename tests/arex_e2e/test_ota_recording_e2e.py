"""Recording contract via the Arex API (listRecordedOperations + replayCase)."""

from __future__ import annotations

import time

from support import (
    E2E_TRACEPARENT_SPAN_ID,
    E2E_TRACEPARENT_TRACE_ID,
    HTTP_CLIENT_CATEGORY,
    REQUIRED_SERVLET_ENDPOINTS,
    SEARCH_SERVLET_ENDPOINT,
    assert_required_ndc_http_client_paths,
    assert_required_servlet_endpoints_recorded,
    assert_servlet_recording_trace_id,
    build_traceparent,
    replay_case_servlet_count,
    send_ota_search,
)


def test_upstream_http_dependency_operations_listed(dependency_operation_map) -> None:
    op_map = dependency_operation_map
    assert HTTP_CLIENT_CATEGORY in op_map
    assert len(op_map[HTTP_CLIENT_CATEGORY]) >= 1


def test_http_client_covers_all_ndc_paths(dependency_operation_map) -> None:
    assert_required_ndc_http_client_paths(dependency_operation_map)


def test_servlet_covers_all_ota_endpoints(session, recording_context: dict[str, int]) -> None:
    begin_ms = recording_context["begin_ms"]
    end_ms = recording_context["end_ms"]
    assert_required_servlet_endpoints_recorded(session, begin_ms, end_ms)

    # One extra search with traceparent (reuses registered app; no second register_app).
    trace_begin_ms = int(time.time() * 1000) - 5_000
    traceparent = build_traceparent(E2E_TRACEPARENT_TRACE_ID, E2E_TRACEPARENT_SPAN_ID)
    send_ota_search(session, extra_headers={"traceparent": traceparent})
    trace_end_ms = int(time.time() * 1000) + 60_000
    assert_servlet_recording_trace_id(
        session,
        SEARCH_SERVLET_ENDPOINT,
        trace_begin_ms,
        trace_end_ms,
        E2E_TRACEPARENT_TRACE_ID,
    )


def test_list_recorded_operations_excludes_servlet_entry_points(dependency_operation_map) -> None:
    assert "Servlet" not in dependency_operation_map


def test_servlet_entry_point_cases_readable(session, recording_context: dict[str, int]) -> None:
    assert replay_case_servlet_count(session, **recording_context) >= len(
        REQUIRED_SERVLET_ENDPOINTS
    )
