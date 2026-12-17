"""Opt in with BLACKBOX_BIN. Vertex processing and retrieval are separately opt-in."""

import math
import os
import signal
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
import yaml

from blackbox_memory.client import Client

pytestmark = pytest.mark.skipif(
    not os.getenv("BLACKBOX_BIN"), reason="requires a local Blackbox binary"
)
READ = {"Authorization": "Bearer synthetic-reader"}
INGEST = {"Authorization": "Bearer synthetic-writer"}
USER = "synthetic-traveler"
LANGMEM = os.getenv("BLACKBOX_LIVE_LANGMEM") == "1"
EMBEDDINGS = os.getenv("BLACKBOX_LIVE_EMBEDDINGS") == "1"


@contextmanager
def blackbox(root):
    """Keep the CLI profile, warehouse and sockets private to this test."""
    with socket.socket() as ui, socket.socket() as otlp:
        ui.bind(("127.0.0.1", 0))
        otlp.bind(("127.0.0.1", 0))
        ports = [ui.getsockname()[1], otlp.getsockname()[1]]
    args = [
        Path(os.environ["BLACKBOX_BIN"]).resolve(strict=True),
        "up",
        "--data-dir",
        root / "lake",
        "--host",
        "127.0.0.1",
        "--port",
        str(ports[0]),
        "--otlp-http-port",
        str(ports[1]),
        "--otlp-grpc-port",
        "0",
    ]
    env = {"HOME": str(root), "PATH": os.environ["PATH"], "RUST_LOG": "warn"}
    with serving(root, args, ports, "blackbox.log", env):
        yield (f"http://127.0.0.1:{ports[0]}", f"http://127.0.0.1:{ports[1]}")


@contextmanager
def gateway(config):
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        port = server.getsockname()[1]
    args = [
        sys.executable,
        "-m",
        "blackbox_memory.service",
        config,
        "--port",
        str(port),
    ]
    with (
        serving(config.parent, args, [port], "gateway.log", None),
        httpx.Client(
            base_url=f"http://127.0.0.1:{port}", timeout=60, trust_env=False
        ) as client,
    ):
        yield client


@contextmanager
def serving(root, args, ports, filename, env):
    log = root / filename
    with log.open("wb") as output:
        child = subprocess.Popen(
            args,
            cwd=root,
            stdout=output,
            stderr=subprocess.STDOUT,
            env=env,
        )
    try:
        deadline = time.monotonic() + 30
        while child.poll() is None and time.monotonic() < deadline:
            try:
                for port in ports:
                    socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.2)
        else:
            pytest.fail(filename + " startup failed: " + log.read_text()[-1500:])
        yield
    finally:
        if child.poll() is None:
            child.send_signal(signal.SIGINT)
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def configuration(root, upstream, langmem, embeddings, database):
    ontology = root / "travel.yaml"
    ontology.write_text("""
name: travel
version: '1'
entities:
  Person: {key: [id], properties: {id: string}}
  Airport: {key: [iata], properties: {iata: string}}
relations:
  departure_airport:
    from: Person
    to: Airport
    description: Usual departure airport, uppercase IATA code
""")
    profile = {
        "ontology": str(ontology),
        "version": "1",
        "processor": "langmem" if langmem else "attributes",
        "options": {} if langmem else {"fields": {"departure_airport": "sp.airport"}},
    }
    config = {
        "workspace": uuid4().hex,
        "database": database or f"sqlite:///{root / 'memory.db'}",
        "upstream": upstream,
        "profiles": {"default": profile},
    }
    if embeddings:
        config["embeddings"] = {"provider": "vertex", "options": {}}
    path = root / "config.yaml"
    path.write_text(yaml.safe_dump(config))
    return path


def submit(client, session, event_id, text, airport, langmem):
    attrs = {
        "session.id": session,
        "user.id": USER,
        "sp.event.id": event_id,
        "sp.event.type": "message.accepted",
        "sp.event.content": text,
    }
    if not langmem:
        attrs["sp.airport"] = airport
    now = time.time_ns()
    span = {
        "traceId": uuid4().hex,
        "spanId": uuid4().hex[:16],
        "name": "chat.message",
        "startTimeUnixNano": str(now - 1_000_000),
        "endTimeUnixNano": str(now),
        "attributes": [
            {"key": k, "value": {"stringValue": v} if v is not None else {}}
            for k, v in attrs.items()
        ],
    }
    resource = {
        "attributes": [{"key": "service.name", "value": {"stringValue": "test-agent"}}]
    }
    body = {
        "resourceSpans": [{"resource": resource, "scopeSpans": [{"spans": [span]}]}]
    }
    response = client.post("/v1/traces", headers=INGEST, json=body)
    assert response.status_code == 200, response.text
    # The first read must succeed before waiting for any worker or index.
    page = client.get(
        f"/v1/sessions/{session}/messages", headers=READ, params={"user_id": USER}
    )
    history = page.raise_for_status().json()
    latest = history["items"][-1]
    assert (latest["id"], latest["content"]) == (event_id, text)
    return history["commit"], span


def recall(client, commit, query=""):
    deadline = time.monotonic() + 90
    while True:
        response = client.post(
            "/v1/memory/recall",
            headers=READ,
            json={"user_id": USER, "min_commit": commit, "query": query},
        )
        if response.status_code == 503:
            assert response.json().get("error") == "not_ready", response.text
        else:
            result = response.raise_for_status().json()
            if not query or any(
                hit.get("distance") is not None for hit in result["items"]
            ):
                assert result["indexed_through"] >= commit
                return result["items"]
        assert time.monotonic() < deadline, response.text
        time.sleep(1 if query else 0.5)


