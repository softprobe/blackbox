import json
from pathlib import Path

import pytest

from blackbox_memory.ontology import Plan, load_ontology
from blackbox_memory.rdf_processor import RDFProcessor
from blackbox_memory.reasoning import RecallPlan
from blackbox_memory.storage import Store

FINANCE = Path(__file__).parents[1] / "examples/finance.yaml"


@pytest.mark.parametrize("guided", [False, True])
def test_payment_profile_and_query_in_a_new_domain(tmp_path, guided):
    profile = load_ontology(FINANCE.read_text())
    proc = RDFProcessor(ontology=profile, guided=guided)
    prompts = []

    def extract(text, schema, instructions):
        if schema is RecallPlan:
            assert "payment" in instructions and "competition" not in instructions
            return RecallPlan(mode="total", kind="payment", focus="user")
        prompts.append(instructions)
        encoded = json.dumps(schema.model_json_schema())
        assert "payment" in encoded and "counterparty" in encoded
        return schema.model_validate(
            {
                "claims": [
                    {
                        "kind": "payment",
                        "quote": text,
                        "name": "TX-10",
                        "fields": {"counterparty": "Abel"},
                    }
                ]
            }
        )

    proc.extract = extract
    store = Store(f"sqlite:///{tmp_path}/demo", "acme")
    try:
        b = store.install(profile, profile="payments", pipeline="test")
        store.append(
            [
                dict(
                    event_id="event",
                    user_id="u",
                    session_id="a",
                    task_id="",
                    event_type="message.accepted",
                    timestamp_ns=1,
                    content="I posted TX-10 for USD 15.75 to Abel",
                    ref="",
                )
            ]
        )
        assert store.process_one(b, proc)
        assert ("TX-102" in prompts[0]) is guided
        assert ("Only posted" in prompts[0]) is guided
        assert "competition" not in prompts[0]
        plan = proc.plan("Total of my posted USD payments?")
        data = store.reader("u").recall("u", profile="payments", plan=plan)
        assert "USD 15.75" in data["calculation"]["text"]
        assert data["calculation"]["sources"] == ["event"]
        ids = store.match(
            "u",
            predicate="urn:finance:counterparty",
            literal="Abel",
            profile="payments",
        )
        assert ids == data["calculation"]["revisions"]
        assert not store.recall(
            "u", profile="payments", plan=Plan(kind="payment", mode="total"), as_of=0
        )["items"]
    finally:
        store.close()


def test_unavailable_model_operation_cannot_execute():
    proc = RDFProcessor(ontology=load_ontology(FINANCE.read_text()))
    for plan in (
        RecallPlan(mode="latest", kind="payment"),
        RecallPlan(mode="total", kind="made_up"),
    ):
        proc.extract = lambda *_, p=plan: p
        assert proc.plan("What happened?").mode == "search"


def test_personal_example_binds_schema_only_writer_and_planner(tmp_path, monkeypatch):
    from blackbox_memory.runtime import Runtime

    monkeypatch.setenv("BLACKBOX_MEMORY_DATABASE", f"sqlite:///{tmp_path}/example")
    monkeypatch.setattr(
        "blackbox_memory.runtime.embedder", lambda name: lambda **kw: None
    )
    for load in [True, False]:
        runtime = Runtime(FINANCE.with_name("events.yaml"), load_processors=load)
        try:
            profile = runtime.profiles["default"]
            planner = profile.planner
            assert planner.contract and not planner.guided
            assert (planner.model, planner.location) == ("gemini-3.8-flash", "global")
            if load:
                assert planner is profile.writer
            assert "guidelines" not in json.loads(
                planner.contract.describe("test", guided=planner.guided)
            )
        finally:
            runtime.close()
