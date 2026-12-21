from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from . import blackbox, graphiti, hindsight, mem0

SYSTEMS = ("events", "mem0", "graphiti", "hindsight")
FLASH_SYSTEMS = ("events", "hindsight")


@contextmanager
def engine(name, turns, suite, url, *, as_of=None):
    if name == "hindsight":
        with hindsight.open_store(turns, url) as recall:
            yield recall
        return

    with TemporaryDirectory() as directory:
        root = Path(directory)
        if name in (*blackbox.PROFILES, "ontology"):
            store = blackbox.open_store(turns, suite, root, arm=name, as_of=as_of)
        else:
            adapter = {"mem0": mem0, "graphiti": graphiti}[name]
            store = adapter.open_store(turns, root)
        with store as recall:
            yield recall
