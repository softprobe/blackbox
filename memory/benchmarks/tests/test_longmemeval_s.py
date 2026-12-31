"""Offline checks for the paired cleaned-S protocol."""

import gzip
import hashlib
import json
from contextlib import contextmanager, nullcontext

import pytest
import tiktoken

from benchmarks import amb, datasets, runner
from benchmarks.adapters import hindsight
from benchmarks.models import S_SUITE


@pytest.fixture
def case():
    return {
        "sample_id": "q",
        "question_date": "2024/02/29 (Thu) 00:30",
        "conversation": {
            "session_1_date_time": "2024/02/29 (Thu) 10:20",
            "session_1": [{"speaker": "user", "text": "Do not use as judge input"}],
        },
        "qa": [
            {
                "question_id": "q",
                "question": "When?",
                "answer": "May",
                "category": "temporal-reasoning",
            }
        ],
    }


def test_replay_only_renders_pinned_evidence(case, tmp_path, monkeypatch):
    archive = tmp_path / "hindsight-s.json.gz"
    enc = tiktoken.get_encoding("cl100k_base")
    context = "## Memory 1\n" + " ranked" * 10000
    entry = {
        "query_id": "q",
        "query": "When?",
        "gold_answers": ["May"],
        "meta": {
            "question_type": "temporal-reasoning",
            "query_timestamp": "2024-02-29T00:00:00+00:00",
        },
        "context": context,
        "context_tokens": len(enc.encode(context)),
        "answer": "private",
        "correct": False,
    }
    raw = json.dumps({"results": [entry]}).encode()
    archive.write_bytes(gzip.compress(raw))
    with pytest.raises(ValueError, match="pinned"):
        list(hindsight.replay([case], archive))
    monkeypatch.setattr(hindsight, "ARCHIVE_SHA", hashlib.sha256(raw).hexdigest())
    (row,) = hindsight.replay([case], archive)
    assert "private" not in str(row)
    assert len(enc.encode(row["replay"])) == 8192
    case["qa"][0]["answer"] = "different"
    with pytest.raises(ValueError, match="Mismatched"):
        list(hindsight.replay([case], archive))


@pytest.mark.parametrize("system", ["events", "hindsight"])
def test_s_uses_same_reader_without_compact_rendering(case, system, monkeypatch):
    text = "x" * 6500 + " token outside compact context"

    @contextmanager
    def engine(name, turns, suite, url, *, as_of):
        assert name == "events" and as_of == 1709251199999999999

        def recall(query, task):
            recall.trace = {"context": text, "sources": ["e1"]}
            return ["compact"]

        yield recall

    def answer(client, context, q, stamp):
        assert client.enter_result == "global" and q == "When?" and context == text
        return "May"

    def judge(qa, answer):
        return int(qa["answer"] == answer)

    monkeypatch.setattr(runner, "engine", engine)
    monkeypatch.setattr(runner, "vertex", nullcontext)
    monkeypatch.setattr(amb, "answer", answer)
    monkeypatch.setattr(amb, "judge", judge)
    if system == "hindsight":
        case["replay"] = text
    result = runner.run_case(case, system, S_SUITE, None)
    (row,) = result["rows"]
    assert row["correct"] == 1 and row["context"] == text
    assert (row["read_s"] is None) == (system == "hindsight")


def test_s_rejects_other_splits(tmp_path):
    data = tmp_path / "data.json"
    data.write_text("[]")
    with pytest.raises(ValueError, match="cleaned"):
        datasets.cases(S_SUITE, data)
