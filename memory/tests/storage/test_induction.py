"""The proposer sees an RDF neighborhood. Validation sees the full authorized journal."""

import pytest
from pyshacl import validate
from rdflib import RDF, Graph, URIRef
from rdflib.namespace import SH

from blackbox_memory.errors import Invalid, NotReady
from blackbox_memory.ontology.rdf import PROV, S

from .test_learning import attempt
from .test_store import event

SCOPE = dict(workflow="settlement", version="v3")
QUERY = dict(**SCOPE, inputs={"proof": False, "zone": "east"})


def propose(instruction, data, schema):
    if "probe" in schema["properties"]:
        return {"probe": "value:zone"}
    return {"all_of": ["present:proof"]}


def learn(store, generate=propose):
    return store.learn("a", **SCOPE, model="test", generate=generate)


def recall(store, **filters):
    return store.reader("a").recall("a", learning={**QUERY, "graph": True}, **filters)


def test_exploration_then_independent_test_then_contradiction(store):
    store.append(
        [
            attempt(1, True, inputs={"zone": "west", "proof": []}),
            attempt(2, False, user_id="b"),
            attempt(3, False, version="v4"),
            attempt(4, False),
        ]
    )
    calls = []

    def generate(instruction, data, schema):
        calls.append(data)
        return propose(instruction, data, schema)

    learn(store, generate)
    learn(store, generate)
    assert len(calls) == 2
    assert "neighbors" not in calls[0]
    assert [e["id"] for e in calls[1]["neighbors"]] == ["e1"]
    assert "e2" not in str(calls) and "e3" not in str(calls)
    page = recall(store)
    (lesson,) = page["items"]
    assert lesson["summary"]["state"] == "hypothesis"
    assert lesson["explored"] == ["e4", "e1"]
    assert lesson["evidence"] == ["e4"]
    graph = Graph().parse(data=page["graph"], format="turtle")
    assert list(graph.subjects(RDF.type, SH.NodeShape))
    assert list(graph.triples((None, SH.hasValue, None)))
    assert list(graph.triples((None, PROV.used, None)))
    assert list(graph.triples((None, PROV.wasInformedBy, None)))
    shape = URIRef(lesson["shape"])
    node = next(graph.subjects(RDF.type, S.Action))
    graph.add((shape, SH.targetNode, node))
    assert validate(graph, shacl_graph=graph)[0]
    graph.remove((node, S.additionalProperty, None))
    assert not validate(graph, shacl_graph=graph)[0]
    assert not recall(store, known_at=3)["items"]
    store.append([attempt(5, False, episode="4"), attempt(6, False, nonce=4)])
    assert recall(store)["items"][0]["confirmed"] == []
    store.append([attempt(7, False)])
    now = recall(store)["items"][0]
    assert now["confirmed"] == ["e7"]
    assert now["summary"]["state"] == "corroborated"
    store.append([attempt(8, True)])
    violated = recall(store)["items"][0]
    assert violated["counterexamples"] == ["e8"]
    assert violated["summary"]["state"] == "contested"
    assert recall(store, as_of=7)["items"][0]["summary"] == now["summary"]
    store.append([event(9, "", "source.retracted", ref="e1")])
    assert recall(store, known_at=8)["items"] == []


def test_reject_unobserved_properties_and_abstain(store):
    store.append([attempt(1, True)])
    with pytest.raises(Invalid):
        learn(store, lambda *_: {"probe": "invented"})
    with pytest.raises(Invalid):
        learn(
            store,
            lambda i, d, s: (
                {"all_of": ["value:missing"]} if "neighbors" in d else propose(i, d, s)
            ),
        )
    assert not recall(store)["items"]
    learn(
        store, lambda i, d, s: {"all_of": []} if "neighbors" in d else propose(i, d, s)
    )
    assert not recall(store)["items"]


def test_new_events_during_generation_cannot_leak_into_training(store):
    store.append([attempt(1, True)])

    def change(instruction, data, schema):
        if "neighbors" in data:
            store.append([attempt(2, True)])
        return propose(instruction, data, schema)

    with pytest.raises(NotReady):
        learn(store, change)
    assert not recall(store)["items"]


def test_counterexample_outside_explored_neighborhood_still_blocks_confirmation(store):
    store.append([attempt(1, True), attempt(2, True), attempt(3, False)])
    learn(store)
    store.append([attempt(4, False)])
    (item,) = recall(store)["items"]
    assert "e1" not in item["explored"]
    assert item["counterexamples"] == ["e1", "e2"]
    assert item["confirmed"] == ["e4"]
    assert item["summary"]["state"] == "contested"


def test_model_selects_the_graph_edge_and_condition(store):
    store.append(
        [
            attempt(1, True, action="other", inputs={"zone": "west", "proof": []}),
            attempt(2, False, action="else", inputs={"zone": "east", "proof": False}),
            attempt(3, False),
        ]
    )

    def select(instruction, data, schema):
        if "probe" not in data:
            return {"probe": "present:proof"}
        assert [r["id"] for r in data["neighbors"]] == ["e2"]
        return {"all_of": ["value:zone", "present:proof"]}

    learn(store, select)
    assert not recall(store)["items"]
    query = {**QUERY, "inputs": {"zone": "west", "proof": 1}}
    page = store.reader("a").recall("a", learning=query)
    assert page["items"][0]["summary"]["when"] == {
        "value:zone": "west",
        "present:proof": True,
    }
    assert not store.reader("a").recall("a", task_id="unrelated", learning=query)[
        "items"
    ]
    with pytest.raises(KeyError):
        store.reader("b").recall("a", learning=query)
    for changes in (
        {"version": "v4"},
        {"workflow": "another"},
        {"inputs": {"zone": "west", "proof": None}},
    ):
        assert not store.reader("a").recall("a", learning={**query, **changes})["items"]
