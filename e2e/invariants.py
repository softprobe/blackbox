"""Pure invariant helpers for Blackbox session spans and Explorer graph geometry."""

from __future__ import annotations

import math
from typing import Any, Mapping, Sequence


def _status_of(span: Mapping[str, Any]) -> float | None:
    attrs = span.get("attributes") or {}
    raw = attrs.get("http.response.status_code")
    if raw is None:
        raw = attrs.get("status")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    if math.isnan(value):
        return None
    return value


def verify_framework_session_spans(
    spans: Sequence[Mapping[str, Any]],
    session_id: str,
) -> list[str]:
    """Validate that a captured session tree covers LLM, tool, and HTTP spans."""
    if not isinstance(spans, (list, tuple)) or len(spans) == 0:
        return ["Expected non-empty spans array"]

    errors: list[str] = []
    by_key: dict[tuple[Any, Any], Mapping[str, Any]] = {}

    for span in spans:
        by_key[(span.get("trace_id"), span.get("span_id"))] = span
        attrs = span.get("attributes") or {}
        sid = (
            span.get("session_id")
            or attrs.get("session.id")
            or attrs.get("sp.session.id")
        )
        if sid != session_id:
            errors.append(
                f"Span {span.get('span_id')} has session_id={sid}, expected {session_id}"
            )

    has_generation = any(
        span.get("span_type") == "GENERATION"
        or (span.get("attributes") or {}).get("observation_type") == "generation"
        or bool((span.get("attributes") or {}).get("gen_ai.operation.name"))
        for span in spans
    )
    if not has_generation:
        errors.append("Missing LLM generation span")

    tool_spans = [
        span
        for span in spans
        if span.get("span_type") == "TOOL"
        or bool((span.get("attributes") or {}).get("gen_ai.tool.name"))
    ]
    if not tool_spans:
        errors.append("Missing tool execution span")

    http_spans = [
        span
        for span in spans
        if bool((span.get("attributes") or {}).get("http.request.method"))
        or bool((span.get("attributes") or {}).get("http.method"))
        or (span.get("attributes") or {}).get("http.response.status_code") is not None
        or (span.get("attributes") or {}).get("status") is not None
    ]

    if not any(
        (status := _status_of(span)) is not None and 200 <= status < 300
        for span in http_spans
    ):
        errors.append("Missing outbound HTTP 2xx span")

    if not any(_status_of(span) == 400 for span in http_spans):
        errors.append("Missing outbound HTTP 400 span")

    for span in [*tool_spans, *http_spans]:
        parent_span_id = span.get("parent_span_id")
        if parent_span_id and (span.get("trace_id"), parent_span_id) not in by_key:
            errors.append(
                f"Orphan span {span.get('span_id')}: parent_span_id={parent_span_id} "
                f"not found in trace {span.get('trace_id')}"
            )

    return errors


def verify_capture_session_spans(
    spans: Sequence[Mapping[str, Any]],
    session_id: str,
    trace_id: str | None = None,
) -> list[str]:
    """Validate browser + OBI correlated HTTP spans for a captured web session."""
    if not isinstance(spans, (list, tuple)) or len(spans) == 0:
        return ["Expected non-empty spans array"]

    errors: list[str] = []
    by_key: dict[tuple[Any, Any], Mapping[str, Any]] = {}
    matched_session = False

    for span in spans:
        by_key[(span.get("trace_id"), span.get("span_id"))] = span
        attrs = span.get("attributes") or {}
        sid = (
            span.get("session_id")
            or attrs.get("session.id")
            or attrs.get("sp.session.id")
        )
        if sid == session_id:
            matched_session = True
        elif sid is not None and sid != "":
            errors.append(
                f"Span {span.get('span_id')} has session_id={sid}, expected {session_id}"
            )

    if not matched_session:
        errors.append(f"No span carried session_id={session_id}")

    if trace_id and not any(span.get("trace_id") == trace_id for span in spans):
        errors.append(f"Expected trace_id={trace_id} not found in session spans")

    http_spans = [
        span
        for span in spans
        if bool((span.get("attributes") or {}).get("http.request.method"))
        or bool((span.get("attributes") or {}).get("http.method"))
        or (span.get("attributes") or {}).get("http.response.status_code") is not None
        or (span.get("attributes") or {}).get("http.status_code") is not None
        or (span.get("attributes") or {}).get("status") is not None
    ]

    if http_spans and not any(
        (status := _status_of(span)) is not None and 200 <= status < 300
        for span in http_spans
    ):
        errors.append("Missing HTTP 2xx span")

    if any(span.get("status_code") == "ERROR" for span in spans):
        errors.append("Found span with ERROR status_code")

    correlated_children = 0
    for span in spans:
        parent_span_id = span.get("parent_span_id")
        if parent_span_id:
            if (span.get("trace_id"), parent_span_id) not in by_key:
                errors.append(
                    f"Orphan span {span.get('span_id')}: parent_span_id={parent_span_id} "
                    f"not found in trace {span.get('trace_id')}"
                )
            else:
                correlated_children += 1

    if len(spans) > 1 and correlated_children == 0:
        errors.append("Expected correlated child span with parent_span_id in trace")

    return errors


