"""E2E suite for Explorer Trajectory, Trace, and E2E Graph UI assertions."""

from __future__ import annotations

import time
from contextlib import closing

import pytest
from playwright.sync_api import sync_playwright

from clients import TheLakeClient
from conftest import BlackboxEnv
from invariants import assert_graph_edge_geometry
from runtime import BrowserSetup, browser_launch_options

pytestmark = pytest.mark.e2e


def _wait_for_explorer_session(
    explorer_url: str, session_id: str, trace_ids: tuple[str, ...],
) -> None:
    # The session detail read uses the reduced summary window, which can lag committed spans.
    expected = set(trace_ids)
    deadline = time.monotonic() + 30.0
    with closing(TheLakeClient(explorer_url, "")) as explorer:
        while True:
            missing = expected.difference(explorer.get_session_traces(session_id))
            if not missing:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"Explorer session {session_id} is missing traces {sorted(missing)}")
            time.sleep(min(0.25, remaining))


def _open_session_in_explorer(
    blackbox_env: BlackboxEnv,
    session_id: str,
    trace_ids: tuple[str, ...],
) -> None:
    """Drive Explorer UI with Playwright to verify Trajectory, Trace, and E2E Graph."""
    page_errors: list[str] = []
    server_errors: list[str] = []

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**browser_launch_options())
        context = browser.new_context(viewport={"width": 1920, "height": 1080})
        page = context.new_page()
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "response",
            lambda res: (
                server_errors.append(f"{res.status} {res.url}")
                if res.url.startswith(blackbox_env.explorer_url) and res.status >= 500
                else None
            ),
        )
        try:
            page.goto(blackbox_env.explorer_url, wait_until="domcontentloaded")
            sessions_nav = page.get_by_label("Sessions", exact=True)
            exit_setup = page.get_by_role("button", name="Exit setup")
            sessions_nav.or_(exit_setup).first.wait_for(state="visible", timeout=60_000)
            if exit_setup.is_visible():
                exit_setup.click()
            sessions_nav.click()

            session_link = page.get_by_role("link", name=f"Open Session {session_id}")
            refresh_btn = page.get_by_role("button", name="Refresh", exact=True)
            deadline = time.monotonic() + 90.0
            while time.monotonic() < deadline:
                if session_link.is_visible():
                    break
                if refresh_btn.is_visible():
                    refresh_btn.click()
                time.sleep(3.0)
            session_link.wait_for(state="visible", timeout=15_000)

            filter_trigger = page.locator("button.session-filter-trigger")
            filter_trigger.wait_for(state="visible", timeout=15_000)
            filter_trigger.click()
            agent_select = page.get_by_label("Filter Sessions by Agent", exact=True)
            agent_select.wait_for(state="visible", timeout=10_000)
            option_labels = agent_select.locator("option").all_inner_texts()
            assert any("All Agents" in label for label in option_labels), (
                f"Expected 'All Agents' option in Sessions agent filter, got {option_labels!r}"
            )
            filter_trigger.click()

            _wait_for_explorer_session(blackbox_env.explorer_url, session_id, trace_ids)
            session_link.click()

            trajectory_tab = page.get_by_role("tab", name="Trajectory")
            trajectory_tab.wait_for(state="visible", timeout=30_000)
            trajectory_tab.click()
            pane_count = page.locator(".pane-count").first
            pane_count.wait_for(state="visible", timeout=15_000)

            replay_tab = page.get_by_role("tab", name="Replay")
            replay_tab.click()
            page.locator(".rr-player iframe").first.wait_for(state="visible", timeout=30_000)

            graph_tab = page.get_by_role("tab", name="Graph")
            graph_tab.wait_for(state="visible", timeout=30_000)
            graph_tab.click()

            graph_root = page.locator(".e2e-graph")
            graph_root.wait_for(state="visible", timeout=30_000)
            graph_root.get_by_role("button", name="Open graph in full screen").click()
            graph_root = page.locator(".inspector--e2e-fullscreen .e2e-graph")

            expand_all = graph_root.get_by_role("button", name="Expand all")
            if expand_all.is_visible():
                expand_all.click()

            page.locator(".react-flow__edge-path").first.wait_for(
                state="attached", timeout=30_000
            )
            page.wait_for_function(
                "() => document.querySelectorAll('.react-flow__edge-path').length >= 2",
                timeout=30_000,
            )
            for trace_id in trace_ids:
                graph_root.locator(
                    f'[data-node-kind="span"][data-trace-id="{trace_id}"]'
                ).first.wait_for(state="visible", timeout=20_000)
            graph_root.locator(".react-flow__controls-fitview").click()
            assert_graph_edge_geometry(graph_root, min_edges=2)
            graph_root.locator(
                f'[data-node-kind="span"][data-trace-id="{trace_ids[0]}"]'
            ).first.click()
            evidence = page.locator(".step-evidence")
            evidence.wait_for(state="visible", timeout=15_000)
            page.locator(".code-card").first.wait_for(state="visible", timeout=15_000)
            drawer_text = evidence.inner_text()
            assert "LHR" in drawer_text or "CDG" in drawer_text or "flights" in drawer_text, (
                "Expected captured search HTTP payload in Span Detail drawer"
            )

            assert page_errors == [], f"Uncaught Explorer page errors: {page_errors}"
            assert server_errors == [], f"Explorer 5xx responses: {server_errors}"
        finally:
            context.close()
            browser.close()


@pytest.mark.parametrize("browser_setup", ("module", "html"))
def test_explorer_session_graph_geometry(
    blackbox_env: BlackboxEnv,
    capture_classic_journey,
    thelake_client: TheLakeClient,
    browser_setup: BrowserSetup,
) -> None:
    """Verify each browser setup renders replay, Trajectory, and Graph in Explorer."""

    captured_session = capture_classic_journey(browser_setup)
    sid = captured_session.session_id
    trace_ids = tuple(step.trace_id for step in captured_session.steps)
    expected_traces = set(trace_ids)
    spans = thelake_client.poll_session_spans(
        sid,
        predicate=lambda items: (
            expected_traces.issubset(span.get("trace_id") for span in items)
            and any("/api/flights/search" in str(s.get("name") or "") for s in items)
            and any("airshopping" in str(s.get("name") or "").lower() for s in items)
        ),
    )
    assert spans, f"Expected ingested spans for session {sid}"

    _open_session_in_explorer(blackbox_env, sid, trace_ids)
