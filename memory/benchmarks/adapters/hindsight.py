import asyncio
from contextlib import contextmanager
from itertools import groupby
from uuid import uuid4

from ..datasets import content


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
