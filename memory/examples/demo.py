"""Send synthetic OTLP logs and verify cross-session recall. Run against a demo workspace."""

import argparse
import os
import time
from uuid import uuid4

import httpx

from blackbox_memory.client import Client


def submit(client, actor, session, text, code, explicit):
    event = uuid4().hex
    fields = {"user.id": actor, "sp.session.id": session, "sp.event.id": event}
    if explicit:
        fields["sp.airport"] = code
    record = {
        "timeUnixNano": str(time.time_ns()),
        "eventName": "message.accepted",
        "body": {"stringValue": text},
        "attributes": [
            {"key": name, "value": {"stringValue": value} if value is not None else {}}
            for name, value in fields.items()
        ],
    }
    client.post(
        "/v1/logs", json={"resourceLogs": [{"scopeLogs": [{"logRecords": [record]}]}]}
    ).raise_for_status()
    return event


def wait_for_recall(bb, actor, commit):
    deadline = time.monotonic() + 120
    while True:
        try:
            return bb.recall(actor, min_commit=commit)["items"]
        except httpx.HTTPStatusError as exc:
            if (
                exc.response.status_code != 503
                or exc.response.json().get("error") != "not_ready"
                or time.monotonic() >= deadline
            ):
                raise
            time.sleep(0.5)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--attributes",
        action="store_true",
        help="send structured hints for attributes.yaml",
    )
    args = parser.parse_args()
    actor = "traveler-" + uuid4().hex
    url = os.environ["BLACKBOX_MEMORY_URL"]
    write = os.environ["BLACKBOX_MEMORY_INGEST_TOKEN"]
    with (
        Client(url, os.environ["BLACKBOX_MEMORY_READ_TOKEN"]) as bb,
        httpx.Client(
            base_url=url, headers={"Authorization": f"Bearer {write}"}, timeout=40
        ) as otlp,
    ):
        for visit, text, expected in [
            ("first", "I usually fly from SEA.", "SEA"),
            ("next", "Change my usual departure airport to PDX.", "PDX"),
            (
                "next",
                "Forget my departure airport. I no longer have a preference.",
                None,
            ),
        ]:
            event = submit(
                otlp, actor, actor + "-" + visit, text, expected, args.attributes
            )
            commit = bb.get(event, actor)["commit"]
            hits = wait_for_recall(bb, actor, commit)
            values = [r["value"] for r in hits]
            print(text, values, flush=True)
            assert values == ([expected] if expected else [])
            if hits:
                evidence = bb.get(
                    hits[0]["id"], actor, include=["evidence", "derivation"]
                )
                assert evidence["sources"][0]["event_id"] == event


if __name__ == "__main__":
    main()