LEGACY_HTTP_BODY_ATTRIBUTES: frozenset[str] = frozenset({
    "http.request.body",
    "http.request.body.content",
    "http.request_body",
    "sp.http.request.body",
    "http.response.body",
    "http.response.body.content",
    "http.response_body",
    "sp.http.response.body",
})


def canonical_http_event_body(span: Mapping[str, Any], direction: str) -> str | None:
    """Return the canonical `softprobe.telemetry.v1` HTTP Span Event body for `request`/`response`."""
    event_name = f"http.{direction}"
    body_key = f"http.{direction}.body"
    for event in span.get("events") or ():
        if not isinstance(event, Mapping) or event.get("name") != event_name:
            continue
        ev_attrs = event.get("attributes") or {}
        if isinstance(ev_attrs, Mapping) and body_key in ev_attrs:
            val = ev_attrs[body_key]
            return val if isinstance(val, str) else str(val)
    return None


def verify_trace_detail_payload(
    detail_spans: Sequence[Mapping[str, Any]],
    session_id: str,
    *,
    expected_terms: Sequence[str] = ("LHR", "CDG"),
) -> list[str]:
    """Validate full trace details: browser root, OBI server+outbound spans, 200 status, and HTTP body capture."""
    if not isinstance(detail_spans, (list, tuple)) or len(detail_spans) == 0:
        return ["Expected non-empty trace detail spans"]

    errors: list[str] = []
    browser_post = next(
        (
            s
            for s in detail_spans
            if s.get("service_name") == "travel-ota-web"
            and s.get("span_kind") == "CLIENT"
            and "POST" in str(s.get("name") or "")
        ),
        None,
    )
    if browser_post is None:
        errors.append("Missing browser POST span (travel-ota-web CLIENT)")
    elif _status_of(browser_post) != 200:
        errors.append(f"Expected browser POST status 200, got {_status_of(browser_post)}")

    obi_server = next(
        (
            s
            for s in detail_spans
            if s.get("service_name") == "travel-ota"
            and s.get("span_kind") == "SERVER"
            and "/api/flights/search" in str(s.get("name") or "")
        ),
        None,
    )
    if obi_server is None:
        errors.append("Missing OBI server span POST /api/flights/search")
    else:
        if _status_of(obi_server) != 200:
            errors.append(f"Expected OBI server status 200, got {_status_of(obi_server)}")
        if browser_post and obi_server.get("parent_span_id") != browser_post.get("span_id"):
            errors.append(
                f"OBI server parent_span_id={obi_server.get('parent_span_id')} != browser_post={browser_post.get('span_id')}"
            )

    obi_outbound = next(
        (
            s
            for s in detail_spans
            if s.get("service_name") == "travel-ota"
            and s.get("span_kind") == "CLIENT"
            and "airshopping" in str(s.get("name") or "").lower()
        ),
        None,
    )
    if obi_outbound is None:
        errors.append("Missing OBI outbound client span (*airshopping)")
    else:
        if _status_of(obi_outbound) != 200:
            errors.append(f"Expected OBI outbound status 200, got {_status_of(obi_outbound)}")
        if obi_server and obi_outbound.get("parent_span_id") != obi_server.get("span_id"):
            errors.append(
                f"OBI outbound parent_span_id={obi_outbound.get('parent_span_id')} != obi_server={obi_server.get('span_id')}"
            )

    body_span = next(
        (s for s in detail_spans if s.get("name") == "softprobe.http.body.capture"),
        None,
    )
    if body_span is None:
        errors.append("Missing softprobe.http.body.capture span")
    else:
        attrs = body_span.get("attributes") or {}
        req_body = canonical_http_event_body(body_span, "request") or ""
        res_body = canonical_http_event_body(body_span, "response") or ""
        sid = attrs.get("session.id") or attrs.get("sp.session.id") or body_span.get("session_id")
        if sid and sid != session_id:
            errors.append(f"Body capture session_id={sid}, expected {session_id}")
        for term in expected_terms:
            if term not in req_body:
                errors.append(f"Captured request body missing {term!r}")
        if not res_body.strip():
            errors.append("Captured response body is empty")

    forbidden_attrs = {"capture_id", "sp.capture.id", "x-softprobe-capture-id", "sp.capture.source"}
    for span in detail_spans:
        attrs = span.get("attributes") or {}
        leaked = sorted(k for k in forbidden_attrs if k in attrs)
        if leaked:
            errors.append(f"Span {span.get('name')!r} leaked capture attributes: {leaked}")
        leaked_bodies = sorted(k for k in LEGACY_HTTP_BODY_ATTRIBUTES if k in attrs)
        if leaked_bodies:
            errors.append(
                f"Span {span.get('name')!r} leaked HTTP body attributes into span.attributes: {leaked_bodies}"
            )

    return errors


