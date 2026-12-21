"""Unit tests for Blackbox E2E invariant helpers."""

from __future__ import annotations

import pytest

from invariants import (
    assert_graph_edge_geometry,
    evaluate_graph_geometry,
    verify_capture_session_spans,
    verify_framework_session_spans,
    verify_trace_detail_payload,
)

pytestmark = pytest.mark.unit


def _valid_spans(session_id: str = "sess-123") -> list[dict]:
    return [
        {
            "trace_id": "trace-1",
            "span_id": "root-1",
            "session_id": session_id,
            "span_type": "GENERATION",
            "attributes": {"gen_ai.operation.name": "chat"},
        },
        {
            "trace_id": "trace-1",
            "span_id": "tool-1",
            "parent_span_id": "root-1",
            "attributes": {
                "session.id": session_id,
                "gen_ai.tool.name": "search_flights",
            },
        },
        {
            "trace_id": "trace-1",
            "span_id": "http-200",
            "parent_span_id": "tool-1",
            "attributes": {
                "sp.session.id": session_id,
                "http.request.method": "GET",
                "http.response.status_code": 200,
            },
        },
        {
            "trace_id": "trace-1",
            "span_id": "http-400",
            "parent_span_id": "tool-1",
            "attributes": {
                "session.id": session_id,
                "http.method": "POST",
                "status": 400,
            },
        },
    ]


class TestVerifyFrameworkSessionSpans:
    def test_valid_spans_return_no_errors(self) -> None:
        assert verify_framework_session_spans(_valid_spans(), "sess-123") == []

    def test_empty_spans_rejected(self) -> None:
        errors = verify_framework_session_spans([], "sess-123")
        assert errors == ["Expected non-empty spans array"]

    def test_mismatched_session_id_reported(self) -> None:
        spans = _valid_spans("sess-123")
        spans[1]["attributes"]["session.id"] = "other-sess"

        errors = verify_framework_session_spans(spans, "sess-123")
        assert any("session_id=other-sess" in err for err in errors)

    def test_missing_generation_span_reported(self) -> None:
        spans = [s for s in _valid_spans() if s["span_id"] != "root-1"]
        for s in spans:
            s.pop("parent_span_id", None)

        errors = verify_framework_session_spans(spans, "sess-123")
        assert "Missing LLM generation span" in errors

    def test_missing_tool_span_reported(self) -> None:
        spans = [s for s in _valid_spans() if s["span_id"] != "tool-1"]
        for s in spans:
            if s.get("parent_span_id") == "tool-1":
                s["parent_span_id"] = "root-1"

        errors = verify_framework_session_spans(spans, "sess-123")
        assert "Missing tool execution span" in errors

    def test_missing_http_2xx_span_reported(self) -> None:
        spans = [s for s in _valid_spans() if s["span_id"] != "http-200"]

        errors = verify_framework_session_spans(spans, "sess-123")
        assert "Missing outbound HTTP 2xx span" in errors

    def test_missing_http_400_span_reported(self) -> None:
        spans = [s for s in _valid_spans() if s["span_id"] != "http-400"]

        errors = verify_framework_session_spans(spans, "sess-123")
        assert "Missing outbound HTTP 400 span" in errors

    def test_orphan_parent_span_id_reported(self) -> None:
        spans = _valid_spans()
        spans[1]["parent_span_id"] = "non-existent-parent"

        errors = verify_framework_session_spans(spans, "sess-123")
        assert any("Orphan span tool-1" in err for err in errors)

    def test_parent_span_in_different_trace_is_orphan(self) -> None:
        spans = _valid_spans()
        spans[2]["trace_id"] = "trace-2"

        errors = verify_framework_session_spans(spans, "sess-123")
        assert any("Orphan span http-200" in err for err in errors)


class TestGraphGeometry:
    def test_valid_geometry_returns_no_errors(self) -> None:
        snapshot = {
            "edge_rects": [{"width": 120.0, "height": 24.0}],
            "anchor_rects": [{"width": 10.0, "height": 10.0}],
            "min_edges": 1,
        }
        assert evaluate_graph_geometry(snapshot) == []

    def test_too_few_edges_reported(self) -> None:
        snapshot = {
            "edge_rects": [{"width": 120.0, "height": 24.0}],
            "anchor_rects": [],
            "min_edges": 2,
        }
        errors = evaluate_graph_geometry(snapshot)
        assert errors == ["Expected at least 2 rendered edges, got 1"]

    def test_collapsed_zero_edge_reported(self) -> None:
        snapshot = {
            "edge_rects": [{"width": 0.0, "height": 0.0}, {"width": 52.0, "height": 0.0}],
            "anchor_rects": [{"width": 10.0, "height": 10.0}],
        }
        errors = evaluate_graph_geometry(snapshot)
        assert errors == ["Found 1 edge path(s) with zero bounding dimension"]

    def test_zero_height_anchor_reported(self) -> None:
        snapshot = {
            "edge_rects": [{"width": 50.0, "height": 20.0}],
            "anchor_rects": [{"width": 10.0, "height": 0.0}],
        }
        errors = evaluate_graph_geometry(snapshot)
        assert errors == ["Found 1 connector anchor(s) with zero bounding dimension"]

    def test_assert_graph_edge_geometry_passes_and_raises(self) -> None:
        class _FakeLocator:
            def __init__(self, payload: dict) -> None:
                self._payload = payload

            def evaluate(self, _script: str) -> dict:
                return self._payload

        valid_locator = _FakeLocator(
            {
                "edge_rects": [{"width": 40.0, "height": 12.0}],
                "anchor_rects": [{"width": 8.0, "height": 8.0}],
            }
        )
        result = assert_graph_edge_geometry(valid_locator, min_edges=1)
        assert len(result["edge_rects"]) == 1

        invalid_locator = _FakeLocator(
            {
                "edge_rects": [],
                "anchor_rects": [{"width": 8.0, "height": 0.0}],
            }
        )
        with pytest.raises(AssertionError, match="Graph edge geometry check failed"):
            assert_graph_edge_geometry(invalid_locator, min_edges=1)


