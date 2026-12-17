"""Drive a hosted-auth invitation through Blackbox and its persisted trace."""

from __future__ import annotations

import base64
import hmac
import json
import re
import time
from contextlib import closing
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from clients import TheLakeClient
from local_stack import E2E_DIR, _docker, start_local_blackbox_stack
from playwright.sync_api import expect, sync_playwright
from runtime import browser_launch_options, find_free_port, prepare_web_record_bundle

pytestmark = pytest.mark.e2e

OWNER = "owner@example.test"
INVITEE = "invitee@example.test"
PASSWORD = "local-fixture-password"
JWT_SECRET = "blackbox-e2e-supabase-jwt-secret"
SERVICE_KEY = "local-supabase-service-key"
RELAY_KEY = "local-emailengine-key"
RELAY_PATH = "/v1/account/invite/submit"
SUPABASE_ADMIN_PATH = "/auth/v1/admin/users/"


def _token(user: dict) -> str:
    def encode(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).decode().rstrip("=")

    claims = {
        "sub": user["id"],
        "aud": "authenticated",
        "email": user["email"],
        "exp": int(time.time()) + 3600,
    }
    header = b'{"alg":"HS256","typ":"JWT"}'
    body = f"{encode(header)}.{encode(json.dumps(claims).encode())}"
    signature = encode(hmac.digest(JWT_SECRET.encode(), body.encode(), "sha256"))
    return f"{body}.{signature}"


class InvitationProvider(BaseHTTPRequestHandler):
    def __init__(self, *args, users, tokens, inbox, browser_origin, **kwargs):
        self.users = users
        self.tokens = tokens
        self.inbox = inbox
        self.browser_origin = browser_origin
        super().__init__(*args, **kwargs)

    def log_message(self, *_args):
        return

    def respond(self, status, data=None):
        payload = json.dumps(data).encode() if data is not None else b""
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Access-Control-Allow-Origin", self.browser_origin)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            self.headers.get("Access-Control-Request-Headers", ""),
        )
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self):
        self.respond(204)

    def do_GET(self):
        path = urlsplit(self.path).path
        token = self.headers.get("Authorization", "").removeprefix("Bearer ")
        if path.endswith("/.well-known/jwks.json"):
            self.respond(200, {"keys": []})
            return
        if path == "/auth/v1/user":
            user = next(
                (
                    self.users[email]
                    for email, jwt in self.tokens.items()
                    if jwt == token
                ),
                None,
            )
        elif path.startswith("/auth/v1/admin/users/") and token == SERVICE_KEY:
            user_id = path.rsplit("/", 1)[-1]
            user = next(
                (user for user in self.users.values() if user["id"] == user_id), None
            )
        else:
            user = None
        if user:
            self.respond(200, user)
        else:
            self.respond(404, {"message": "Unknown fixture user"})

    def do_POST(self):
        path = urlsplit(self.path).path
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if path == "/auth/v1/signup" and payload.get("email") in self.users:
            self.respond(
                422, {"code": "user_already_exists", "msg": "User already registered"}
            )
            return
        if path == "/auth/v1/token":
            email = payload.get("email")
            if email in self.users and payload.get("password") == PASSWORD:
                self.respond(
                    200,
                    {
                        "access_token": self.tokens[email],
                        "refresh_token": "unused-test-refresh-token",
                        "expires_in": 3600,
                        "token_type": "bearer",
                        "user": self.users[email],
                    },
                )
                return
        elif (
            path == RELAY_PATH
            and self.headers.get("Authorization") == f"Bearer {RELAY_KEY}"
        ):
            self.inbox.append(payload)
            self.respond(200, {"messageId": "test-invite"})
            return
        self.respond(401, {"message": "Invalid fixture credentials"})


