"""Shared helpers for unified log pipeline compose e2e (feature 005).

Piggybacks on trace ids from existing demo-ota journey fixtures — no new
record/replay roundtrips. Replay/plan ids on JourneyCorrelationIds
are harness reference only, not log query keys.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode

import requests
from api_client import string_field
from fixture_helpers import ReplayFixture
from support import api_url

FIELD_TRACE_ID = "trace_id"
FIELD_REPLAY_ID = "replay_id"
FIELD_PLAN_ID = "plan_id"
FIELD_PLAN_ITEM_ID = "plan_item_id"
FIELD_SOURCE = "source"

V1_SOURCES = frozenset({"agent", "app", "backend"})

DEFAULT_LOOKUP_WINDOW_HOURS = int(os.environ.get("SP_E2E_LOG_LOOKUP_WINDOW_HOURS", "72"))
DEFAULT_LOG_QUERY_WAIT_SECONDS = int(os.environ.get("SP_E2E_LOG_QUERY_WAIT_SECONDS", "180"))
DEFAULT_LOG_QUERY_POLL_SECONDS = float(os.environ.get("SP_E2E_LOG_QUERY_POLL_SECONDS", "5"))


@dataclass(frozen=True)
class BoundedLookupWindow:
    since: str
    until: str

    @classmethod
    def around_now(cls, *, hours: int = DEFAULT_LOOKUP_WINDOW_HOURS) -> BoundedLookupWindow:
        now = datetime.now(timezone.utc)
        start = now - timedelta(hours=hours)
        return cls(
            since=_format_utc(start),
            until=_format_utc(now),
        )

    @classmethod
    def for_fixture(
        cls, fixture: ReplayFixture, *, hours: int = DEFAULT_LOOKUP_WINDOW_HOURS
    ) -> BoundedLookupWindow:
        return cls.around_now(hours=hours)


def _format_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class JourneyCorrelationIds:
    """Ids captured from existing journeys for e2e harness reference."""

    trace_id: str
    replay_id: str
    plan_id: str
    plan_item_id: str

    @classmethod
    def from_replay_fixture(cls, fixture: ReplayFixture) -> JourneyCorrelationIds:
        return cls(
            trace_id=fixture.trace_id,
            replay_id=fixture.replay_id,
            plan_id=fixture.plan_id,
            plan_item_id=fixture.plan_item_id,
        )


def recorder_logs_api_url(
    *,
    base: str | None = None,
    trace_id: str,
    since: str,
    until: str,
) -> str:
    """Canonical GET /api/recorder/logs URL with trace_id lookup only."""
    if not trace_id:
        raise ValueError("trace_id is required")
    params = {
        "trace_id": trace_id,
        "since": since,
        "until": until,
    }
    root = (base or api_url()).rstrip("/")
    return f"{root}/api/recorder/logs?{urlencode(params)}"


def fetch_recorder_logs(
    session: requests.Session | None = None,
    *,
    base: str | None = None,
    trace_id: str,
    since: str,
    until: str,
    timeout: float = 60,
) -> dict[str, Any]:
    """Invoke canonical recorder logs API and return parsed JSON body."""
    url = recorder_logs_api_url(
        base=base,
        trace_id=trace_id,
        since=since,
        until=until,
    )
    http = session or requests.Session()
    headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
    response = http.get(url, headers=headers, timeout=timeout)
    response.raise_for_status()
    doc = response.json()
    return doc if isinstance(doc, dict) else {}


def fetch_recorder_logs_until_sources(
    session: requests.Session,
    *,
    trace_id: str,
    since: str,
    until: str,
    required_sources: tuple[str, ...] = ("agent", "app", "backend"),
    timeout_sec: int = DEFAULT_LOG_QUERY_WAIT_SECONDS,
    poll_sec: float = DEFAULT_LOG_QUERY_POLL_SECONDS,
) -> list[dict[str, Any]]:
    """Poll trace-id log lookup until required source rows are query-visible."""
    deadline = time.time() + timeout_sec
    last_rows: list[dict[str, Any]] = []
    last_error: Exception | None = None
    while time.time() < deadline:
        try:
            doc = fetch_recorder_logs(
                session,
                trace_id=trace_id,
                since=since,
                until=until,
            )
            rows = doc["rows"]
            last_rows = rows
            present = {row_source(row) for row in rows if row_source(row)}
            if all(source in present for source in required_sources):
                return rows
        except Exception as exc:  # noqa: BLE001
            last_error = exc
        time.sleep(poll_sec)

    present = {row_source(row) for row in last_rows if row_source(row)}
    message = (
        f"timed out waiting for log rows with sources {list(required_sources)} "
        f"for trace_id={trace_id}; present={sorted(present)}; rows={len(last_rows)}"
    )
    if last_error:
        message += f"; last_error={last_error}"
    raise AssertionError(message)


def row_source(row: dict[str, Any]) -> str:
    return string_field(row, FIELD_SOURCE, "source", "sp_source")


def assert_rows_include_sources(rows: list[dict[str, Any]], *required_sources: str) -> None:
    """Assert at least one row exists for each required source value."""
    present = {row_source(row) for row in rows if row_source(row)}
    missing = [src for src in required_sources if src not in present]
    assert not missing, f"missing source rows: {missing}; present={sorted(present)}"


def assert_multi_component_sources(rows: list[dict[str, Any]]) -> None:
    """SC-018 smoke: agent, app, and backend rows when fixture includes all three."""
    assert_rows_include_sources(rows, "agent", "app", "backend")


def assert_row_correlation_fields(
    row: dict[str, Any],
    *,
    trace_id: str | None = None,
    replay_id: str | None = None,
    plan_id: str | None = None,
    plan_item_id: str | None = None,
) -> None:
    if trace_id:
        actual = string_field(row, FIELD_TRACE_ID, "traceId")
        assert actual == trace_id, f"trace_id mismatch: {actual!r} != {trace_id!r}"
    if replay_id:
        actual = string_field(row, FIELD_REPLAY_ID, "replayId", "replay_id", "sp_replay_id")
        assert actual == replay_id, f"replay_id mismatch: {actual!r} != {replay_id!r}"
    if plan_id:
        actual = string_field(row, FIELD_PLAN_ID, "planId", "plan_id", "sp_plan_id")
        assert actual == plan_id, f"plan_id mismatch: {actual!r} != {plan_id!r}"
    if plan_item_id:
        actual = string_field(
            row, FIELD_PLAN_ITEM_ID, "planItemId", "plan_item_id", "sp_plan_item_id"
        )
        assert actual == plan_item_id, f"plan_item_id mismatch: {actual!r} != {plan_item_id!r}"
