"""HTTP integration with real storage and a controlled OTLP upstream."""

import gzip
import json
from pathlib import Path

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient

from blackbox_memory.service import create_app

WRITE = {"Authorization": "Bearer write"}
READ = {"Authorization": "Bearer read"}


@pytest.fixture
def config(monkeypatch, tmp_path):
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "read")
    monkeypatch.setenv("BLACKBOX_MEMORY_INGEST_TOKEN", "write")
    monkeypatch.delenv("BLACKBOX_UPSTREAM_TOKEN", raising=False)
    path = tmp_path / "config.yaml"
    (tmp_path / "office.yaml").write_text("""
name: office
version: "1"
entities:
  Employee: {key: [name], properties: {name: string}}
relations:
  desk: {from: Employee, to: string}
""")
    path.write_text(
        yaml.safe_dump(
            {
                "workspace": "team",
                "database": f"sqlite:///{tmp_path}/memory.db",
                "upstream": "http://blackbox.test:4318",
                "profiles": {
                    "default": {
                        "ontology": "office.yaml",
                        "processor": "attributes",
                        "version": "1",
                        "options": {"fields": {"desk": "desk.number"}},
                    }
                },
            }
        )
    )
    return path


def message(content="A4", eid="event1"):
    attrs = [
        {"key": k, "value": {"stringValue": v}}
        for k, v in {
            "sp.event.id": eid,
            "user.id": "u",
            "sp.session.id": "chat",
            "desk.number": content,
        }.items()
    ]
    return {
        "resourceLogs": [
            {
                "scopeLogs": [
                    {
                        "logRecords": [
                            {
                                "eventName": "message.accepted",
                                "body": {"stringValue": content},
                                "attributes": attrs,
                            }
                        ]
                    }
                ]
            }
        ]
    }


def gateway(path, upstream):
    return TestClient(
        create_app(path, transport=httpx.MockTransport(upstream), workers=False)
    )


