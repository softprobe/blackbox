"""Verify the stored-session command queries traces and replay separately."""

import json

import httpx
import pytest

import verify_session
from clients import TheLakeClient

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("expect_reasoning_span", [False, True])
def test_verifier_reads_recordings_from_replay_instead_of_trace_detail(monkeypatch, capsys, expect_reasoning_span):
    calls = []
    business_span = {"trace_id": "business", "span_id": "api", "name": "POST /api/flights/book"}
    replay_span = {"trace_id": "replay-only", "span_id": "recording", "name": "softprobe.web.recording"}

    def handle(request):
        calls.append(request.url.path)
        if request.url.path == "/v1/spans/search":
            return httpx.Response(200, json={"items": [business_span, replay_span]})
        if request.url.path == "/v1/traces/business":
            return httpx.Response(200, json={"spans": [business_span]})
        if request.url.path == "/v1/sessions/session-1/recording":
            return httpx.Response(200, json={"events": [{"type": 2}]})
        return httpx.Response(404)

    def verify(spans, traces, **kwargs):
        assert [span["trace_id"] for span in spans] == ["business", "replay-only"]
        assert list(traces) == ["business"]
        assert kwargs["expect_reasoning_span"] is expect_reasoning_span
        return []

    monkeypatch.setattr(verify_session, "verify_agent_session", verify)
    monkeypatch.setattr("sys.argv", [
        "verify_session.py", "--url", "http://blackbox.test", "--flavor", "vercel-ai",
        "--session-id", "session-1", "--from", "2026-12-12T04:00:00Z",
        "--to", "2026-12-12T05:00:00Z", "--booking-id", "booking-1", "--confirmation", "ABC",
        "--from-airport", "LHR", "--to-airport", "CDG",
        *(["--expect-reasoning-span"] if expect_reasoning_span else []),
    ])
    with httpx.Client(transport=httpx.MockTransport(handle)) as transport:
        monkeypatch.setattr(verify_session, "TheLakeClient", lambda url, key: TheLakeClient(url, key, client=transport))
        assert verify_session.main() == 0
    assert calls == ["/v1/spans/search", "/v1/traces/business", "/v1/sessions/session-1/recording"]
    assert json.loads(capsys.readouterr().out)["trace_ids"] == ["business"]


def test_committed_session_waits_for_trace_and_replay(monkeypatch):
    expected = {"trace_id": "search", "span_id": "rest", "name": "POST /api/flights/search", "attributes": {}}
    traces_read = 0
    recordings_read = 0

    def handle(request):
        nonlocal traces_read, recordings_read
        if request.url.path == "/v1/spans/search":
            return httpx.Response(200, json={"items": [expected]})
        if request.url.path == "/v1/traces/search":
            traces_read += 1
            if traces_read == 1:
                return httpx.Response(404)
            return httpx.Response(200, json={"spans": [expected]})
        assert request.url.path == "/v1/sessions/session-1/recording"
        recordings_read += 1
        if recordings_read == 1:
            return httpx.Response(404)
        return httpx.Response(200, json={"events": [{"type": 2}]})

    def verify(spans, traces):
        assert spans == [expected]
        return [] if traces.get("search") == [expected] else ["Missing persisted REST span"]

    monkeypatch.setattr(verify_session.time, "sleep", lambda _: None)
    with httpx.Client(transport=httpx.MockTransport(handle)) as transport:
        client = TheLakeClient("http://blackbox.test", "", client=transport)
        checked = verify_session.check_committed_session(
            client, "session-1", "2026-12-12T04:00:00Z", "2026-12-12T05:00:00Z", verify,
        )
    assert checked.errors == []
    assert checked.traces == {"search": [expected]}
    assert traces_read == 3 and recordings_read == 2
