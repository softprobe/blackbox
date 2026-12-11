"""Offline unit tests for Blackbox E2E client, auth, workload, and polling helpers."""

from __future__ import annotations

import json

import httpx
import pytest

from clients import (
    McpClient,
    TheLakeClient,
    extract_spans_payload,
    extract_trace_id_from_traceparent,
    normalize_span,
    trigger_workload,
)

pytestmark = pytest.mark.unit


class TestSpanAndTraceHelpers:
    def test_extract_trace_id_from_traceparent(self) -> None:
        trace_id = "0123456789abcdef0123456789abcdef"
        assert extract_trace_id_from_traceparent(f"00-{trace_id}-0123456789abcdef-01") == trace_id
        assert extract_trace_id_from_traceparent("invalid") is None
        assert extract_trace_id_from_traceparent(None) is None

    def test_normalize_span_promotes_session_id(self) -> None:
        span = normalize_span({"span_id": "s1", "attributes": {"session.id": "sess-1"}})
        assert span["session_id"] == "sess-1"

        span2 = normalize_span({"span_id": "s2", "attributes": {"sp.session.id": "sess-2"}})
        assert span2["session_id"] == "sess-2"

    def test_extract_spans_payload_handles_list_items_and_spans(self) -> None:
        raw = [{"span_id": "a", "attributes": {"session.id": "s"}}]
        assert extract_spans_payload(raw)[0]["session_id"] == "s"
        assert extract_spans_payload({"items": raw})[0]["span_id"] == "a"
        assert extract_spans_payload({"spans": raw})[0]["span_id"] == "a"
        assert extract_spans_payload(None) == []


class TestWorkloadAndTheLakeClient:
    def test_trigger_workload_correlates_session_and_trace_id(self) -> None:
        seen_headers: list[dict[str, str]] = []
        trace_id = "abcdef0123456789abcdef0123456789"

        def handler(request: httpx.Request) -> httpx.Response:
            seen_headers.append(dict(request.headers))
            payload = json.loads(request.content.decode())
            status = 200 if payload else 400
            return httpx.Response(
                status,
                headers={"traceparent": f"00-{trace_id}-1111222233334444-01"},
                json={"ok": status == 200},
            )

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            result = trigger_workload("http://127.0.0.1:18080", "sess-wl", client=client)

        assert result.session_id == "sess-wl"
        assert result.trace_ids == (trace_id,)
        assert [r.status_code for r in result.responses] == [200, 400]
        assert all(h["x-softprobe-session-id"] == "sess-wl" for h in seen_headers)

    def test_thelake_poll_retries_transient_and_terminates_on_predicate(self) -> None:
        attempts = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return httpx.Response(503, text="starting")
            if attempts == 2:
                return httpx.Response(200, json={"items": [{"span_id": "s1", "attributes": {}}]})
            return httpx.Response(
                200,
                json={
                    "items": [
                        {"span_id": "s1", "attributes": {"session.id": "sess-poll"}},
                        {"span_id": "s2", "attributes": {"sp.session.id": "sess-poll"}},
                    ]
                },
            )

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            lake = TheLakeClient("http://127.0.0.1:8080", "tok", client=http)
            spans = lake.poll_session_spans(
                "sess-poll",
                predicate=lambda items: len(items) >= 2,
                timeout_s=2.0,
                poll_interval_s=0.01,
            )

        assert attempts == 3
        assert len(spans) == 2
        assert all(s["session_id"] == "sess-poll" for s in spans)

    def test_thelake_poll_raises_timeout_with_context(self) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"items": []})

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            lake = TheLakeClient("http://127.0.0.1:8080", "tok", client=http)
            with pytest.raises(TimeoutError, match="sess-missing"):
                lake.poll_session_spans("sess-missing", timeout_s=0.05, poll_interval_s=0.01)

    def test_thelake_search_raises_on_non_retryable_400(self) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(400, text="bad query")

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            lake = TheLakeClient("http://127.0.0.1:8080", "tok", client=http)
            with pytest.raises(httpx.HTTPStatusError):
                lake.search_session_spans("sess-err")

    def test_thelake_traces_and_detail(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/v1/sessions/sess-1":
                return httpx.Response(
                    200,
                    json={"spans": [{"trace_id": "t1"}, {"trace_id": "t1"}, {"trace_id": "t2"}]},
                )
            if request.url.path == "/v1/traces/t1":
                return httpx.Response(200, json={"trace_id": "t1", "spans": [{"span_id": "s1"}]})
            return httpx.Response(404)

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            lake = TheLakeClient("http://127.0.0.1:8080", "tok", client=http)
            assert lake.get_session_traces("sess-1") == ["t1", "t2"]
            assert lake.get_trace_details("t1")["spans"] == [{"span_id": "s1"}]


class TestMcpClient:
    def test_mcp_client_handles_json_and_sse_and_errors(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            req = json.loads(request.content.decode())
            method = req["method"]
            if method == "tools/list":
                return httpx.Response(
                    200,
                    json={"jsonrpc": "2.0", "id": req["id"], "result": {"tools": [{"name": "whoami"}]}},
                )
            tool = req["params"]["name"]
            if tool == "get_session_spans":
                payload = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {
                            "content": [
                                {
                                    "type": "text",
                                    "text": json.dumps(
                                        {"spans": [{"span_id": "sp1", "attributes": {"session.id": "s-1"}}]}
                                    ),
                                }
                            ]
                        },
                    }
                )
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"event: message\ndata: {payload}\n\n",
                )
            if tool == "failing_tool":
                return httpx.Response(
                    200,
                    json={
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {"isError": True, "content": [{"type": "text", "text": "boom"}]},
                    },
                )
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": {"content": [{"type": "text", "text": json.dumps({"ok": True})}]},
                },
            )

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            mcp = McpClient("https://explorer.example.test/mcp", "bearer-tok", client=http)
            assert [t["name"] for t in mcp.list_tools()] == ["whoami"]
            assert mcp.whoami() == {"ok": True}
            spans = mcp.get_session_spans("s-1")
            assert spans[0]["session_id"] == "s-1"
            with pytest.raises(RuntimeError, match="boom"):
                mcp.call_tool("failing_tool")

    def test_mcp_client_omits_empty_bearer_token_header(self) -> None:
        seen_headers: list[dict[str, str]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_headers.append(dict(request.headers))
            req = json.loads(request.content.decode())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": {"content": [{"type": "text", "text": json.dumps({"ok": True})}]},
                },
            )

        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            mcp = McpClient("http://127.0.0.1:4101/mcp", "", client=http)
            assert mcp.whoami() == {"ok": True}

        assert len(seen_headers) == 1
        assert "authorization" not in seen_headers[0]
