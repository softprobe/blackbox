"""Exercise the real LangMem manager, stubbing only the network boundary by default."""

import os

import pytest

pytest.importorskip("langmem")
pytest.importorskip("langchain_google_genai")

import google.auth
from google.auth.credentials import AnonymousCredentials
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_google_genai import ChatGoogleGenerativeAI

from blackbox_memory.langmem_processor import LangMemProcessor

TRAVEL = {
    "name": "travel",
    "version": "1",
    "entities": {
        "Person": {"key": ["id"], "properties": {"id": "string"}},
        "Airport": {"key": ["iata"], "properties": {"iata": "string"}},
    },
    "relations": {
        "departure_airport": {
            "from": "Person",
            "to": "Airport",
            "description": "Usual departure airport, uppercase IATA code",
        },
    },
}


def event(content, task_id=""):
    return {
        "event_type": "message.accepted",
        "user_id": "synthetic-user",
        "content": content,
        "task_id": task_id,
    }


def claim(value):
    return {
        "claim_id": "claim-1",
        "predicate": "departure_airport",
        "value": value,
        "task_id": "",
        "revision": 1,
    }


@pytest.fixture
def replies(monkeypatch):
    pending = []

    def generate(self, messages, **kwargs):
        calls = [
            {"name": name, "args": args, "id": str(i)}
            for i, (name, args) in enumerate(pending.pop(0))
        ]
        message = AIMessage(content="", tool_calls=calls)
        return ChatResult(generations=[ChatGeneration(message=message)])

    monkeypatch.setattr(
        google.auth, "default", lambda **kw: (AnonymousCredentials(), "test-project")
    )
    monkeypatch.setattr(ChatGoogleGenerativeAI, "_generate", generate)
    return pending


def test_typed_claims_with_other_ontology(replies):
    relations = {
        "seats": {"from": "Person", "to": "integer"},
        "budget": {"from": "Person", "to": "number"},
        "window": {"from": "Person", "to": "boolean"},
        "meal": {"from": "Person", "to": "string"},
    }
    values = [2, 10.5, False, "kosher"]
    replies.append([(f"Fact{i}", {"value": v}) for i, v in enumerate(values)])
    updates = LangMemProcessor().process(
        event("Two seats, $10.50, no window, kosher.", "booking"),
        [],
        {**TRAVEL, "relations": relations},
    )
    assert updates == [
        {"op": "set", "predicate": predicate, "value": value}
        for predicate, value in zip(relations, values, strict=True)
    ]
    assert [type(item["value"]) for item in updates] == [int, float, bool, str]


def test_existing_facts_are_not_new_evidence(replies):
    replies.append([("NoChange", {})])
    processor = LangMemProcessor()
    assert processor.process(event("Good morning"), [claim("SEA")], TRAVEL) == []


def test_unaccepted_or_wrong_scope_never_reaches_model(replies):
    processor = LangMemProcessor()
    generated = dict(event("Fly from ORD."), event_type="message.generated")
    assert processor.process(generated, [], TRAVEL) == []
    with pytest.raises(ValueError, match="scope"):
        processor.process(event("Forget my airport", "other"), [claim("SEA")], TRAVEL)


def test_patch_and_remove_have_distinct_effects(replies):
    replies.extend(
        [
            [
                (
                    "PatchDoc",
                    {
                        "json_doc_id": "claim-1",
                        "planned_edits": "Change the airport",
                        "patches": [
                            {"op": "replace", "path": "/value", "value": "PDX"}
                        ],
                    },
                )
            ],
            [("RemoveDoc", {"json_doc_id": "claim-1"})],
        ]
    )
    processor = LangMemProcessor()
    assert processor.process(event("Now PDX"), [claim("SEA")], TRAVEL) == [
        {"op": "set", "predicate": "departure_airport", "value": "PDX"}
    ]
    assert processor.process(event("Forget my airport"), [claim("PDX")], TRAVEL) == [
        {"op": "withdraw", "predicate": "departure_airport"}
    ]


@pytest.mark.skipif(
    os.environ.get("BLACKBOX_LIVE_LANGMEM") != "1", reason="requires Vertex AI ADC"
)
def test_live_vertex_insert_update_withdraw():
    processor = LangMemProcessor()
    initial = processor.process(event("I usually fly from SEA."), [], TRAVEL)
    assert initial == [{"op": "set", "predicate": "departure_airport", "value": "SEA"}]
    updated = processor.process(
        event("Change my usual departure airport to PDX."),
        [claim(initial[0]["value"])],
        TRAVEL,
    )
    assert updated == [{"op": "set", "predicate": "departure_airport", "value": "PDX"}]
    assert processor.process(
        event("Forget my departure airport. I no longer have a preference."),
        [claim(updated[0]["value"])],
        TRAVEL,
    ) == [{"op": "withdraw", "predicate": "departure_airport"}]
