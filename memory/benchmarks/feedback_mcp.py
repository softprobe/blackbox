"""Apply the reader's cumulative byte budget to actual learning tool responses."""

import sys
from contextlib import closing
from functools import wraps

from blackbox_memory.storage import Store
from blackbox_memory.storage.learning import LearningTools

from .learning import MEMORY_BYTES, pack


class Budget:
    def __init__(self):
        self.remaining = MEMORY_BYTES

    def encode(self, page):
        # Retain complete observations even when proposed lessons are verbose.
        while len(pack(page).encode()) > self.remaining:
            for key in ("lessons", "observations", "neighbors"):
                if page.get(key) and ("more" in page or key == "neighbors"):
                    page[key].pop()
                    page["more"] = True
                    break
            else:
                return "Evidence budget exhausted"
        text = pack(page)
        self.remaining -= len(text.encode())
        return text

    def wrap(self, method):
        @wraps(method)
        def read(**kwargs):
            return self.encode(method(**kwargs))

        return read


def serve(store, write):
    from mcp.server.fastmcp import FastMCP

    from blackbox_memory.learning_mcp import create_server

    tools = LearningTools(store, "agent", "listing", "1")
    if write:
        return create_server(tools, writable=True)
    budget = Budget()
    server = FastMCP("Blackbox execution memory")
    for method in (tools.recall, tools.get, tools.explore, tools.validate):
        server.add_tool(
            budget.wrap(method),
            name="blackbox_" + method.__name__,
            structured_output=False,
        )
    return server


if __name__ == "__main__":
    with closing(Store(sys.argv[1], "replay")) as store:
        serve(store, sys.argv[2] == "learn").run()