def evaluate_graph_geometry(snapshot: Mapping[str, Any]) -> list[str]:
    """Validate that rendered React Flow edges and connector anchors have non-zero size."""
    edge_rects = snapshot.get("edge_rects") or []
    anchor_rects = snapshot.get("anchor_rects") or []
    min_edges = snapshot.get("min_edges", 1)
    errors: list[str] = []

    if len(edge_rects) < min_edges:
        errors.append(
            f"Expected at least {min_edges} rendered edges, got {len(edge_rects)}"
        )

    zero_edges = [
        rect
        for rect in edge_rects
        if not (rect.get("width", 0) > 0 or rect.get("height", 0) > 0)
    ]
    if zero_edges:
        errors.append(
            f"Found {len(zero_edges)} edge path(s) with zero bounding dimension"
        )

    zero_anchors = [
        rect
        for rect in anchor_rects
        if not (rect.get("width", 0) > 0 and rect.get("height", 0) > 0)
    ]
    if zero_anchors:
        errors.append(
            f"Found {len(zero_anchors)} connector anchor(s) with zero bounding dimension"
        )

    return errors


_MEASURE_GRAPH_JS = """(root) => {
  const toRect = (el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  };
  const edge_rects = Array.from(root.querySelectorAll(".react-flow__edge-path")).map(toRect);
  const anchor_rects = Array.from(root.querySelectorAll(".e2e-connector__anchor")).map(toRect);
  return { edge_rects, anchor_rects };
}"""


def measure_graph_geometry(graph_root: Any) -> dict[str, list[dict[str, float]]]:
    """Measure React Flow edge paths and connector anchors inside a Playwright locator."""
    return graph_root.evaluate(_MEASURE_GRAPH_JS)


def assert_graph_edge_geometry(
    graph_root: Any,
    *,
    min_edges: int = 1,
) -> dict[str, list[dict[str, float]]]:
    """Assert that every rendered edge path and connector anchor has non-zero geometry."""
    snapshot = measure_graph_geometry(graph_root)
    errors = evaluate_graph_geometry({**snapshot, "min_edges": min_edges})
    if errors:
        raise AssertionError(f"Graph edge geometry check failed: {'; '.join(errors)}")
    return snapshot