def upstream_source(ui, session, span):
    now = datetime.now(UTC)
    request = {
        "sessionId": session,
        "limit": 10,
        "timeRange": {
            "from": (now - timedelta(minutes=10)).isoformat(),
            "to": (now + timedelta(minutes=1)).isoformat(),
        },
    }
    with httpx.Client(base_url=ui, trust_env=False, timeout=30) as client:
        result = (
            client.post("/v1/sessions/details", json=request).raise_for_status().json()
        )
    (source,) = [row for row in result["spans"] if row["span_id"] == span["spanId"]]
    assert source["trace_id"] == span["traceId"]
    return source["attributes"]


@pytest.mark.parametrize(
    ("langmem", "embeddings"),
    [pytest.param(False, False, id="attributes")]
    + (
        [pytest.param(LANGMEM, EMBEDDINGS, id="vertex")]
        if LANGMEM or EMBEDDINGS
        else []
    ),
)
@pytest.mark.parametrize(
    "engine",
    ["sqlite"] + (["postgres"] if os.environ.get("MEMORY_TEST_POSTGRES") else []),
)
def test_memory_restart_correction_withdrawal(
    tmp_path, monkeypatch, langmem, embeddings, engine
):
    database = os.environ["MEMORY_TEST_POSTGRES"] if engine == "postgres" else None

    monkeypatch.delenv("BLACKBOX_UPSTREAM_TOKEN", raising=False)
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "synthetic-reader")
    monkeypatch.setenv("BLACKBOX_MEMORY_INGEST_TOKEN", "synthetic-writer")
    with blackbox(tmp_path) as (ui, upstream):
        config = configuration(tmp_path, upstream, langmem, embeddings, database)
        with gateway(config) as client:
            first, _ = submit(
                client, "visit-1", "one", "I usually fly from SEA.", "SEA", langmem
            )
            (initial,) = recall(client, first)
            assert initial["value"] == "SEA"
        with gateway(config) as client:
            with Client(str(client.base_url), "synthetic-reader") as sdk:
                assert (
                    sdk.recall(USER, min_commit=first)["items"][0]["id"]
                    == initial["id"]
                )
                assert sdk.get("one", USER)["content"] == "I usually fly from SEA."
                assert sdk.history("visit-1", USER)["items"][0]["id"] == "one"
            text = "Change my usual departure airport to PDX."
            second, span = submit(client, "visit-2", "two", text, "PDX", langmem)
            (corrected,) = recall(client, second)
            assert corrected["value"] == "PDX"
            assert corrected["id"] != initial["id"]
            assert corrected["claim_id"] == initial["claim_id"]
            assert corrected["revision"] == initial["revision"] + 1
            if embeddings:
                (hit,) = recall(client, second, "Where should I fly from?")
                assert hit["id"] == corrected["id"] and math.isfinite(hit["distance"])
            third, _ = submit(
                client,
                "visit-2",
                "three",
                "Forget my departure airport. I no longer have a preference.",
                None,
                langmem,
            )
            assert recall(client, third) == []
            # Withdrawal changes current recall. The earlier correction remains inspectable.
            evidence = (
                client.get(
                    f"/v1/records/{corrected['id']}",
                    headers=READ,
                    params={"user_id": USER, "include": "evidence"},
                )
                .raise_for_status()
                .json()
            )
            (source,) = evidence["sources"]
            assert (source["event_id"], source["content"]) == ("two", text)
            assert (source["trace_id"], source["span_id"]) == (
                span["traceId"],
                span["spanId"],
            )
            original = upstream_source(ui, "visit-2", span)
            assert original["sp.event.id"] == source["event_id"]
            assert original["sp.event.content"] == text


@pytest.mark.skipif(not LANGMEM, reason="requires live Vertex extraction")
@pytest.mark.parametrize(
    "engine",
    ["sqlite"] + (["postgres"] if os.environ.get("MEMORY_TEST_POSTGRES") else []),
)
def test_live_rdf_alternative_after_restart(tmp_path, monkeypatch, engine):
    monkeypatch.setenv("BLACKBOX_MEMORY_READ_TOKEN", "synthetic-reader")
    monkeypatch.setenv("BLACKBOX_MEMORY_INGEST_TOKEN", "synthetic-writer")
    monkeypatch.delenv("BLACKBOX_UPSTREAM_TOKEN", raising=False)
    with blackbox(tmp_path) as (ui, upstream):
        examples = Path(__file__).parents[1] / "examples"
        config = yaml.safe_load((examples / "rdf.yaml").read_text())
        config["workspace"] = uuid4().hex
        config["upstream"] = upstream
        config["database"] = (
            os.environ["MEMORY_TEST_POSTGRES"]
            if engine == "postgres"
            else f"sqlite:///{tmp_path / 'rdf.db'}"
        )
        config["profiles"]["default"]["ontology"] = str(examples / "requests.yaml")
        path = tmp_path / "config.yaml"
        path.write_text(yaml.safe_dump(config))
        with gateway(path) as client:
            pos, _ = submit(
                client, "first", "one", "I prefer flights from SEA.", "SEA", True
            )
            assert [r["value"] for r in recall(client, pos)] == ["SEA"]
        with gateway(path) as client:
            pos, span = submit(
                client,
                "second",
                "two",
                "PDX also works for departures. Keep SEA as an option.",
                "PDX",
                True,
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
