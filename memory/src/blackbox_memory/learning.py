"""Replay independent execution outcomes as a scoped, source-backed learning graph."""

from collections import defaultdict
from dataclasses import dataclass
from typing import Literal

from pydantic import ConfigDict, Field, JsonValue, ValidationError
from rdflib import RDF, Graph
from rdflib import Literal as Value

from .errors import Invalid
from .ontology.definitions import Closed, digest
from .ontology.rdf import PROV, S, iri


class Context(Closed):
    model_config = ConfigDict(allow_inf_nan=False)
    workflow: str = Field(min_length=1)
    version: str = Field(min_length=1)
    inputs: dict[str, JsonValue]


class Feedback(Context):
    action: str = Field(min_length=1)
    accepted: bool


class LearningQuery(Context):
    projection: dict[str, Literal["value", "present"]] | None = Field(
        default=None, min_length=1
    )
    graph: bool = False

    def key(self, inputs):
        values = {}
        for name, operation in self.projection.items():
            if operation == "value":
                if name not in inputs:
                    return None
                values[name] = inputs[name]
            else:
                values[name] = inputs.get(name) not in (None, "", [], {})
        return digest([self.workflow, self.version, self.projection, values])


def observation(*, user_id, event_id, session_id, timestamp_ns, task_id="", **fields):
    """Normalize a trusted result. Use the same session for retries of one action."""
    if not session_id:
        raise Invalid("missing execution episode")
    feedback = Feedback.model_validate(fields)
    return dict(
        user_id=user_id,
        event_id=event_id,
        session_id=session_id,
        task_id=task_id,
        timestamp_ns=timestamp_ns,
        signal="log",
        trace_id="",
        span_id="",
        event_type="action.observed",
        ref="",
        content="",
        attributes={"feedback": feedback.model_dump()},
    )


@dataclass(frozen=True)
class Attempt:
    event_id: str
    session: str
    position: int
    inputs: str
    accepted: bool
    fingerprint: str
    fields: tuple[str, ...]


def _fields(projection, inputs):
    yield "action"
    yield "accepted"
    for name in projection:
        if name in inputs:
            yield "inputs/" + name.replace("~", "~0").replace("/", "~1")
        else:
            yield "inputs"


def _summary(scope, action, attempts):
    """Predict before observing. A later contradiction starts a fresh hypothesis."""
    sessions = set()
    records = set()
    tests = {method: dict(tested=0, correct=0) for method in ("recent", "majority")}
    confirmations = 0
    balance = 0
    last = None
    checks = []
    for attempt in attempts:
        independent = attempt.session not in sessions and attempt.inputs not in records
        if last is not None and independent:
            predictions = {"recent": last.accepted}
            if balance:
                predictions["majority"] = balance > 0
            for name, prediction in predictions.items():
                tests[name]["tested"] += 1
                tests[name]["correct"] += int(prediction == attempt.accepted)
            checks.append((last, attempt))
        if last is None or last.accepted != attempt.accepted:
            confirmations = 0
        elif independent:
            confirmations += 1
        if independent:
            balance += 1 if attempt.accepted else -1
        sessions.add(attempt.session)
        records.add(attempt.inputs)
        last = attempt
    opposite = [r.event_id for r in attempts if r.accepted != last.accepted]
    revision = digest([scope, action, [(r.event_id, r.fingerprint) for r in attempts]])
    summary = dict(
        action=action,
        last_outcome="accepted" if last.accepted else "rejected",
        last_episode=last.session,
        source=last.event_id,
        state="corroborated" if confirmations else "hypothesis",
        confirmations=confirmations,
        counterexamples=len(opposite),
    )
    return dict(
        id=last.event_id,
        revision=revision,
        summary=summary,
        tests=tests,
        counterexamples=opposite,
        evidence=[r.event_id for r in attempts],
    ), checks


def _describe(graph, workspace, scope, item, attempts, checks):
    claim = iri(workspace, "lesson", item["revision"])
    graph.add((claim, RDF.type, S.Claim))
    graph.add((claim, S.category, Value(scope)))
    graph.add((claim, S.name, Value(item["summary"]["action"])))
    graph.add((claim, S.creativeWorkStatus, Value(item["summary"]["state"])))
    graph.add((claim, S.text, Value(item["summary"]["last_outcome"])))
    run = iri(workspace, "replay", item["revision"])
    graph.add((run, RDF.type, PROV.Activity))
    graph.add((claim, PROV.wasGeneratedBy, run))
    for row in attempts:
        event = iri(workspace, "event", row.event_id)
        action = iri(workspace, "attempt", row.event_id)
        graph.add((action, RDF.type, S.Action))
        graph.add((action, S.name, Value(item["summary"]["action"])))
        status = S.CompletedActionStatus if row.accepted else S.FailedActionStatus
        graph.add((action, S.actionStatus, status))
        graph.add((action, PROV.wasDerivedFrom, event))
        graph.add((event, RDF.type, PROV.Entity))
        graph.add((event, S.identifier, Value(row.event_id)))
        for field in row.fields:
            path = "/attributes/feedback/" + field
            source = iri(workspace, "field", row.event_id, path)
            graph.add((source, RDF.type, S.PropertyValue))
            graph.add((source, S.propertyID, Value(path)))
            graph.add((source, PROV.wasDerivedFrom, event))
            graph.add((action, PROV.wasDerivedFrom, source))
        graph.add((claim, PROV.wasDerivedFrom, event))
        graph.add((claim, S.about, action))
        graph.add((run, PROV.used, event))
    for previous, current in checks:
        check = iri(workspace, "test", scope, previous.event_id, current.event_id)
        graph.add((check, RDF.type, PROV.Activity))
        graph.add((check, PROV.used, iri(workspace, "attempt", previous.event_id)))
        graph.add((check, PROV.used, iri(workspace, "attempt", current.event_id)))
        graph.add(
            (
                check,
                S.description,
                Value(
                    "confirmed"
                    if previous.accepted == current.accepted
                    else "contradicted"
                ),
            )
        )
        graph.add((run, PROV.wasInformedBy, check))


def consolidate(workspace, actor, task, query, events, limit):
    """No model, evaluator, source text or previous summary can add a vote."""
    key = query.key(query.inputs)
    if key is None:
        raise Invalid("missing exact projection field")
    scope = digest([workspace, actor, task, key])
    groups = defaultdict(list)
    for row in events:
        try:
            data = Feedback.model_validate(row.payload["attributes"]["feedback"])
        except (ValidationError, KeyError, TypeError) as exc:
            raise Invalid("invalid action feedback") from exc
        if (data.workflow, data.version) != (
            query.workflow,
            query.version,
        ) or query.key(data.inputs) != key:
            continue
        if not row.session:
            raise Invalid("missing execution episode")
        fields = tuple(_fields(query.projection, data.inputs)) if query.graph else ()
        groups[data.action].append(
            Attempt(
                row.event_id,
                row.session,
                row.position,
                digest(data.inputs),
                data.accepted,
                row.digest,
                fields,
            )
        )
    ordered = sorted(groups.items(), key=lambda pair: -pair[1][-1].position)
    graph = Graph() if query.graph else None
    items = []
    for action, attempts in ordered[:limit]:
        item, checks = _summary(scope, action, attempts)
        if graph is not None:
            _describe(graph, workspace, scope, item, attempts, checks)
        items.append(item)
    page = dict(scope=scope, items=items, truncated=len(ordered) > limit)
    if graph is not None:
        page["graph"] = graph.serialize(format="turtle")
    return page
