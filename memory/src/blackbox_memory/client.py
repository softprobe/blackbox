"""Synchronous read-only SDK and stdio MCP tools for Blackbox memory."""

import os
from typing import Any
from urllib.parse import quote

import httpx


def _segment(value: str) -> str:
    if not value.strip() or value in (".", ".."):
        raise ValueError("invalid resource ID")
    return quote(value, safe="")


class Client:
    """Use a workspace-bound read token. A non-success status raises HTTPStatusError."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 15.0,
        transport: httpx.BaseTransport | None = None,
    ):
        if not token.strip():
            raise ValueError("missing read token")
        self._http = httpx.Client(
            base_url=base_url,
            timeout=timeout,
            transport=transport,
            headers={"Authorization": f"Bearer {token}"},
        )

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self._http.close()

    def _read(self, method, path, user_id, **options):
        if not user_id.strip():
            raise ValueError("missing user_id")
        fields = {
            "user_id": user_id,
            **{k: v for k, v in options.items() if v is not None},
        }
        if method == "GET":
            response = self._http.get(path, params=fields)
        else:
            response = self._http.post(path, json=fields)
        data = response.raise_for_status().json()
        if type(data) is not dict:
            raise ValueError("expected a JSON object from Blackbox memory")
        return data

    def history(
        self,
        session_id: str,
        user_id: str,
        limit: int = 20,
        before: int | None = None,
        snapshot: int | None = None,
        min_commit: int | None = None,
    ) -> dict[str, Any]:
        """Read a user's session messages. Reuse the snapshot when paging backwards."""
        return self._read(
            "GET",
            f"/v1/sessions/{_segment(session_id)}/messages",
            user_id,
            limit=limit,
            before=before,
            snapshot=snapshot,
            min_commit=min_commit,
        )

    def recall(
        self,
        user_id: str,
        query: str = "",
        task_id: str = "",
        profile: str = "default",
        limit: int = 20,
        known_at: int | None = None,
        as_of: int | None = None,
        min_commit: int | None = None,
        max_tokens: int | None = None,
        types: list[str] | None = None,
        vector: list[float] | None = None,
        space: str | None = None,
        learning: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Search memory. For execution feedback pass learning with workflow, version,
        and inputs. Omit projection to retrieve learned conditions, or supply
        field-to-value/present comparisons for fixed grouping. Use graph=true for RDF.
        Read evidence IDs with blackbox_get. A hypothesis never authorizes an action."""
        return self._read(
            "POST",
            "/v1/memory/recall",
            user_id,
            query=query,
            task_id=task_id,
            profile=profile,
            limit=limit,
            known_at=known_at,
            as_of=as_of,
            min_commit=min_commit,
            max_tokens=max_tokens,
            types=types,
            vector=vector,
            space=space,
            learning=learning,
        )

    def get(
        self, record_id: str, user_id: str, include: list[str] | None = None
    ) -> dict[str, Any]:
        """Fetch a user's record by ID. Include evidence or derivation to inspect its sources."""
        return self._read(
            "GET", f"/v1/records/{_segment(record_id)}", user_id, include=include
        )


def create_mcp(client: Client):
    """Expose the same typed read operations as structured MCP tools."""
    from mcp.server.fastmcp import FastMCP

    server = FastMCP("Blackbox memory")
    for method in (client.history, client.recall, client.get):
        server.add_tool(
            method, name=f"blackbox_{method.__name__}", structured_output=True
        )
    return server


def main():
    with Client(
        os.environ["BLACKBOX_MEMORY_URL"], os.environ["BLACKBOX_MEMORY_READ_TOKEN"]
    ) as client:
        create_mcp(client).run(transport="stdio")


if __name__ == "__main__":
    main()