def test_observed_action_round_trips_through_recall_and_get(config):
    payload = message()
    record = payload["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]
    record["eventName"] = "action.observed"

    def attributes(**values):
        return {
            "kvlistValue": {
                "values": [{"key": k, "value": v} for k, v in values.items()]
            }
        }

    record["attributes"].append(
        {
            "key": "feedback",
            "value": attributes(
                workflow={"stringValue": "purchase"},
                version={"stringValue": "1"},
                action={"stringValue": "approve"},
                accepted={"boolValue": False},
                inputs=attributes(region={"stringValue": "east"}),
            ),
        }
    )
    learning = dict(
        workflow="purchase",
        version="1",
        inputs={"region": "east"},
        projection={"region": "value"},
        graph=True,
    )
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        assert client.post("/v1/logs", headers=WRITE, json=payload).status_code == 200
        response = client.post(
            "/v1/memory/recall",
            headers=READ,
            json={"user_id": "u", "learning": learning},
        )
        assert response.status_code == 200
        page = response.json()
        assert page["graph"]
        (item,) = page["items"]
        assert item["summary"]["last_outcome"] == "rejected"
        source = client.get(f"/v1/records/{item['id']}?user_id=u", headers=READ).json()
        assert source["attributes"]["feedback"]["accepted"] is False
        assert source["attributes"]["feedback"]["inputs"] == learning["inputs"]
        client.app.state.runtime.store.learn(
            "u",
            workflow="purchase",
            version="1",
            model="test",
            generate=lambda i, d, s: (
                {"all_of": ["value:region"]}
                if "neighbors" in d
                else {"probe": "value:region"}
            ),
        )
    del learning["projection"]
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        page = client.post(
            "/v1/memory/recall",
            headers=READ,
            json={"user_id": "u", "learning": learning},
        ).json()
        (item,) = page["items"]
        assert item["evidence"] == ["event1"]
        assert item["summary"]["prediction"] == "rejected"
        assert item["summary"]["when"] == {"value:region": "east"}


def test_only_verified_acceptance(config):
    calls = []

    def accept(req):
        assert req.url == httpx.URL("http://blackbox.test:4318/v1/logs")
        assert "authorization" not in req.headers
        assert json.loads(req.content) == message()
        calls.append(req)
        return httpx.Response(200, json={"success": True, "ingested_count": 1})

    with gateway(config, accept) as client:
        assert client.post("/v1/logs", headers=READ, json=message()).status_code == 401
        assert (
            client.post(
                "/v1/memory/recall", headers=WRITE, json={"user_id": "u"}
            ).status_code
            == 401
        )
        assert not calls
        for _ in range(2):
            res = client.post(
                "/v1/logs",
                headers={
                    **WRITE,
                    "Content-Type": "application/json",
                    "Content-Encoding": "gzip",
                },
                content=gzip.compress(json.dumps(message()).encode()),
            )
            assert res.status_code == 200 and res.json() == {}
        assert len(calls) == 2
        assert (
            client.get("/v1/records/event1?user_id=u", headers=READ).json()["commit"]
            == 1
        )
        assert (
            client.get("/v1/records/event1?user_id=v", headers=READ).status_code == 404
        )
        assert (
            client.get("/v1/sessions/chat/messages?user_id=u", headers=READ).json()[
                "items"
            ][0]["content"]
            == "A4"
        )
        args = {"user_id": "u", "min_commit": 1}
        assert (
            client.post("/v1/memory/recall", headers=READ, json=args).status_code == 503
        )
        assert client.app.state.runtime.profiles["default"].step()
        item = client.post("/v1/memory/recall", headers=READ, json=args).json()[
            "items"
        ][0]
        assert item["value"] == "A4"
        got = client.get(
            f"/v1/records/{item['id']}?user_id=u&include=evidence&include=derivation",
            headers=READ,
        ).json()
        assert (
            got["sources"][0]["event_id"] == "event1"
            and got["derivation"]["version"] == "1"
        )
    with gateway(config, accept) as client:
        assert not client.app.state.runtime.profiles["default"].step()
        assert client.post("/v1/memory/recall", headers=READ, json=args).json()[
            "items"
        ] == [item]


@pytest.mark.parametrize(
    "status,data",
    [
        (503, {}),
        (200, {"success": False}),
        (200, {"partialSuccess": {"rejectedLogRecords": "1"}}),
        (200, {"success": True, "ingested_count": 0}),
    ],
)
def test_unconfirmed_does_not_commit(config, status, data):
    with gateway(config, lambda req: httpx.Response(status, json=data)) as client:
        assert client.post("/v1/logs", headers=WRITE, json=message()).status_code == 503
        assert (
            client.get("/v1/records/event1?user_id=u", headers=READ).status_code == 404
        )


def test_configuration(config, monkeypatch):
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "write")
    with pytest.raises(ValueError):
        create_app(config)
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "read")
    config.write_text(config.read_text() + "\nworkspace: another\n")
    with pytest.raises(ValueError):
        create_app(config)


def test_without_ontology(config):
    settings = yaml.safe_load(config.read_text())
    del settings["profiles"]
    config.write_text(yaml.safe_dump(settings))
    with gateway(config, lambda req: httpx.Response(200, json={})) as client:
        client.post("/v1/logs", headers=WRITE, json=message()).raise_for_status()
        got = (
            client.post(
                "/v1/memory/recall", headers=READ, json={"user_id": "u", "query": "a4"}
            )
            .raise_for_status()
            .json()
        )
        assert got["profile"] == "simple" and got["items"][0]["id"] == "event1"


@pytest.mark.parametrize("writer", [True, False])
def test_unknown_parser_is_rejected_before_loading_plugins(config, monkeypatch, writer):
    from blackbox_memory.runtime import Runtime

    settings = yaml.safe_load(config.read_text())
    settings["profiles"]["default"]["processor"] = "custom_parser"
    config.write_text(yaml.safe_dump(settings))
    monkeypatch.setattr(
        "blackbox_memory.runtime.entry_points",
        lambda **kw: pytest.fail("parser discovery"),
    )
    with pytest.raises(ValueError, match="processor"):
        Runtime(config, load_processors=writer)


@pytest.mark.parametrize(
    "processor,ontology", [("rdf", "office.yaml"), ("attributes", "events.yaml")]
)
def test_processors_require_matching_ontology(config, processor, ontology):
    from blackbox_memory import rdf_processor
    from blackbox_memory.runtime import Runtime

    settings = yaml.safe_load(config.read_text())
    if ontology == "events.yaml":
        ontology = str(Path(rdf_processor.__file__).with_name(ontology))
    settings["profiles"]["default"].update(processor=processor, ontology=ontology)
    config.write_text(yaml.safe_dump(settings))
    with pytest.raises(ValueError, match="incompatible"):
        Runtime(config, load_processors=False)


