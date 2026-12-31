"""Use installed profiles and persisted source links for reader context."""

from pathlib import Path

import pytest
import tiktoken

from blackbox_memory import rdf_processor
from blackbox_memory.ontology import Claim, load_ontology
from blackbox_memory.reasoning import RecallPlan
from blackbox_memory.runtime import InstalledProfile

from .test_store import event


@pytest.fixture
def profile(store):
    ontology = load_ontology(
        Path(rdf_processor.__file__).with_name("events.yaml").read_text()
    )
    p = InstalledProfile(
        store, "default", ontology, pipeline="context", options={}, embeddings=None
    )
    p.writer.claims = lambda e: [Claim(quote=e["content"])]
    p.planner.plan = lambda _: RecallPlan(focus="user")
    return p


def ingest(p, *events):
    p.store.append(list(events))
    while p.step():
        pass


def read(profile, **kw):
    result, _ = profile.recall(query="invoice", user_id="a", **kw)
    return result


def test_links_only_sources_from_matching_snapshot_and_task(profile):
    ingest(
        profile,
        event(1, "Invoice paid."),
        event(2, "Settled on Friday."),
        event(3, "Invisible actor", user_id="b"),
        event(4, "Different session", session_id="other"),
        event(5, "Other task", task_id="private"),
        event(6, "Receipt attached.", "message.generated"),
        event(7, "Late commit", timestamp_ns=150),
        event(8, "Future observation"),
    )
    result = read(profile, known_at=6, as_of=650, task_id="private")
    assert result["context_sources"] == ["e1", "e2", "e6"]
    assert "Settled on Friday" in result["context"]
    assert "Assistant (generated): Receipt attached" in result["context"]
    assert len(result["items"]) == 1
    assert "Receipt attached" not in str(profile.store.history("s", "a"))
    assert read(profile, as_of=650)["context_sources"] == ["e1", "e7", "e2", "e6"]
    ingest(profile, event(9, "", "source.retracted", ref="e2"))
    assert "Settled" not in read(profile, known_at=6)["context"]
    ingest(profile, event(10, "", "source.retracted", ref="e1"))
    assert read(profile, known_at=6)["context"] == ""
    assert read(profile)["context_sources"] == []


def test_explicit_filters_do_not_widen_recall(profile):
    ingest(profile, event(1, "Invoice."), event(2, "Unrelated detail."))
    assert "context" not in read(profile, max_tokens=100)
    assert "context" not in read(profile, types=["https://schema.org/Claim"])
    assert "context" not in profile.recall(user_id="a")[0]


def test_ranking_orders_sessions_and_preserves_source_identity(profile):
    ingest(
        profile,
        event(1, "Invoice A"),
        event(2, "Invoice B", session_id="another"),
        event(3, "Invoice C"),
        event(4, "Detail B", session_id="another"),
    )
    result = read(profile)
    assert result["context_sources"] == ["e1", "e3", "e2", "e4"]
    assert result["context"].count("## Conversation") == 2
    assert read(profile, limit=1)["context_sources"] == ["e1", "e3"]


def test_long_passage_keeps_anchor_and_caps_encoded_reader_input(profile):
    ingest(
        profile,
        event(1, "early text " * 5000),
        event(2, "invoice total <|endoftext|>"),
        event(3, "支付✅ " * 5000),
    )
    result = read(profile)
    assert (
        "invoice total <|endoftext|>" in result["context"].split("## Conversation")[1]
    )
    assert "\ufffd" not in result["context"]
    assert "e2" in result["context_sources"]
    assert (
        8100
        <= len(tiktoken.get_encoding("cl100k_base").encode_ordinary(result["context"]))
        <= 8192
    )
