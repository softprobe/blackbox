"""Local MCP adapter for host-scoped execution memory."""

import argparse
import os
from contextlib import closing

from mcp.server.fastmcp import FastMCP

from .storage import Store
from .storage.learning import LearningTools


def create_server(tools: LearningTools, writable=False):
    server = FastMCP("Blackbox execution memory")
    methods = [tools.recall, tools.get, tools.explore, tools.validate]
    if writable:
        methods.extend([tools.remember, tools.revise])
    for method in methods:
        server.add_tool(method, name="blackbox_" + method.__name__)
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("workspace", "user-id", "workflow", "version"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--task-id", default="")
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    with closing(
        Store(os.environ["BLACKBOX_MEMORY_DATABASE"], args.workspace)
    ) as store:
        tools = LearningTools(
            store, args.user_id, args.workflow, args.version, args.task_id
        )
        create_server(tools, args.write).run()


if __name__ == "__main__":
    main()
