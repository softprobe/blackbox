"""Exercise the HTTP client and MCP wire contract with the same synthetic responses."""

import json
import unittest
from importlib.util import find_spec

import httpx

from blackbox_memory.client import Client, create_mcp


class ReadClient(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def transport(request):
            self.calls.append(request)
            return httpx.Response(200, json={"items": [{"id": "source"}], "commit": 7})

        self.client = self.enterContext(
            Client(
                "http://test.local/root",
                "read-secret",
                timeout=5,
                transport=httpx.MockTransport(transport),
            )
        )

    def test_history_and_get(self):
        page = self.client.history(
            "s?#1", "p", limit=5, before=42, snapshot=43, min_commit=0
        )
        self.assertEqual(page["commit"], 7)
        self.client.get("e 1", "p", include=["evidence", "derivation"])
        history, get = self.calls
        for request in self.calls:
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.headers["Authorization"], "Bearer read-secret")
            self.assertEqual(request.extensions["timeout"]["read"], 5)
            self.assertNotIn("secret", str(request.url))
        self.assertEqual(
            history.url.raw_path.split(b"?")[0], b"/root/v1/sessions/s%3F%231/messages"
        )
        self.assertEqual(
            dict(history.url.params),
            {
                "user_id": "p",
                "limit": "5",
                "before": "42",
                "snapshot": "43",
                "min_commit": "0",
            },
        )
        self.assertEqual(get.url.raw_path.split(b"?")[0], b"/root/v1/records/e%201")
        self.assertEqual(get.url.params.get_list("include"), ["evidence", "derivation"])
        self.assertEqual(get.url.params["user_id"], "p")

    def test_recall_preserves_explicit_options(self):
        args = {
            "user_id": "p",
            "task_id": "trip",
            "profile": "travel",
            "query": "airport",
            "limit": 5,
            "known_at": 10,
            "as_of": 9,
            "min_commit": 0,
            "max_tokens": 40,
            "types": ["departure"],
            "vector": [1.0, 0.5],
            "space": "example",
        }
        self.client.recall(**args)
        (request,) = self.calls
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.url.path, "/root/v1/memory/recall")
        self.assertEqual(json.loads(request.content), args)
        self.client.recall("p")
        self.assertEqual(
            json.loads(self.calls[-1].content),
            {
                "user_id": "p",
                "query": "",
                "task_id": "",
                "profile": "default",
                "limit": 20,
            },
        )

    def test_bad_scope_and_invalid_responses(self):
        with self.assertRaises(ValueError):
            self.client.recall(" ")
        with self.assertRaises(ValueError):
            self.client.get("..", "p")
        self.assertFalse(self.calls)
        for status, error in [(503, httpx.HTTPStatusError), (200, ValueError)]:
            transport = httpx.MockTransport(
                lambda _, code=status: httpx.Response(code, json=[])
            )
            with (
                Client("https://test.local", "key", transport=transport) as client,
                self.assertRaises(error),
            ):
                client.history("s", "p")
        with self.assertRaises(RuntimeError):
            client.get("e", "p")


@unittest.skipUnless(find_spec("mcp"), "requires the MCP extra")
class MemoryTools(unittest.IsolatedAsyncioTestCase):
    async def test_scoped_read_tools_match_http_results(self):
        from mcp.shared.memory import create_connected_server_and_client_session

        def transport(request):
            return httpx.Response(200, json={"path": request.url.path, "items": [1, 2]})

        with Client(
            "http://test.local", "read-token", transport=httpx.MockTransport(transport)
        ) as client:
            async with create_connected_server_and_client_session(
                create_mcp(client)
            ) as session:
                tools = (await session.list_tools()).tools
                self.assertEqual(
                    {tool.name for tool in tools},
                    {
                        "blackbox_get",
                        "blackbox_history",
                        "blackbox_recall",
                    },
                )
                for tool in tools:
                    self.assertIn("user_id", tool.inputSchema["required"])
                    self.assertNotIn("token", tool.inputSchema["properties"])
                for name, args in [
                    ("history", {"session_id": "s"}),
                    ("get", {"record_id": "e"}),
                    ("recall", {"query": "airport", "task_id": "trip"}),
                    (
                        "recall",
                        {
                            "learning": {
                                "workflow": "refund",
                                "version": "2",
                                "inputs": {"receipt": True},
                                "projection": {"receipt": "present"},
                            }
                        },
                    ),
                ]:
                    args["user_id"] = "p"
                    result = await session.call_tool(f"blackbox_{name}", args)
                    self.assertFalse(result.isError)
                    self.assertEqual(
                        result.structuredContent, getattr(client, name)(**args)
                    )
