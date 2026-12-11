"""E2E checks for the local Explorer and TheLake listeners."""

from __future__ import annotations

import httpx
import pytest

from clients import AuthSession, McpClient
from local_stack import LocalBlackboxStack

pytestmark = pytest.mark.e2e


def test_separated_listener_roles_and_auth_boundaries(
    local_stack: LocalBlackboxStack, auth_session: AuthSession,
) -> None:
    stack = local_stack
    with httpx.Client(timeout=15.0) as http:
        ui_html = http.get(stack.explorer_url)
        assert ui_html.status_code == 200
        assert '<div id="root"' in ui_html.text

        auth_cfg = http.get(f"{stack.explorer_url}/api/auth/config")
        assert auth_cfg.status_code == 200
        assert auth_cfg.json()["authMode"] == "local"
        assert auth_cfg.json()["localWorkspaceId"] == auth_session.workspace_id

        workspaces = http.get(f"{stack.explorer_url}/api/workspaces")
        assert workspaces.status_code == 200
        assert any(row["id"] == auth_session.workspace_id for row in workspaces.json()["workspaces"])
        assert http.post(f"{stack.explorer_url}/api/workspaces", json={"name": "Second workspace"}).status_code == 403
        assert http.get(f"{stack.direct_thelake_url}/api/workspaces").status_code == 404

        for origin in (stack.explorer_url, stack.direct_thelake_url):
            assert McpClient(f"{origin}/mcp", "", client=http).whoami().get("ok") is True
            metrics = http.post(f"{origin}/v1/metrics", json={"resourceMetrics": []})
            assert metrics.status_code == 200

        forbidden = http.post(
            f"{stack.explorer_url}/mcp",
            headers={"authorization": f"Bearer {auth_session.agent_api_key}"},
            json={"jsonrpc": "2.0", "id": "tools", "method": "tools/list"},
        )
        assert forbidden.status_code == 403
