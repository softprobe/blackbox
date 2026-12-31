"""Run explicitly with pytest tests/live_rdf.py. These tests call Vertex AI."""

import os
from uuid import uuid4

import pytest
import yaml
from test_live import EXAMPLES, USER, blackbox, gateway, recall, submit, upstream_source

from blackbox_memory.client import Client


@pytest.mark.parametrize(
    "engine",
    ["sqlite"] + (["postgres"] if os.environ.get("MEMORY_TEST_POSTGRES") else []),
)
def test_live_rdf_alternative_after_restart(tmp_path, monkeypatch, engine):
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "synthetic-reader")
    monkeypatch.setenv("BLACKBOX_MEMORY_INGEST_TOKEN", "synthetic-writer")
    monkeypatch.delenv("BLACKBOX_UPSTREAM_TOKEN", raising=False)
    with blackbox(tmp_path) as (ui, upstream):
        config = yaml.safe_load((EXAMPLES / "rdf.yaml").read_text())
        config["workspace"] = uuid4().hex
        config["upstream"] = upstream
        config["database"] = (
            os.environ["MEMORY_TEST_POSTGRES"]
            if engine == "postgres"
            else f"sqlite:///{tmp_path / 'rdf.db'}"
        )
        config["profiles"]["default"]["ontology"] = str(EXAMPLES / "requests.yaml")
        path = tmp_path / "config.yaml"
        path.write_text(yaml.safe_dump(config))
        with gateway(path) as client:
            pos, _ = submit(client, "first", "one", "I prefer flights from SEA.")
            assert [r["value"] for r in recall(client, pos)] == ["SEA"]
        with gateway(path) as client:
            pos, span = submit(
                client,
                "second",
                "two",
                "PDX also works for departures. Keep SEA as an option.",
            )
            items = recall(client, pos)
            assert {r["value"] for r in items} == {"SEA", "PDX"}
            hit = next(r for r in items if r["value"] == "PDX")
            with Client(str(client.base_url), "synthetic-reader") as sdk:
                data = sdk.get(hit["id"], USER, ["graph", "evidence"])
            assert data["graph_iri"] == hit["graph_iri"]
            assert "departureAirport" in data["graph"] and "PDX" in data["graph"]
            assert (
                data["sources"][0]["event_id"]
                == upstream_source(ui, "second", span)["sp.event.id"]
            )
        with gateway(path) as client:
            pos, _ = submit(
                client,
                "third",
                "three",
                "Replace my departure preferences. Only use PDX for departures from now on.",
            )
            assert [r["value"] for r in recall(client, pos)] == ["PDX"]
            pos, _ = submit(
                client,
                "third",
                "four",
                "Forget my departure airport. I no longer have a preference.",
            )
            assert recall(client, pos) == []
