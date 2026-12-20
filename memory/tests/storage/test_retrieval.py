"""Exercise planned retrieval on authorized, persisted Claim projections."""

from datetime import UTC, date, datetime
from pathlib import Path

import pytest

from blackbox_memory.ontology import Claim, load_ontology
from blackbox_memory.ontology.dates import query_window
from blackbox_memory.rdf_processor import RDFProcessor
from blackbox_memory.reasoning import RecallPlan
from blackbox_memory.retrieval import Need
from blackbox_memory.runtime import InstalledProfile

from .test_store import event

FINANCE = Path(__file__).parents[2] / "examples/finance.yaml"


def timestamp(text):
    return int(datetime.fromisoformat(text).replace(tzinfo=UTC).timestamp()) * 10**9


def install(store, needs):
    p = InstalledProfile(
        store,
        "default",
        load_ontology(FINANCE.read_text()),
        pipeline="finance",
        options={},
        embeddings=None,
    )
    p.planner.plan = lambda q: RecallPlan(focus="user", needs=needs)
    return p


def ingest(p, *rows):
    p.store.append(list(rows))
    while p.step():
        pass
    assert p.store.rejections(p.build) == []


def test_event_time_and_profile_fields_outweigh_textual_distractors(store):
    p = install(
        store, [Need(kind="payment", search="account transfer", when="yesterday")]
    )

    def claims(row):
        text = row["content"]
        if "TX-" in text:
            return [
                Claim(
                    quote=text,
                    kind="payment",
                    name="TX-41",
                    when="yesterday",
                    fields={"counterparty": "Mira"},
                )
            ]
        return [Claim(quote=text)]

    p.writer.claims = claims
    now = timestamp("2025-01-01")
    ingest(
        p,
        event(1, "I posted TX-41 for USD 55 to Mira yesterday.", timestamp_ns=now),
        event(2, "Account transfer yesterday?", session_id="other", timestamp_ns=now),
        event(3, "Account transfer yesterday?", user_id="b", timestamp_ns=now),
    )

    def read(**kwargs):
        return p.recall(
            user_id="a",
            query="Account transfer yesterday?",
            as_of=now,
            limit=1,
            **kwargs,
        )[0]

    result = read()
    assert result["items"][0]["evidence"] == ["e1"]
    assert result["context_sources"] == ["e1"]
    text = result["context"]
    assert "reported 2025-01-01" in text and '"event_date": "2024-12-31"' in text
    assert "urn:finance:PostedPayment" in text and '"counterparty": "Mira"' in text
    assert '"amount": "55"' in text and '"currency": "USD"' in text
    assert "context" not in read(max_tokens=1000)
    ingest(p, event(4, "", "source.retracted", ref="e1", timestamp_ns=now))
    assert "TX-41" not in read(known_at=3)["context"]


def test_missing_endpoint_search_respects_access_and_original_order(store):
    p = install(store, [Need(search="north"), Need(search="delta")])
    p.writer.claims = lambda r: [Claim(quote=r["content"])]
    ingest(
        p,
        event(1, "north report", session_id="n"),
        event(2, "delta", session_id="d"),
        event(3, "delta private", task_id="hidden"),
        event(4, "delta later", session_id="new"),
    )
    result, _ = p.recall(user_id="a", query="north report", known_at=3, limit=2)
    assert set(result["context_sources"]) == {"e1", "e2"}
    assert "private" not in result["context"] and "later" not in result["context"]
    assert len(result["items"]) == 2
    assert "incomplete" not in result


def test_targeted_vectors_can_find_a_paraphrase_without_keyword_overlap(store):
    p = install(store, [Need(search="retirement")])
    p.writer.claims = lambda r: [Claim(quote=r["content"])]
    ingest(p, event(1, "income", session_id="a"), event(2, "pension", session_id="b"))

    class Embeddings:
        space = "test"

        def embed(self, text, *, query=False):
            return (
                [0.0, 1.0]
                if text in ("retirement", "[1970-01-01] User: pension")
                else [1.0, 0.0]
            )

    p.embeddings = Embeddings()
    while p.index():
        pass
    result, _ = p.recall(user_id="a", query="income", limit=2)
    assert result["items"][0]["evidence"] == ["e2"]
    assert set(result["context_sources"]) == {"e1", "e2"}


def test_plan_terms_cannot_supply_unsupported_graph_fields():
    proc = RDFProcessor(ontology=load_ontology(FINANCE.read_text()))
    proc.extract = lambda *args: RecallPlan(
        needs=[
            Need(kind="unknown", who="Pat", when="yesterday", search="settlement"),
            Need(kind="payment", when="two days ago", search="posted"),
        ]
    )
    plan = proc.plan("Did it post about two days ago?")
    assert plan.needs[0] == Need(search="settlement")
    assert plan.needs[1].kind == "payment" and not plan.needs[1].when


@pytest.mark.parametrize(
    "expression,start,end",
    [
        ("last month", "2024-02-01", "2024-02-29"),
        ("last week", "2024-02-19", "2024-02-25"),
        ("June 2022", "2022-06-01", "2022-06-30"),
        ("yesterday", "2024-02-29", "2024-02-29"),
    ],
)
def test_query_windows(expression, start, end):
    assert query_window(expression, date(2024, 3, 1)) == (
        date.fromisoformat(start),
        date.fromisoformat(end),
    )


def test_sessionless_evidence_keeps_its_id_without_broadening_scope(store):
    p = install(store, [Need(search="monthly")])
    p.writer.claims = lambda r: [Claim(quote=r["content"])]
    ingest(
        p,
        event(1, "monthly settlement", session_id=""),
        event(2, "another observation", session_id=""),
    )
    result, _ = p.recall(user_id="a", query="monthly")
    assert result["context_sources"] == ["e1"]
    assert "another observation" not in result["context"]


def test_context_prioritizes_all_endpoints_and_omits_unrelated_generated_text(store):
    p = install(store, [Need(search="start"), Need(search="finish")])
    p.writer.claims = lambda r: [Claim(quote=r["content"])]
    ingest(
        p,
        event(1, "start"),
        event(2, "long answer " * 6000, "message.generated"),
        event(3, "qualifier"),
        event(4, "irrelevant suggestion", "message.generated"),
        event(5, "finish", session_id="later"),
    )
    r, _ = p.recall(user_id="a", query="start finish")
    assert "finish" in r["context"] and "start" in r["context"]
    assert "irrelevant suggestion" not in r["context"]
    assert set(r["context_sources"]) >= {"e1", "e5"}