class TestVerifyCaptureSessionSpans:
    def _capture_spans(self, session_id: str = "sess-web-1") -> list[dict]:
        return [
            {
                "trace_id": "trace-web-1",
                "span_id": "browser-1",
                "session_id": session_id,
                "attributes": {
                    "session.id": session_id,
                    "http.request.method": "POST",
                    "http.response.status_code": 200,
                },
            },
            {
                "trace_id": "trace-web-1",
                "span_id": "obi-server-1",
                "parent_span_id": "browser-1",
                "attributes": {
                    "http.request.method": "POST",
                    "http.response.status_code": 200,
                },
            },
        ]

    def test_valid_correlated_web_and_obi_spans(self) -> None:
        assert (
            verify_capture_session_spans(
                self._capture_spans(),
                session_id="sess-web-1",
                trace_id="trace-web-1",
            )
            == []
        )

    def test_missing_session_id_match_reported(self) -> None:
        spans = self._capture_spans("other-sess")
        errors = verify_capture_session_spans(spans, session_id="sess-web-1")
        assert any("other-sess" in err for err in errors)

    def test_orphan_parent_span_reported(self) -> None:
        spans = self._capture_spans()
        spans[1]["parent_span_id"] = "missing-parent"
        errors = verify_capture_session_spans(spans, session_id="sess-web-1")
        assert any("Orphan span obi-server-1" in err for err in errors)

    def test_uncorrelated_multiple_spans_reported(self) -> None:
        spans = self._capture_spans()
        spans[1].pop("parent_span_id")
        errors = verify_capture_session_spans(spans, session_id="sess-web-1")
        assert any("correlated child span" in err for err in errors)


class TestVerifyTraceDetailPayload:
    def _detail_spans(self, session_id: str = "sess-web-1") -> list[dict]:
        return [
            {
                "name": "POST",
                "service_name": "travel-ota-web",
                "span_kind": "CLIENT",
                "span_id": "browser-1",
                "parent_span_id": None,
                "attributes": {"http.response.status_code": "200", "session.id": session_id},
            },
            {
                "name": "POST /api/flights/search",
                "service_name": "travel-ota",
                "span_kind": "SERVER",
                "span_id": "obi-srv-1",
                "parent_span_id": "browser-1",
                "attributes": {"http.response.status_code": "200"},
            },
            {
                "name": "POST /*/*/airshopping",
                "service_name": "travel-ota",
                "span_kind": "CLIENT",
                "span_id": "obi-cli-1",
                "parent_span_id": "obi-srv-1",
                "attributes": {"http.response.status_code": "200"},
            },
            {
                "name": "softprobe.http.body.capture",
                "service_name": "travel-ota-web",
                "span_kind": "INTERNAL",
                "span_id": "body-1",
                "parent_span_id": "browser-1",
                "attributes": {
                    "session.id": session_id,
                    "http.response.status_code": "200",
                },
                "events": [
                    {
                        "name": "http.request",
                        "attributes": {"http.request.body": '{"fromCity":"LHR","toCity":"CDG"}'},
                    },
                    {
                        "name": "http.response",
                        "attributes": {"http.response.body": '{"flights":[{"id":"AF123"}]}'},
                    },
                ],
            },
        ]

    def test_valid_trace_detail_returns_no_errors(self) -> None:
        assert verify_trace_detail_payload(self._detail_spans(), "sess-web-1") == []

    def test_missing_obi_outbound_and_body_terms_reported(self) -> None:
        spans = [s for s in self._detail_spans() if s["span_id"] != "obi-cli-1"]
        spans[-1]["events"][0]["attributes"]["http.request.body"] = '{"fromCity":"JFK"}'
        errors = verify_trace_detail_payload(spans, "sess-web-1")
        assert any("airshopping" in err for err in errors)
        assert any("LHR" in err for err in errors)
        assert any("CDG" in err for err in errors)

    def test_leaked_capture_attributes_reported(self) -> None:
        spans = self._detail_spans()
        spans[0]["attributes"]["sp.capture.id"] = "cap-123"
        errors = verify_trace_detail_payload(spans, "sess-web-1")
        assert any("leaked capture attributes" in err and "sp.capture.id" in err for err in errors)

    def test_leaked_http_body_attributes_in_span_attributes_reported(self) -> None:
        spans = self._detail_spans()
        spans[-1]["attributes"]["http.request.body.content"] = '{"fromCity":"LHR","toCity":"CDG"}'
        errors = verify_trace_detail_payload(spans, "sess-web-1")
        assert any(
            "leaked HTTP body attributes" in err and "http.request.body.content" in err
            for err in errors
        )
