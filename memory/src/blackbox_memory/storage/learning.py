"""Read observations and record explicit lessons in one host-bound scope."""

from types import SimpleNamespace

import sqlalchemy as sa
from sqlalchemy import select

from ..errors import Invalid, NotReady
from ..experience import Experience, properties
from ..learning import LearningQuery, consolidate
from ..ontology.definitions import digest
from .schema import events, lessons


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
    p = lessons.c
    rows = (
        db.execute(
            select(lessons)
            .where(p.workspace == workspace, p.scope == scope, p.cutoff <= cutoff)
            .order_by(p.cutoff.desc(), p.id)
        )
        .mappings()
        .all()
    )
    retired = {row.parent for row in rows}
    return [row for row in rows if row.id not in retired and row.plan["all_of"]]


def recall_learning(db, workspace, actor, task, request, cutoff, as_of, limit):
    rows = observations(db, workspace, actor, task, request, cutoff, as_of)
    if request.projection is not None:
        return consolidate(workspace, actor, task, request, rows, limit)
    graph = Experience(workspace, rows)
    scope = scope_key(workspace, actor, task, request)
    return graph.recall(
        scope, request.inputs, plans(db, workspace, scope, cutoff), limit, request.graph
    )


class LearningTools:
    def __init__(self, store, user_id, workflow, version, task_id=""):
        if not user_id:
            raise Invalid("missing actor")
        self.store = store
        self.actor = user_id
        self.task = task_id
        self.query = LearningQuery(workflow=workflow, version=version, inputs={})
        self.scope = scope_key(store.workspace, user_id, task_id, self.query)

    def _graph(self, db, cutoff):
        workspace = self.store.workspace
        return Experience(
            workspace,
            observations(db, workspace, self.actor, self.task, self.query, cutoff),
        )

    def _read(self):
        with self.store._snapshot() as db:
            cutoff = self.store._cursor(db)
            return cutoff, self._graph(db, cutoff)

    @staticmethod
    def _source(graph, record_id):
        item = graph.examples.get(graph.node(record_id))
        if not item:
            raise Invalid("unknown source")
        return item

    def recall(
        self, inputs: dict, projection: dict[str, str] | None = None, limit: int = 3
    ) -> dict:
        """Read comparable episodes and matching tentative lessons. Optional projection maps field names to value or present. Omit to rank by shared properties. Limit 1-10."""
        if not 1 <= limit <= 10:
            raise Invalid("invalid limit")
        query = LearningQuery(
            workflow=self.query.workflow,
            version=self.query.version,
            inputs=inputs,
            projection=projection,
        )
        with self.store._snapshot() as db:
            cutoff = self.store._cursor(db)
            graph = self._graph(db, cutoff)
            candidates = plans(db, graph.workspace, self.scope, cutoff)
        key = query.key(inputs) if projection else None
        if projection and key is None:
            raise Invalid("missing projection field")
        current = {graph.property_node(k, v) for k, v in properties(inputs)}
        episodes = {}
        ranks = {}
        for row in graph.examples.values():
            if projection and query.key(row.data.inputs) != key:
                continue
            group = (row.session, row.fingerprint)
            episode = episodes.setdefault(
                group, dict(episode=row.session, inputs=row.data.inputs, attempts=[])
            )
            episode["attempts"].append(
                dict(id=row.id, action=row.data.action, accepted=row.data.accepted)
            )
            overlap = (
                0
                if projection
                else len(current.intersection(graph.choices(row).values()))
            )
            ranks[group] = (overlap, row.position)
        ranked = sorted(episodes, key=ranks.get, reverse=True)
        page = graph.recall(self.scope, inputs, candidates, limit, False)
        return dict(
            cutoff=cutoff,
            observations=[episodes[k] for k in ranked[:limit]],
            lessons=[
                dict(lesson_id=i["lesson_id"], note=i["note"], **i["summary"])
                for i in page["items"]
            ],
            more=len(ranked) > limit or page["truncated"],
        )

    def get(self, record_id: str) -> dict:
        """Inspect an observed attempt by its source ID and list valid properties."""
        cutoff, graph = self._read()
        row = self._source(graph, record_id)
        return dict(
            cutoff=cutoff,
            episode=row.session,
            **row.card(),
            properties=sorted(graph.choices(row)),
        )

    def explore(self, record_id: str, property: str) -> dict:
        """Follow value:FIELD or present:FIELD and the action to contrasting outcomes in other episodes."""
        cutoff, graph = self._read()
        row = self._source(graph, record_id)
        prop = graph.choices(row).get(property)
        if prop is None:
            raise Invalid("unknown property")
        return dict(cutoff=cutoff, neighbors=list(graph.neighbors(row, prop)))

    def _proposal(
        self, graph, record_id, conditions, cutoff, summary, evidence, parent=""
    ):
        row = self._source(graph, record_id)
        if not conditions or not set(conditions) <= graph.choices(row).keys():
            raise Invalid("choose observed properties")
        if len({key.split(":", 1)[1] for key in conditions}) != len(conditions):
            raise Invalid("choose each field once")
        for source in evidence:
            self._source(graph, source)
        plan = dict(
            all_of=sorted(conditions),
            summary=summary,
            explored=sorted({record_id, *evidence}),
        )
        return dict(seed=record_id, cutoff=cutoff, plan=plan, parent=parent)

    def validate(self, record_id: str, conditions: list[str]) -> dict:
        """Preview a lesson without writing. Use value:FIELD or present:FIELD once per field. Earlier matches are training evidence."""
        cutoff, graph = self._read()
        row = self._source(graph, record_id)
        preview = SimpleNamespace(
            id="preview", **self._proposal(graph, record_id, conditions, cutoff, "", [])
        )
        item = graph.recall(self.scope, row.data.inputs, [preview], 1, False)["items"][
            0
        ]
        return dict(
            cutoff=cutoff,
            **item["summary"],
            matches=item["evidence"],
            conflicts=item["counterexamples"],
        )

    def remember(
        self,
        record_id: str,
        conditions: list[str],
        summary: str,
        cutoff: int,
        evidence: list[str] | None = None,
    ) -> dict:
        """Save a tentative lesson at the validated cutoff. Cite source IDs in evidence. The observed action and outcome are fixed."""
        if not conditions:
            raise Invalid("missing conditions")
        return self._write(record_id, conditions, summary, cutoff, evidence or [], "")

    def revise(
        self,
        lesson_id: str,
        cutoff: int,
        conditions: list[str],
        summary: str,
        evidence: list[str] | None = None,
    ) -> dict:
        """Replace a lesson's conditions on its original source, or retire with [] and a reason. Include all supporting IDs again."""
        if not lesson_id:
            raise Invalid("missing lesson")
        return self._write("", conditions, summary, cutoff, evidence or [], lesson_id)

    def _write(self, source, conditions, summary, cutoff, evidence, parent):
        if not summary.strip() or len(summary) > 1000:
            raise Invalid("supply a short summary")
        with self.store.engine.begin() as db:
            if self.store._cursor(db, lock=True) != cutoff:
                raise NotReady("journal changed, refresh evidence")
            graph = self._graph(db, cutoff)
            p = lessons.c
            scope = (p.workspace == graph.workspace, p.scope == self.scope)
            if parent:
                source = db.scalar(select(p.seed).where(*scope, p.id == parent))
                if not source:
                    raise Invalid("unknown lesson")
            if conditions:
                data = self._proposal(
                    graph, source, conditions, cutoff, summary, evidence, parent
                )
            else:
                data = dict(
                    seed=source,
                    cutoff=cutoff,
                    plan=dict(all_of=[], explored=[], summary=summary),
                    parent=parent,
                )
            identity = digest([self.scope, data])
            if parent:
                child = db.scalar(select(p.id).where(*scope, p.parent == parent))
                if child and child != identity:
                    raise NotReady("lesson has been revised")
                if not child and parent not in {
                    row.id for row in plans(db, graph.workspace, self.scope, cutoff)
                }:
                    raise Invalid("retired lesson")
            self.store._ensure(db, lessons, scope=self.scope, id=identity, **data)
            return dict(lesson_id=identity, retired=not conditions)
