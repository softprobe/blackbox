import asyncio
from contextlib import contextmanager
from itertools import groupby
from uuid import uuid4

from ..datasets import content, date_time

ARCHIVE_SHA = "186cf0b05a5cbdd8223cea4336d5585a11677f774ddb7c743637c1e9c19a5222"


@contextmanager
def open_store(turns, url):
    from hindsight_client import Hindsight

    bank = "bb-" + uuid4().hex
    client = Hindsight(base_url=url, timeout=180)
    with asyncio.Runner() as runner:
        try:
            runner.run(client.acreate_bank(bank_id=bank, name=bank))
            for _, session in groupby(turns, lambda t: t.session):
                batch = [
                    {
                        "content": f"[{t.role}]: {content(t)}",
                        "context": "conversation",
                        "timestamp": t.date.isoformat(),
                    }
                    for t in session
                ]
                for i in range(0, len(batch), 5):
                    runner.run(
                        client.aretain_batch(
                            bank_id=bank, items=batch[i : i + 5], retain_async=False
                        )
                    )

            def recall(query, task):
                response = runner.run(
                    client.arecall(
                        bank_id=bank, query=query, budget="high", max_tokens=4096
                    )
                )
                return [r.text for r in response.results]

            yield recall
        finally:
            try:
                runner.run(client.adelete_bank(bank_id=bank))
            finally:
                runner.run(client.aclose())


def replay(histories, archive):
    """Bind only ranked evidence to each ID. Do not pass historic answers or grades."""
    import gzip
    import hashlib
    import json

    import tiktoken

    from blackbox_memory.context import CONTEXT_TOKENS

    raw = archive.read_bytes()
    if raw.startswith(b"\x1f\x8b"):
        raw = gzip.decompress(raw)
    if hashlib.sha256(raw).hexdigest() != ARCHIVE_SHA:
        raise ValueError("Expected the pinned Hindsight AMB S archive")
    rows = json.loads(raw)["results"]
    by_id = {r["query_id"]: r for r in rows}
    if len(by_id) != len(rows) or set(by_id) != {c["sample_id"] for c in histories}:
        raise ValueError("Different Hindsight question IDs")
    enc = tiktoken.get_encoding("cl100k_base")
    for case in histories:
        (qa,) = case["qa"]
        row = by_id[qa["question_id"]]
        stamp = date_time(case["question_date"]).replace(hour=0, minute=0).isoformat()
        if (
            row["meta"]["query_timestamp"] != stamp
            or row["query"] != qa["question"]
            or row["meta"]["question_type"] != qa["category"]
            or list(map(str, row["gold_answers"])) != [str(qa["answer"])]
        ):
            raise ValueError("Mismatched Hindsight reference")
        tokens = enc.encode_ordinary(row["context"])
        if len(tokens) != row["context_tokens"]:
            raise ValueError("Incorrect archived context length")
        yield dict(case, replay=enc.decode(tokens[:CONTEXT_TOKENS], errors="ignore"))
