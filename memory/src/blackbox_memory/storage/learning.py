"""Freeze authorized observations for induction. Never run the model inside a transaction."""

import sqlalchemy as sa
from sqlalchemy import select

from ..errors import Invalid, NotReady
from ..induction import Experience
from ..learning import LearningQuery, consolidate
from ..ontology.definitions import digest
from .schema import events, proposals


def observations(db, workspace, actor, task, request, cutoff, as_of=None):
    e = events.c
    feedback = e.payload["attributes"]["feedback"]
    stmt = select(events).where(
        e.workspace == workspace,
        e.actor == actor,
        e.task == task,
        e.kind == "action.observed",
        ~e.hidden,
        e.position <= cutoff,
        feedback["workflow"].as_string() == request.workflow,
        feedback["version"].as_string() == request.version,
    )
    if as_of is not None:
        stmt = stmt.where(
            sa.cast(e.payload["timestamp_ns"].as_string(), sa.BigInteger) <= as_of
        )
    return db.execute(stmt.order_by(e.position)).mappings()


def scope_key(workspace, actor, task, request):
    return digest([workspace, actor, task, request.workflow, request.version])


def plans(db, workspace, scope, cutoff):
    p = proposals.c
    return db.execute(
        select(proposals)
        .where(p.workspace == workspace, p.scope == scope, p.cutoff <= cutoff)
        .order_by(p.cutoff, p.seed)
    ).mappings()


def recall_learning(db, workspace, actor, task, request, cutoff, as_of, limit):
    rows = observations(db, workspace, actor, task, request, cutoff, as_of)
    if request.projection is not None:
        return consolidate(workspace, actor, task, request, rows, limit)
    graph = Experience(workspace, rows)
    scope = scope_key(workspace, actor, task, request)
    return graph.recall(
        scope, request.inputs, plans(db, workspace, scope, cutoff), limit, request.graph
    )


class Learning:
    def learn(self, user_id, *, workflow, version, model, generate, task_id=""):
        """Propose hypotheses for the latest committed episode. Trusted writers only."""
        if not model or not user_id:
            raise Invalid("missing model or user")
        query = LearningQuery(workflow=workflow, version=version, inputs={})
        scope = scope_key(self.workspace, user_id, task_id, query)
        with self._snapshot() as db:
            cutoff = self._cursor(db)
            graph = Experience(
                self.workspace,
                observations(db, self.workspace, user_id, task_id, query, cutoff),
            )
            seen = {p.seed for p in plans(db, self.workspace, scope, cutoff)}
        if not graph.examples:
            return []
        latest = next(reversed(graph.examples.values()))
        seeds = {
            r.data.action: r
            for r in graph.examples.values()
            if r.session == latest.session
        }
        batch = [
            dict(
                scope=scope,
                seed=r.id,
                cutoff=cutoff,
                model=model,
                plan=graph.propose(r, generate),
            )
            for r in seeds.values()
            if r.id not in seen
        ]
        if batch:
            with self.engine.begin() as db:
                if self._cursor(db, lock=True) != cutoff:
                    raise NotReady("journal changed during induction")
                for item in batch:
                    self._ensure(db, proposals, **item)
        return batch