@pytest.fixture
def invite_stack(blackbox_image):
    users = {
        email: {
            "id": str(uuid4()),
            "email": email,
            "aud": "authenticated",
            "role": "authenticated",
            "email_confirmed_at": "2025-01-01T00:00:00Z",
            "created_at": "2025-01-01T00:00:00Z",
            "app_metadata": {"provider": "email", "providers": ["email"]},
            "user_metadata": {},
        }
        for email in (OWNER, INVITEE)
    }
    tokens = {email: _token(user) for email, user in users.items()}
    inbox = []
    port = find_free_port()
    browser_origin = f"http://127.0.0.1:{port}"
    gateway = _docker(
        "network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"
    ).stdout.strip()
    handler = partial(
        InvitationProvider,
        users=users,
        tokens=tokens,
        inbox=inbox,
        browser_origin=browser_origin,
    )
    with ThreadingHTTPServer((gateway, 0), handler) as provider:
        thread = Thread(target=provider.serve_forever, daemon=True)
        thread.start()
        provider_url = f"http://{gateway}:{provider.server_port}"
        try:
            stack = start_local_blackbox_stack(
                storage_mode="postgres-isolated",
                image=blackbox_image,
                explorer_port=port,
                extra_environment={
                    "AUTH_MODE": "supabase",
                    "SUPABASE_URL": provider_url,
                    "SUPABASE_ANON_KEY": "local-supabase-anon-key",
                    "SUPABASE_JWT_SECRET": JWT_SECRET,
                    "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY,
                    "INVITE_EMAIL_PROVIDER": "emailengine",
                    "EMAILENGINE_API_URL": provider_url,
                    "EMAILENGINE_API_TOKEN": RELAY_KEY,
                    "EMAILENGINE_ACCOUNT_ID": "invite",
                    "EMAILENGINE_FROM_EMAIL": "Blackbox <invite@example.test>",
                    "EXPLORER_PUBLIC_URL": browser_origin,
                },
            )
            try:
                yield stack, tokens, inbox
            finally:
                stack.stop()
        finally:
            provider.shutdown()
            thread.join()


def _sign_in(page, email):
    page.get_by_label("Work email").fill(email)
    page.get_by_label("Password").fill(PASSWORD)
    page.get_by_role("button", name="Continue", exact=True).click()


