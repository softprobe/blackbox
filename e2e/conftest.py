"""Pytest options and fixtures for Blackbox's public capture matrix."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterator

import pytest

from clients import AuthSession, McpClient, TheLakeClient
from local_stack import (
    STORAGE_MODES,
    LocalBlackboxStack,
    ensure_blackbox_image,
    start_local_blackbox_stack,
)
from runtime import LiveCaptureHandle, run_browser_journey, start_live_capture_runtime


@dataclass(frozen=True)
class BlackboxEnv:
    explorer_url: str
    thelake_url: str

    @property
    def traces_endpoint(self) -> str:
        return f"{self.thelake_url}/v1/traces"


def resolve_storage_modes(storage_mode: str) -> tuple[str, ...]:
    if storage_mode == "all":
        return STORAGE_MODES
    if storage_mode not in STORAGE_MODES:
        raise ValueError(f"Unsupported storage mode {storage_mode!r}; expected one of {STORAGE_MODES}")
    return (storage_mode,)


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--storage-mode",
        default="all",
        choices=("all", *STORAGE_MODES),
        help="Run all three storage modes or select one (default: all)",
    )


def pytest_generate_tests(metafunc: pytest.Metafunc) -> None:
    if "local_stack" in metafunc.fixturenames:
        modes = resolve_storage_modes(metafunc.config.getoption("--storage-mode"))
        metafunc.parametrize("local_stack", modes, indirect=True, scope="session")


@pytest.fixture(scope="session")
def blackbox_image() -> str:
    return ensure_blackbox_image()


@pytest.fixture(scope="session")
def local_stack(request: pytest.FixtureRequest, blackbox_image: str) -> Iterator[LocalBlackboxStack]:
    stack = start_local_blackbox_stack(storage_mode=request.param, image=blackbox_image)
    try:
        yield stack
    finally:
        stack.stop()


@pytest.fixture(scope="session")
def blackbox_env(local_stack: LocalBlackboxStack) -> BlackboxEnv:
    return BlackboxEnv(local_stack.explorer_url, local_stack.direct_thelake_url)


@pytest.fixture(scope="session")
def auth_session(local_stack: LocalBlackboxStack) -> AuthSession:
    return AuthSession(local_stack.workspace_id, local_stack.agent_api_key)


@pytest.fixture(scope="session")
def live_capture_runtime(local_stack: LocalBlackboxStack) -> Iterator[LiveCaptureHandle]:
    handle = start_live_capture_runtime(
        network=local_stack.network,
        traces_endpoint=local_stack.obi_traces_endpoint,
        agent_api_key=local_stack.agent_api_key,
    )
    try:
        yield handle
    finally:
        handle.stop()


@pytest.fixture(scope="session")
def captured_session(live_capture_runtime: LiveCaptureHandle, blackbox_env: BlackboxEnv):
    return run_browser_journey(
        live_capture_runtime.demo_url,
        traces_endpoint=blackbox_env.traces_endpoint,
        agent_api_key=live_capture_runtime.agent_api_key,
        web_record_bundle=live_capture_runtime.web_record_bundle,
    )


@pytest.fixture(scope="session")
def thelake_client(blackbox_env: BlackboxEnv) -> Iterator[TheLakeClient]:
    client = TheLakeClient(blackbox_env.thelake_url, "")
    try:
        yield client
    finally:
        client.close()


@pytest.fixture(scope="session")
def mcp_client(blackbox_env: BlackboxEnv) -> Iterator[McpClient]:
    client = McpClient(f"{blackbox_env.explorer_url}/mcp", "")
    try:
        yield client
    finally:
        client.close()