def test_external_embedding_entry_point(config, tmp_path, monkeypatch):
    # Discover real Python distribution entry points without publishing a wheel.
    metadata = tmp_path / "seating-1.0.dist-info"
    metadata.mkdir()
    (metadata / "METADATA").write_text("Name: seating\nVersion: 1.0\n")
    (metadata / "entry_points.txt").write_text("""
[blackbox.memory_embeddings]
tiny = seating:Vector
""")
    (tmp_path / "seating.py").write_text("""
class Vector:
    space='demo_v1'
    def embed(self,text,*,query=False):
        return [1.0,0.0]
""")
    monkeypatch.syspath_prepend(str(tmp_path))
    settings = yaml.safe_load(config.read_text())
    settings["embeddings"] = {"provider": "tiny"}
    config.write_text(yaml.safe_dump(settings))
    with gateway(config, lambda req: httpx.Response(200, json={})) as client:
        client.post("/v1/logs", headers=WRITE, json=message()).raise_for_status()
        default = client.app.state.runtime.profiles["default"]
        assert default.step()
        assert default.index()
        assert not default.index()

        def lookup(profile, user="u"):
            return (
                client.post(
                    "/v1/memory/recall",
                    headers=READ,
                    json={"user_id": user, "profile": profile, "query": "A4"},
                )
                .raise_for_status()
                .json()["items"]
            )

        assert lookup("default", "other") == []
        assert lookup("default")[0]["value"] == "A4"
        assert lookup("default")[0]["distance"] == pytest.approx(0.0)
        assert lookup("simple")[0]["id"] == "event1"


def test_baggage_and_server_authorization(config, monkeypatch):
    monkeypatch.setenv("BLACKBOX_UPSTREAM_TOKEN", "server")
    seen = []

    def upstream(req):
        seen.append(req)
        return httpx.Response(200, json={"success": True, "ingested_count": 1})

    with gateway(config, upstream) as client:
        body = {"resourceSpans": [{"scopeSpans": [{"spans": [{"name": "unmarked"}]}]}]}
        client.post(
            "/v1/traces",
            json=body,
            headers=[
                *WRITE.items(),
                ("baggage", "a=1"),
                ("baggage", "b=2"),
                ("x-workspace", "wrong"),
            ],
        ).raise_for_status()
        assert seen[0].headers.get_list("baggage") == ["a=1", "b=2"]
        assert seen[0].headers["authorization"] == "Bearer server"
        assert "x-workspace" not in seen[0].headers
        assert (
            client.get("/v1/sessions/chat/messages?user_id=u", headers=READ).json()[
                "commit"
            ]
            == 0
        )


def test_event_recall_uses_same_accepted_sources_as_gateway(config):
    from blackbox_memory import rdf_processor
    from blackbox_memory.ontology import Claim

    settings = yaml.safe_load(config.read_text())
    schema = Path(rdf_processor.__file__).with_name("events.yaml")
    settings["profiles"]["default"] = dict(
        ontology=str(schema), processor="rdf", version="events"
    )
    config.write_text(yaml.safe_dump(settings))
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        profile = client.app.state.runtime.profiles["default"]
        text = "I compete in squash."

        def extract(source, schema, instructions):
            if schema is rdf_processor.RecallPlan:
                return rdf_processor.RecallPlan(mode="count", kind="competition")
            return rdf_processor.Claims(
                claims=[Claim(kind="competition", quote=text, name="squash")]
            )

        profile.writer.extract = extract
        assert (
            client.post("/v1/logs", headers=WRITE, json=message(text)).status_code
            == 200
        )
        assert profile.step()
        body = {"user_id": "u", "query": "How many competitive sports?"}
        data = client.post("/v1/memory/recall", headers=READ, json=body).json()
        assert data["calculation"]["sources"] == ["event1"]
        assert "squash" in data["calculation"]["text"]
        assert (
            client.post(
                "/v1/memory/recall", headers=READ, json={**body, "plan": {}}
            ).status_code
            == 422
        )