def test_browser_accepts_invitation_and_reads_redacted_email_trace(invite_stack):
    stack, tokens, inbox = invite_stack
    base = stack.explorer_url
    with httpx.Client(
        base_url=base, headers={"Authorization": f"Bearer {tokens[OWNER]}"}
    ) as owner:
        workspace = (
            owner.post("/api/workspaces", json={"name": "Invitation test"})
            .raise_for_status()
            .json()["workspace"]
        )
        workspace_id = workspace["id"]
        workspace_path = f"/api/workspaces/{workspace_id}"
        keys = owner.get(f"{workspace_path}/ingestion-keys").raise_for_status().json()
        key = (
            owner.post(
                f"{workspace_path}/ingestion-keys/{keys['defaultKeyId']}/reveal",
                json={},
            )
            .raise_for_status()
            .json()["ingestionKey"]
        )

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**browser_launch_options())
        owner_context = browser.new_context(permissions=["local-network-access"])
        owner_page = owner_context.new_page()
        owner_page.goto(base)
        _sign_in(owner_page, OWNER)
        expect(
            owner_page.get_by_role("button", name="Members", exact=True)
        ).to_be_visible(timeout=30_000)

        bundle = prepare_web_record_bundle(E2E_DIR / ".cache" / "web-record")
        options = {
            "ingestionKey": key,
            "otlp": {
                "tracesEndpoint": f"{stack.direct_thelake_url}/v1/traces",
                "protocol": "http/protobuf",
            },
            "serviceName": "explorer-invite-browser",
            "maskAllInputs": True,
        }
        owner_page.evaluate(
            f"() => {{ const softprobeOptions = {json.dumps(options)}; {bundle.read_text()} }}"
        )
        owner_page.wait_for_function("window.__softprobeSession?.sessionId")
        session_id = owner_page.evaluate("window.__softprobeSession.sessionId")

        owner_page.get_by_role("button", name="Members", exact=True).click()
        owner_page.get_by_label("Email address").fill(INVITEE)
        invite_api = f"{base}{workspace_path}/invites"
        with owner_page.expect_response(
            lambda res: res.url == invite_api and res.request.method == "POST"
        ) as sent:
            owner_page.get_by_role("button", name="Send invitation").click()
        assert sent.value.status == 201
        expect(owner_page.get_by_role("status")).to_contain_text(
            f"Invitation email sent to {INVITEE}."
        )
        expect(owner_page.get_by_role("button", name="Revoke")).to_be_visible()
        _, trace_id, parent_id, _ = sent.value.request.all_headers()[
            "traceparent"
        ].split("-")
        assert len(inbox) == 1
        delivered = inbox[0]
        assert delivered["to"] == [{"address": INVITEE}]
        match = re.search(r'href="([^"]+/invite/[A-Za-z0-9_-]+)"', delivered["html"])
        assert match
        link = match[1]
        token = urlsplit(link).path.rsplit("/", 1)[-1]
        assert link.startswith(f"{base}/invite/") and link in delivered["text"]

        invitee_context = browser.new_context(permissions=["local-network-access"])
        invitee_page = invitee_context.new_page()
        invitee_page.goto(link)
        _sign_in(invitee_page, INVITEE)
        invitee_page.wait_for_url(f"{base}/", timeout=30_000)
        expect(
            invitee_page.get_by_role("button", name="Members", exact=True)
        ).to_have_count(0)
        with httpx.Client(
            base_url=base, headers={"Authorization": f"Bearer {tokens[INVITEE]}"}
        ) as invitee:
            membership = invitee.get("/api/workspaces").raise_for_status().json()
        assert membership["selected_workspace_id"] == workspace_id
        assert [(ws["id"], ws["role"]) for ws in membership["workspaces"]] == [
            (workspace_id, "member")
        ]

        owner_page.get_by_label("Email address").fill(OWNER)
        with owner_page.expect_response(
            lambda res: res.url == invite_api and res.request.method == "POST"
        ) as rejected:
            owner_page.get_by_role("button", name="Send invitation").click()
        assert rejected.value.status == 409
        expect(owner_page.get_by_role("alert")).to_contain_text(
            "already an active workspace member"
        )
        assert len(inbox) == 1
        _, rejected_trace_id, rejected_parent_id, _ = (
            rejected.value.request.all_headers()["traceparent"].split("-")
        )

        with closing(TheLakeClient(stack.direct_thelake_url, tokens[OWNER])) as lake:
            lake.poll_session_spans(
                session_id,
                predicate=lambda spans: (
                    {parent_id, rejected_parent_id}.issubset(
                        {span["span_id"] for span in spans}
                    )
                    and any(
                        span["trace_id"] == trace_id
                        and span["name"] == f"POST {RELAY_PATH}"
                        for span in spans
                    )
                    and any(
                        span["trace_id"] == trace_id
                        and span["name"].startswith(f"GET {SUPABASE_ADMIN_PATH}")
                        for span in spans
                    )
                ),
            )
            recorded = lake.get_trace_details(trace_id)["spans"]
            rejected_spans = lake.get_trace_details(rejected_trace_id)["spans"]
        assert not any(span["name"] == f"POST {RELAY_PATH}" for span in rejected_spans)
        assert any(
            span["span_id"] == parent_id
            and span["service_name"] == "explorer-invite-browser"
            for span in recorded
        )
        [relay] = [span for span in recorded if span["name"] == f"POST {RELAY_PATH}"]
        assert relay["parent_span_id"] == parent_id and relay["span_kind"] == "CLIENT"
        assert int(relay["attributes"]["http.response.status_code"]) == 200
        [lookup] = [
            span
            for span in recorded
            if span["name"].startswith(f"GET {SUPABASE_ADMIN_PATH}")
        ]
        assert lookup["parent_span_id"] == parent_id and lookup["span_kind"] == "CLIENT"
        assert int(lookup["attributes"]["http.response.status_code"]) == 200
        assert "http.request.body.content" not in lookup["attributes"]
        assert "http.response.body.content" not in lookup["attributes"]
        outbound = json.dumps([relay, lookup])
        assert all(secret not in outbound for secret in (token, RELAY_KEY, SERVICE_KEY))
        captured = json.loads(relay["attributes"]["http.request.body.content"])
        assert captured["to"] == delivered["to"]
        assert captured["subject"] == delivered["subject"]
        assert all(
            "/invite/[REDACTED]" in captured[field] for field in ("text", "html")
        )
        browser.close()
