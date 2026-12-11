"""Shared HTTP, TheLake, workload, auth, and MCP helpers for Blackbox E2E."""

from __future__ import annotations

import json
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Sequence

import httpx

_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$")
_RETRYABLE_STATUSES = frozenset({502, 503, 504})


@dataclass(frozen=True)
class AuthSession:
    """Resolved authentication and workspace/agent context for Blackbox E2E."""

    workspace_id: str
    agent_api_key: str = field(repr=False)


@dataclass(frozen=True)
class WorkloadResponse:
    """Single HTTP response observed while triggering a demo workload."""

    url: str
    status_code: int
    trace_id: str | None
    body: Any


@dataclass(frozen=True)
class WorkloadResult:
    """Aggregated outcome of a correlated workload run against demo_url."""

    session_id: str
    trace_ids: tuple[str, ...]
    responses: tuple[WorkloadResponse, ...]


def extract_trace_id_from_traceparent(header: str | None) -> str | None:
    """Extract the 32-hex-char trace ID from a W3C traceparent header."""
    if not header:
        return None
    match = _TRACEPARENT_RE.match(header.strip().lower())
    return match.group(1) if match else None


def normalize_span(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize span fields across TheLake and MCP response envelopes."""
    span = dict(raw)
    attrs = dict(span.get("attributes") or {})
    span["attributes"] = attrs
    if not span.get("session_id"):
        sid = attrs.get("session.id") or attrs.get("sp.session.id")
        if sid:
            span["session_id"] = sid
    return span


def extract_spans_payload(payload: Any) -> list[dict[str, Any]]:
    """Extract and normalize spans from list, {items: ...}, or {spans: ...} payloads."""
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, Mapping):
        raw_items = payload.get("items") or payload.get("spans") or []
    else:
        raw_items = []
    return [normalize_span(item) for item in raw_items if isinstance(item, Mapping)]


DEFAULT_WORKLOAD_REQUESTS: tuple[dict[str, Any], ...] = (
    {
        "method": "POST",
        "path": "/api/flights/search",
        "json": {
            "fromCity": "LHR",
            "toCity": "CDG",
            "departureDate": "2026-12-01",
            "tripType": "ONE_WAY",
            "cabinClass": "ECONOMY",
            "passengerInfo": {"adults": 1, "children": 0, "infants": 0},
        },
    },
    {
        "method": "POST",
        "path": "/api/flights/search",
        "json": {},
    },
)


def trigger_workload(
    demo_url: str,
    session_id: str,
    *,
    requests_spec: Sequence[Mapping[str, Any]] | None = None,
    client: httpx.Client | None = None,
    timeout_s: float = 30.0,
) -> WorkloadResult:
    """Trigger correlated HTTP requests against demo_url tagged with session_id."""
    specs = requests_spec or DEFAULT_WORKLOAD_REQUESTS
    owns_client = client is None
    http = client or httpx.Client(timeout=timeout_s)
    responses: list[WorkloadResponse] = []
    trace_ids: list[str] = []

    try:
        base = demo_url.rstrip("/")
        for spec in specs:
            method = str(spec.get("method", "POST")).upper()
            path = str(spec.get("path", "/api/flights/search"))
            url = f"{base}/{path.lstrip('/')}"
            headers = {
                "x-softprobe-session-id": session_id,
                "baggage": f"sp.session.id={session_id}",
                "origin": base,
                "referer": f"{base}/index.html",
                "content-type": "application/json",
                **dict(spec.get("headers") or {}),
            }
            if "traceparent" not in {k.lower() for k in headers}:
                trace_hex = uuid.uuid4().hex
                span_hex = uuid.uuid4().hex[:16]
                headers["traceparent"] = f"00-{trace_hex}-{span_hex}-01"

            res = http.request(
                method,
                url,
                headers=headers,
                json=spec.get("json"),
            )
            trace_id = (
                extract_trace_id_from_traceparent(res.headers.get("traceparent"))
                or extract_trace_id_from_traceparent(headers.get("traceparent"))
            )
            if trace_id and trace_id not in trace_ids:
                trace_ids.append(trace_id)

            try:
                body: Any = res.json()
            except Exception:
                body = res.text

            responses.append(
                WorkloadResponse(
                    url=url,
                    status_code=res.status_code,
                    trace_id=trace_id,
                    body=body,
                )
            )
    finally:
        if owns_client:
            http.close()

    return WorkloadResult(
        session_id=session_id,
        trace_ids=tuple(trace_ids),
        responses=tuple(responses),
    )


def _default_time_window() -> tuple[str, str]:
    now = datetime.now(timezone.utc)
    start = (now - timedelta(hours=1)).isoformat()
    end = (now + timedelta(hours=1)).isoformat()
    return start, end


class TheLakeClient:
    """HTTP client for querying and polling spans and traces from TheLake."""

    def __init__(
        self,
        base_url: str,
        access_token: str,
        *,
        client: httpx.Client | None = None,
        timeout_s: float = 20.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.access_token = access_token
        self._owns_client = client is None
        self._client = client or httpx.Client(timeout=timeout_s)

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def _headers(self) -> dict[str, str]:
        headers = {
            "content-type": "application/json",
            "accept": "application/json",
        }
        if self.access_token:
            headers["authorization"] = f"Bearer {self.access_token}"
        return headers

    def search_session_spans(
        self,
        session_id: str,
        *,
        from_iso: str | None = None,
        to_iso: str | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        """Query TheLake /v1/spans/search for spans matching session_id."""
        default_from, default_to = _default_time_window()
        payload = {
            "session_id": session_id,
            "from": from_iso or default_from,
            "to": to_iso or default_to,
            "limit": limit,
        }
        res = self._client.post(
            f"{self.base_url}/v1/spans/search",
            headers=self._headers(),
            json=payload,
        )
        if res.status_code in _RETRYABLE_STATUSES:
            return []
        res.raise_for_status()
        return extract_spans_payload(res.json())

    def poll_session_spans(
        self,
        session_id: str,
        *,
        predicate: Callable[[list[dict[str, Any]]], bool] | None = None,
        timeout_s: float = 90.0,
        poll_interval_s: float = 0.75,
        from_iso: str | None = None,
        to_iso: str | None = None,
    ) -> list[dict[str, Any]]:
        """Poll TheLake until predicate(spans) is satisfied or timeout_s expires."""
        check = predicate or (lambda spans: len(spans) > 0)
        deadline = time.monotonic() + timeout_s
        last_spans: list[dict[str, Any]] = []

        while True:
            last_spans = self.search_session_spans(
                session_id,
                from_iso=from_iso,
                to_iso=to_iso,
            )
            if check(last_spans):
                return last_spans
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                summary = ", ".join(
                    f"{s.get('name', '<unnamed>')}:{s.get('trace_id', '<no-trace>')}"
                    for s in last_spans[:10]
                )
                raise TimeoutError(
                    f"Timed out after {timeout_s:.1f}s waiting for spans of session "
                    f"{session_id!r}; observed {len(last_spans)} span(s)"
                    + (f" ({summary})" if summary else "")
                )
            time.sleep(min(poll_interval_s, remaining))

    def get_session_traces(self, session_id: str) -> list[str]:
        """Return unique trace IDs associated with session_id in TheLake."""
        res = self._client.get(
            f"{self.base_url}/v1/sessions/{session_id}",
            headers=self._headers(),
        )
        res.raise_for_status()
        detail = res.json()
        seen: list[str] = []
        for span in detail.get("spans") or []:
            tid = span.get("trace_id")
            if tid and tid not in seen:
                seen.append(tid)
        return seen

    def get_trace_details(
        self,
        trace_id: str,
        *,
        from_iso: str | None = None,
        to_iso: str | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Fetch full trace detail from TheLake /v1/traces/{trace_id}."""
        default_from, default_to = _default_time_window()
        res = self._client.get(
            f"{self.base_url}/v1/traces/{trace_id}",
            headers=self._headers(),
            params={
                "from": from_iso or default_from,
                "to": to_iso or default_to,
                "limit": str(limit),
            },
        )
        res.raise_for_status()
        return res.json()


    def get_session_recording(
        self,
        session_id: str,
        *,
        from_iso: str | None = None,
        to_iso: str | None = None,
    ) -> dict[str, Any]:
        """Fetch session rrweb recording from TheLake /v1/sessions/{session_id}/recording."""
        default_from, default_to = _default_time_window()
        res = self._client.get(
            f"{self.base_url}/v1/sessions/{session_id}/recording",
            headers=self._headers(),
            params={
                "from": from_iso or default_from,
                "to": to_iso or default_to,
            },
        )
        res.raise_for_status()
        return res.json()


def _parse_mcp_response(res: httpx.Response) -> dict[str, Any]:
    content_type = res.headers.get("content-type", "").lower()
    if "text/event-stream" in content_type:
        for line in res.text.splitlines():
            if line.startswith("data:"):
                raw = line[len("data:") :].strip()
                if raw:
                    return json.loads(raw)
        raise ValueError("MCP SSE response contained no JSON-RPC data event")
    return res.json()


class McpClient:
    """JSON-RPC 2.0 HTTP client for the Blackbox Explorer MCP server."""

    def __init__(
        self,
        mcp_url: str,
        bearer_token: str,
        *,
        client: httpx.Client | None = None,
        timeout_s: float = 20.0,
    ) -> None:
        self.mcp_url = mcp_url.rstrip("/")
        self.bearer_token = bearer_token
        self._owns_client = client is None
        self._client = client or httpx.Client(timeout=timeout_s)

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def _rpc(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        request_id: str | None = None,
    ) -> Any:
        headers = {
            "accept": "application/json, text/event-stream",
            "content-type": "application/json",
        }
        if self.bearer_token:
            headers["authorization"] = f"Bearer {self.bearer_token}"
        res = self._client.post(
            self.mcp_url,
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": request_id or str(uuid.uuid4()),
                "method": method,
                "params": dict(params or {}),
            },
        )
        res.raise_for_status()
        envelope = _parse_mcp_response(res)
        if "error" in envelope and envelope["error"] is not None:
            raise RuntimeError(f"MCP {method} failed: {envelope['error']}")
        return envelope.get("result")

    def list_tools(self) -> list[dict[str, Any]]:
        """Return available MCP tool definitions via tools/list."""
        result = self._rpc("tools/list", {})
        tools = (result or {}).get("tools") or []
        return list(tools)

    def call_tool(
        self,
        name: str,
        arguments: Mapping[str, Any] | None = None,
        *,
        request_id: str | None = None,
    ) -> Any:
        """Invoke an MCP tool via tools/call and decode its text JSON payload."""
        result = self._rpc(
            "tools/call",
            {"name": name, "arguments": dict(arguments or {})},
            request_id=request_id,
        )
        content = (result or {}).get("content") or []
        text = next(
            (item.get("text", "") for item in content if item.get("type") == "text"),
            "",
        )
        if (result or {}).get("isError") is True:
            raise RuntimeError(f"MCP tool {name} error: {text[:300]}")
        if not text:
            return {}
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text

    def whoami(self) -> dict[str, Any]:
        return self.call_tool("whoami")

    def list_agents(self) -> Any:
        return self.call_tool("list_agents")

    def search_sessions(self, **kwargs: Any) -> Any:
        return self.call_tool("search_sessions", kwargs)

    def get_session(self, session_id: str) -> Any:
        return self.call_tool("get_session", {"session_id": session_id})

    def get_session_spans(self, session_id: str) -> list[dict[str, Any]]:
        payload = self.call_tool("get_session_spans", {"session_id": session_id})
        return extract_spans_payload(payload)

    def get_trace(self, trace_id: str, **kwargs: Any) -> Any:
        return self.call_tool("get_trace", {"trace_id": trace_id, **kwargs})

    def get_span(self, span_id: str, **kwargs: Any) -> Any:
        return self.call_tool("get_span", {"span_id": span_id, **kwargs})