def test_event_planner_waits_for_build_promotion(config):
    from blackbox_memory import rdf_processor

    settings = yaml.safe_load(config.read_text())
    directory = Path(rdf_processor.__file__).parent

    def configure(schema):
        settings["profiles"]["default"] = dict(
            ontology=str(directory / schema), processor="rdf", version="1"
        )
        config.write_text(yaml.safe_dump(settings))

    configure("messages.yaml")
    with gateway(config, lambda _: httpx.Response(200, json={})):
        pass
    configure("events.yaml")
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        rt = client.app.state.runtime
        profile = rt.profiles["default"]
        queries = []

        def plan(query):
            queries.append(query)
            return rdf_processor.RecallPlan()

        profile.writer.plan = plan

        def read():
            return client.post(
                "/v1/memory/recall",
                headers=READ,
                json={"user_id": "u", "query": "my history"},
            )

        assert read().status_code == 200
        assert queries == []
        rt.store.activate(profile.build)
        assert read().status_code == 200 and queries == ["my history"]


def test_recommendations_respect_visibility_budget_and_leave_records_unchanged(config):
    from blackbox_memory import rdf_processor
    from blackbox_memory.reasoning import Citation, RecallPlan, Suggestion

    settings = yaml.safe_load(config.read_text())
    settings["profiles"]["default"] = dict(
        ontology=str(Path(rdf_processor.__file__).with_name("events.yaml")),
        processor="rdf",
        version="events",
    )
    config.write_text(yaml.safe_dump(settings))
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        profile = client.app.state.runtime.profiles["default"]
        text = "I like quiet rooms."

        def extract(observation, schema, instructions):
            if schema is RecallPlan:
                return RecallPlan(intent="recommendation", focus="user")
            if schema is Suggestion:
                assert text in observation
                return Suggestion(
                    citations=[Citation(index=0, quote=text)],
                    suggestion="Consider a courtyard room.",
                )
            return rdf_processor.Claims(claims=[])

        profile.writer.extract = extract
        payload = message(text)
        payload["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["timeUnixNano"] = (
            "1000000000"
        )
        assert client.post("/v1/logs", headers=WRITE, json=payload).status_code == 200
        assert profile.step()

        def recall(**options):
            body = {
                "user_id": "u",
                "query": "What kind of room should I choose?",
                **options,
            }
            res = client.post("/v1/memory/recall", headers=READ, json=body)
            assert res.status_code == 200
            return res.json()

        result = recall(as_of=1000000000)
        assert (
            "courtyard" in result["answer"] and "suggestion" in result["answer"].lower()
        )
        assert text in result["answer"]
        (item,) = result["items"]
        assert "courtyard" not in item["content"] and item["evidence"] == ["event1"]
        assert "answer" not in recall(max_tokens=len(item["content"].encode()))
        assert "answer" not in recall(as_of=999999999)
        assert "answer" not in recall(user_id="other")
        assert "answer" not in recall(known_at=0)
        assert (
            "courtyard"
            not in client.get("/v1/records/event1?user_id=u", headers=READ).text
        )


def test_recall_keeps_the_selected_profile_and_provider_errors_local(
    config, monkeypatch
):
    from blackbox_memory import rdf_processor

    settings = yaml.safe_load(config.read_text())
    settings["profiles"]["personal"] = {
        "processor": "rdf",
        "version": "1",
        "ontology": str(Path(rdf_processor.__file__).with_name("events.yaml")),
    }
    config.write_text(yaml.safe_dump(settings))

    def unavailable(*args, **kwargs):
        raise RuntimeError("private provider detail")

    monkeypatch.setattr(rdf_processor.RDFProcessor, "plan", unavailable)
    with gateway(config, lambda _: httpx.Response(200, json={})) as client:
        client.post("/v1/logs", headers=WRITE, json=message()).raise_for_status()
        assert client.app.state.runtime.profiles["default"].step()

        def read(profile, query="A4"):
            return client.post(
                "/v1/memory/recall",
                headers=READ,
                json={"user_id": "u", "profile": profile, "query": query},
            )

        assert read("default").json()["items"][0]["value"] == "A4"
        assert read("simple").json()["items"][0]["id"] == "event1"
        assert read("absent").status_code == 404
        response = read("personal")
        assert response.status_code == 503
        assert response.json() == {"detail": "query planning unavailable"}
        assert read("personal", " ").status_code == 200
