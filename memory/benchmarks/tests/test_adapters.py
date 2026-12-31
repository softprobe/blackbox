from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from benchmarks.adapters import engine, graphiti, mem0
from benchmarks.datasets import messages, travel


def test_mem0_isolates_each_history_and_preserves_task_labels(monkeypatch):
    monkeypatch.setenv("MEM0_DIR", mem0.migrations().name)
    monkeypatch.setenv("MEM0_TELEMETRY", "False")
    from mem0 import Memory

    store = Mock()
    store.search.return_value = {"results": [{"memory": "PDX"}]}
    factory = Mock(return_value=store)
    monkeypatch.setattr(Memory, "from_config", factory)
    for _ in range(2):
        with engine("mem0", messages(travel()[3]), "travel", None) as recall:
            assert recall("where?", "trip-42") == ["PDX"]
    first, second = (call.args[0] for call in factory.call_args_list)
    assert first["history_db_path"] != second["history_db_path"]
    assert first["vector_store"] != second["vector_store"]
    assert store.add.call_count == 4
    assert "[trip-42] For trip 42" in store.add.call_args.args[0][0]["content"]
    assert store.vector_store.client.close.call_count == 2


def test_graphiti_uses_dated_sessions_and_returns_ranked_facts(monkeypatch):
    import graphiti_core
    from graphiti_core.driver import kuzu_driver

    graph = AsyncMock()
    graph.search.return_value = [
        SimpleNamespace(fact="PDX"),
        SimpleNamespace(fact="SEA"),
    ]
    monkeypatch.setattr(graphiti, "vertex", Mock())
    monkeypatch.setattr(kuzu_driver, "KuzuDriver", Mock(return_value=AsyncMock()))
    monkeypatch.setattr(graphiti_core, "Graphiti", Mock(return_value=graph))
    with engine("graphiti", messages(travel()[3]), "travel", None) as recall:
        assert recall("where?", "trip-42") == ["PDX", "SEA"]
    first, second = graph.add_episode.await_args_list
    assert first.kwargs["reference_time"] < second.kwargs["reference_time"]
    assert "[trip-42] For trip 42" in second.kwargs["episode_body"]
    graph.close.assert_awaited_once()


def test_hindsight_deletes_bank_even_if_recall_fails(monkeypatch):
    import hindsight_client

    client = AsyncMock()
    client.arecall.side_effect = TimeoutError
    monkeypatch.setattr(hindsight_client, "Hindsight", Mock(return_value=client))
    turns = messages(travel()[0]) * 6
    with (
        pytest.raises(TimeoutError),
        engine("hindsight", turns, "travel", "local") as recall,
    ):
        recall("where?", "")
    bank = client.acreate_bank.await_args.kwargs["bank_id"]
    batches = client.aretain_batch.await_args_list
    assert [len(call.kwargs["items"]) for call in batches] == [5, 1]
    assert all(call.kwargs["bank_id"] == bank for call in batches)
    client.adelete_bank.assert_awaited_once_with(bank_id=bank)
    client.aclose.assert_awaited_once()
