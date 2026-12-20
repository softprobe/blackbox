"""Execution learning with arbitrary fields, actors, versions and replay boundaries."""

import pytest
from rdflib import RDF, Graph, Literal

from blackbox_memory.errors import Invalid
from blackbox_memory.learning import observation
from blackbox_memory.ontology.rdf import PROV, S

from .test_store import event

QUERY = dict(
    workflow="settlement",
    version="v3",
    projection={"zone": "value", "proof": "present"},
    inputs={"zone": "west", "proof": False},
)


def attempt(n, ok, *, episode=None, nonce=None, **changes):
    values = dict(
        user_id="a",
        workflow="settlement",
        version="v3",
        event_id=f"e{n}",
        session_id=episode or str(n),
        timestamp_ns=n,
        action="reconcile",
        accepted=ok,
        inputs={"zone": "west", "proof": 0, "nonce": nonce or n},
    )
    return observation(**(values | changes))


def read(store, **kw):
    return store.reader("a").recall("a", learning=QUERY, **kw)["items"]


def test_episode_validation_reversal_and_retraction(store):
    store.append(
        [attempt(1, False), attempt(2, False, episode="1"), attempt(3, False, nonce=1)]
    )
    (result,) = read(store)
    assert result["summary"]["state"] == "hypothesis"
    assert result["tests"]["recent"]["tested"] == 0
    store.append([attempt(4, False), attempt(5, True)])
    (old,) = read(store, known_at=4)
    assert old["summary"]["state"] == "corroborated"
    (now,) = read(store)
    assert now["summary"]["last_outcome"] == "accepted"
    assert now["summary"]["state"] == "hypothesis"
    assert now["tests"]["recent"] == {"tested": 2, "correct": 1}
    assert now["counterexamples"] == ["e1", "e2", "e3", "e4"]
    store.append([event(6, "", "source.retracted", ref="e5")])
    assert read(store, known_at=5) == [old]


def test_scoped_graph_uses_only_matching_evidence(store):
    store.append(
        [
            attempt(1, True),
            attempt(2, False, user_id="b"),
            attempt(3, False, task_id="t"),
            attempt(4, False, version="v4"),
            attempt(5, False, workflow="different"),
            attempt(6, False, inputs={"zone": "west", "proof": []}),
            attempt(7, False, inputs={"zone": "east", "proof": 0}),
        ]
    )
    data = store.reader("a").recall("a", learning={**QUERY, "graph": True})
    (item,) = data["items"]
    assert item["evidence"] == ["e1"]
    graph = Graph().parse(data=data["graph"], format="turtle")
    assert list(graph.subjects(RDF.type, S.Action))
    assert list(graph.subjects(RDF.type, S.Claim))
    assert list(graph.triples((None, PROV.wasDerivedFrom, None)))
    assert list(graph.subjects(S.propertyID, Literal("/attributes/feedback/accepted")))
    assert list(
        graph.subjects(S.propertyID, Literal("/attributes/feedback/inputs/zone"))
    )
    assert "nonce" not in data["graph"]
    with pytest.raises(KeyError):
        store.reader("b").recall("a", learning=QUERY)
    with pytest.raises(Invalid):
        store.recall("a", learning={**QUERY, "projection": {"unknown": "value"}})
    with pytest.raises(Invalid):
        store.recall("a", learning=QUERY, query="ambiguous")


def test_scope_and_time_bound_replay_before_consolidation(store):
    other = attempt(1, True, workflow="legacy")
    del other["attributes"]["feedback"]["action"]
    store.append(
        [other, attempt(2, False), attempt(3, True), attempt(4, False, action="defer")]
    )
    (old,) = read(store, as_of=2)
    assert old["evidence"] == ["e2"]
    page = store.recall("a", learning=QUERY, limit=1)
    assert page["truncated"]
    assert page["items"][0]["summary"]["action"] == "defer"
    graph = store.recall("a", learning={**QUERY, "graph": True})["graph"]
    assert "contradicted" in graph
    assert read(store)[1]["tests"]["majority"] == dict(tested=1, correct=0)
    assert read(store)[1]["revision"] != old["revision"]


def test_renamed_fields_preserve_typed_scope_and_provenance(store):
    fields = {"x~/y": "value", "z": "present"}
    query = dict(
        workflow="opaque",
        version="v3",
        projection=fields,
        inputs={"x~/y": False},
        graph=True,
    )
    store.append(
        [
            attempt(
                n,
                False,
                workflow="opaque",
                action="opaque-action",
                inputs={"x~/y": v, "n": n},
            )
            for n, v in enumerate((0, False, False), 1)
        ]
    )
    store.grant("a", "delegate", "team")
    reader = store.reader("delegate")
    page = reader.recall("a", learning=query)
    (lesson,) = page["items"]
    assert lesson["evidence"] == ["e2", "e3"]
    assert lesson["summary"]["confirmations"] == 1
    assert "/attributes/feedback/inputs/x~0~1y" in page["graph"]
    assert (
        reader.get(lesson["summary"]["source"], "a")["attributes"]["feedback"][
            "inputs"
        ]["n"]
        == 3
    )
    store.revoke("a", "delegate", "team")
    with pytest.raises(KeyError):
        reader.recall("a", learning=query)
    with pytest.raises(KeyError):
        reader.get(lesson["id"], "a")
