"""Start the native archive with a fresh data directory and query its UI and MCP."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

archive = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory(prefix="blackbox-bundle-") as tmp:
    root = Path(tmp)
    subprocess.run(["tar", "-xzf", archive, "-C", root], check=True)
    with socket.socket() as socket_for_port:
        socket_for_port.bind(("127.0.0.1", 0))
        port = socket_for_port.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    data = root / "data"
    binary = root / "bin/blackbox"
    env = {"PATH": os.defpath, "HOME": tmp}
    args = [
        binary, "up", "--data-dir", data, "--port", str(port),
        "--otlp-http-port", "0", "--otlp-grpc-port", "0",
    ]
    with (root / "blackbox.log").open("w+") as log, subprocess.Popen(
        args, cwd=root, env=env, stdout=log, stderr=log
    ) as server:
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and server.poll() is None:
                try:
                    with urlopen(base + "/ready", timeout=1) as response:
                        if response.status == 200:
                            break
                except (URLError, TimeoutError):
                    time.sleep(0.2)
            else:
                raise RuntimeError("Blackbox archive did not become ready")

            assert (data / "catalog.sqlite").is_file()
            with urlopen(base + "/", timeout=3) as response:
                html = response.read().decode()
            asset = re.search(r'(/assets/[^"]+\.js)', html)
            assert asset is not None, "Explorer HTML did not include the JavaScript bundle"
            with urlopen(base + asset.group(1), timeout=3) as response:
                assert response.read(), "Explorer JavaScript bundle was empty"

            request = Request(
                base + "/mcp",
                data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode(),
                headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
            )
            with urlopen(request, timeout=3) as response:
                assert b"search_sessions" in response.read(), "Blackbox did not expose the session MCP tool"
        except Exception:
            log.seek(0)
            print(log.read(), file=sys.stderr)
            raise
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
