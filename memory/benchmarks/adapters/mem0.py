import os
from contextlib import contextmanager
from functools import cache
from itertools import groupby
from tempfile import TemporaryDirectory
from unittest.mock import patch

from ..datasets import content
from ..models import EMBED, MODEL, REGION


@cache
def migrations():
    """Mem0 captures its migration directory once at import in each worker."""
    return TemporaryDirectory()


@contextmanager
def open_store(turns, root):
    with patch.dict(
        os.environ,
        MEM0_DIR=migrations().name,
        MEM0_TELEMETRY="False",
        GOOGLE_GENAI_USE_VERTEXAI="true",
        GOOGLE_CLOUD_LOCATION=REGION,
    ):
        from mem0 import Memory

        store = Memory.from_config(
            {
                "llm": {
                    "provider": "gemini",
                    "config": {"model": MODEL, "temperature": 0},
                },
                "embedder": {
                    "provider": "gemini",
                    "config": {"model": EMBED, "embedding_dims": 768},
                },
                "vector_store": {
                    "provider": "qdrant",
                    "config": {
                        "path": str(root / "points"),
                        "embedding_model_dims": 768,
                        "on_disk": True,
                    },
                },
                "history_db_path": str(root / "history.db"),
            }
        )
        try:
            for _, session in groupby(turns, lambda t: t.session):
                batch = [
                    {"role": t.role, "content": f"[{t.date.isoformat()}] {content(t)}"}
                    for t in session
                ]
                store.add(batch, user_id="user")

            def recall(query, task):
                results = store.search(query, user_id="user", limit=20)
                return [r["memory"] for r in results["results"]]

            yield recall
        finally:
            store.vector_store.client.close()
            store._telemetry_vector_store.client.close()
