"""Trusted observations remain available independently of agent-authored lessons."""

import asyncio

import pytest
from pyshacl import validate
from rdflib import RDF, Graph, URIRef
from rdflib.namespace import SH

from blackbox_memory.errors import Invalid, NotReady
from blackbox_memory.ontology.rdf import PROV, S
from blackbox_memory.storage.learning import LearningTools

from .test_learning import attempt
from .test_store import event

SCOPE = dict(workflow="settlement", version="v3")
QUERY = dict(**SCOPE, inputs={"proof": False, "zone": "east"})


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
    tools = LearningTools(store, "a", **SCOPE)
    page = tools.recall(QUERY["inputs"])
    assert not page["lessons"]
    assert {r["episode"] for r in page["observations"]} == {"1", "4"}
    assert tools.get("e4")["accepted"] is False
    for record in ("e2", "e3"):
        with pytest.raises(Invalid):
            tools.get(record)
    assert [e["id"] for e in tools.explore("e4", "value:zone")["neighbors"]] == ["e1"]
    test = tools.validate("e4", ["present:proof"])
    assert test["matches"] == ["e4"]
    assert not recall(store)["items"]
    args = ("e4", ["present:proof"], "tentative", test["cutoff"], ["e1"])
    assert tools.remember(*args) == tools.remember(*args)
    page = recall(store)
    (lesson,) = page["items"]
    assert lesson["summary"]["state"] == "hypothesis"
    assert lesson["explored"] == ["e1", "e4"]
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


def test_reject_unsupported_conditions_sources_and_stale_snapshots(store):
    store.append([attempt(1, True), attempt(2, False, task_id="another")])
    tools = LearningTools(store, "a", **SCOPE)
    with pytest.raises(Invalid):
        tools.explore("e1", "invented")
    for fields in ([], ["value:missing"], ["value:zone", "present:zone"]):
        with pytest.raises(Invalid):
            tools.remember("e1", fields, "note", 2)
    with pytest.raises(Invalid):
        tools.remember("e1", ["value:zone"], "note", 2, ["e2"])
    store.append([attempt(3, True)])
    with pytest.raises(NotReady):
        tools.remember("e1", ["value:zone"], "note", 2)
    assert not recall(store)["items"]


def test_revision_replay_and_retirement_keep_the_original_attempts(store):
    store.append([attempt(1, False), attempt(2, True)])
    tools = LearningTools(store, "a", **SCOPE)
    inputs = tools.get("e1")["inputs"]
    first = tools.remember("e1", ["present:proof"], "accepted", 2)["lesson_id"]
    assert tools.recall(inputs)["lessons"][0]["prediction"] == "rejected"
    store.append([attempt(3, False)])
    edit = (first, 3, ["value:zone"], "revision")
    replacement = tools.revise(*edit)
    assert tools.revise(*edit) == replacement
    with pytest.raises(NotReady):
        tools.revise(first, 3, [], "stale")
    assert tools.recall(inputs)["lessons"][0]["note"] == "revision"
    assert recall(store, known_at=2)["items"][0]["lesson_id"] == first
    assert tools.revise(replacement["lesson_id"], 3, [], "retire")["retired"]
    page = tools.recall(inputs, projection={"zone": "value"})
    assert not page["lessons"]
    assert [e["episode"] for e in page["observations"]] == ["3", "2", "1"]


def test_counterexample_outside_explored_neighborhood_still_blocks_confirmation(store):
    store.append([attempt(1, True), attempt(2, True), attempt(3, False)])
    LearningTools(store, "a", **SCOPE).remember("e3", ["present:proof"], "test", 3)
    store.append([attempt(4, False)])
    (item,) = recall(store)["items"]
    assert "e1" not in item["explored"]
    assert item["counterexamples"] == ["e1", "e2"]
    assert item["confirmed"] == ["e4"]
    assert item["summary"]["state"] == "contested"


def test_agent_selects_the_graph_edge_and_condition(store):
    store.append(
        [
            attempt(1, True, action="other", inputs={"zone": "west", "proof": []}),
            attempt(2, False, action="else", inputs={"zone": "east", "proof": False}),
            attempt(3, False),
        ]
    )

    tools = LearningTools(store, "a", **SCOPE)
    assert [r["id"] for r in tools.explore("e3", "present:proof")["neighbors"]] == [
        "e2"
    ]
    tools.remember("e3", ["value:zone", "present:proof"], "note", 3, ["e2"])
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


def test_mcp_tools_bind_identity_and_keep_decision_sessions_read_only(store):
    pytest.importorskip("mcp")
    from mcp.shared.memory import create_connected_server_and_client_session

    from blackbox_memory.learning_mcp import create_server

    store.append([attempt(1, False)])
    tools = LearningTools(store, "a", **SCOPE)

    async def exercise():
        write = dict(
            record_id="e1", conditions=["value:zone"], summary="note", cutoff=1
        )
        async with create_connected_server_and_client_session(
            create_server(tools)
        ) as client:
            listed = (await client.list_tools()).tools
            assert {t.name for t in listed} == {
                "blackbox_get",
                "blackbox_explore",
                "blackbox_recall",
                "blackbox_validate",
            }
            assert all("user_id" not in t.inputSchema["properties"] for t in listed)
            assert (await client.call_tool("blackbox_remember", write)).isError
            assert not (
                await client.call_tool("blackbox_recall", {"inputs": {}})
            ).isError
        assert not tools.recall({})["lessons"]
        async with create_connected_server_and_client_session(
            create_server(tools, True)
        ) as client:
            assert len((await client.list_tools()).tools) == 6
            assert not (await client.call_tool("blackbox_remember", write)).isError
        assert tools.recall({"zone": "west"})["lessons"][0]["note"] == "note"

    asyncio.run(exercise())
