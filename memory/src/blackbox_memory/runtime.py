"""One journal, a checkpoint per profile build and optional derived vector indexes."""

import logging
import os
import threading
from importlib.metadata import entry_points
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl

from .errors import Conflict
from .ontology import load_ontology
from .ontology.definitions import Loader, digest
from .ontology.rdf import S, rdf_profile
from .storage import Store

logger = logging.getLogger(__name__)


class Spec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    options: dict[str, Any] = Field(default_factory=dict)


class Profile(Spec):
    ontology: str
    processor: Literal["rdf", "attributes"]
    version: str = Field(min_length=1)


class Embeddings(Spec):
    provider: str


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workspace: str
    upstream: HttpUrl
    database: str | None = None
    profiles: dict[str, Profile] = Field(default_factory=dict)
    embeddings: Embeddings | None = None

    @classmethod
    def read(cls, path):
        try:
            settings = cls.model_validate(yaml.load(path.read_text(), Loader=Loader))
        except yaml.YAMLError as exc:
            raise ValueError("invalid gateway YAML") from exc
        if settings.profiles and "default" not in settings.profiles:
            raise ValueError("missing default profile")
        if "simple" in settings.profiles:
            raise ValueError("simple is reserved for source text")
        if (
            settings.upstream.query
            or settings.upstream.fragment
            or settings.upstream.username
            or settings.upstream.password
        ):
            raise ValueError("use an upstream base URL without credentials or query")
        return settings


class Attributes:
    """Map explicit typed OTLP attributes to relations. An explicit unset withdraws."""

    def __init__(self, *, fields: dict[str, str], event_types=("message.accepted",)):
        self.fields = fields
        self.types = set(event_types)

    def process(self, event, existing, ontology):
        if event["event_type"] not in self.types:
            return []
        attrs = event["attributes"]
        result = []
        for pred, field in self.fields.items():
            if field in attrs:
                if attrs[field] is None:
                    result.append({"op": "withdraw", "predicate": pred})
                else:
                    result.append(
                        {"op": "set", "predicate": pred, "value": attrs[field]}
                    )
        return result


def embedder(name):
    if name == "vertex":
        from .embeddings import VertexEmbeddings

        return VertexEmbeddings
    matches = list(entry_points(group="blackbox.memory_embeddings", name=name))
    if len(matches) != 1:
        raise ValueError(f"missing or ambiguous embeddings plugin {name}")
    return matches[0].load()


class InferenceError(RuntimeError):
    """A model call failed before or after the storage read."""


class InstalledProfile:
    """One build and the operations bound to its ontology."""

    def __init__(
        self,
        store,
        name,
        ontology,
        *,
        pipeline,
        options,
        embeddings=None,
        load_processors=True,
    ):
        self.store = store
        self.name = name
        self.embeddings = embeddings
        plans = ontology.get("root") == str(S.Claim)
        processor = None
        if not rdf_profile(ontology):
            fields = options.get("fields")
            if not fields or set(fields) - ontology["relations"].keys():
                raise ValueError("fields must reference ontology predicates")
            if load_processors:
                processor = Attributes(**options)
        elif load_processors or plans:
            from .rdf_processor import RDFProcessor

            processor = RDFProcessor(ontology=ontology, **options)
        self.writer = processor if load_processors else None
        self.planner = processor if plans else None
        self.build = store.install(ontology, profile=name, pipeline=pipeline)

    def step(self):
        return self.store.process_one(self.build, self.writer)

    def index(self):
        model = self.embeddings
        todo = self.store.missing_vectors(self.build, model.space, limit=1)
        if not todo:
            return self.store.publish_index(self.build, model.space)
        row = todo[0]
        self.store.embed(self.build, row.id, model.space, model.embed(row.content))
        return True

    def recall(
        self,
        *,
        query="",
        vector=None,
        space=None,
        as_of=None,
        max_tokens=None,
        **filters,
    ):
        model = self.embeddings
        has_query = bool(query.strip())
        if has_query and model and vector is None and space is None:
            try:
                vector = model.embed(query, query=True)
            except Exception as exc:
                raise InferenceError("query embedding unavailable") from exc
            space = model.space
        plan = None
        planned_build = None
        if has_query and self.planner and self.store.is_active(self.build):
            planned_build = self.build
            try:
                plan = self.planner.plan(query)
            except Exception as exc:
                raise InferenceError("query planning unavailable") from exc
        searches = {}
        if (
            plan
            and model
            and space == model.space
            and max_tokens is None
            and filters.get("types") is None
        ):
            try:
                for need in plan.needs:
                    if need.search not in searches and need.search != query:
                        searches[need.search] = model.embed(need.search, query=True)
            except Exception as exc:
                raise InferenceError("evidence embedding unavailable") from exc
        result = self.store.recall(
            **filters,
            profile=self.name,
            query=query,
            vector=vector,
            space=space,
            max_tokens=max_tokens,
            as_of=as_of,
            plan=plan,
            planned_build=planned_build,
            searches=searches,
        )
        if plan is not None:
            try:
                self.planner.enrich(result, plan, query, max_tokens, as_of=as_of)
            except Exception as exc:
                raise InferenceError("evidence selection unavailable") from exc
        if "source_turns" in result:
            from .context import reader_context

            reader_context(result, plan=plan)
        return result, plan


class Runtime:
    def __init__(self, path: Path, *, load_processors=True):
        self.settings = Settings.read(path)
        database = self.settings.database or os.environ["BLACKBOX_MEMORY_DATABASE"]
        self.store = Store(database, self.settings.workspace)
        self.stop = threading.Event()
        self.threads = []
        self.profiles: dict[str, InstalledProfile] = {}
        try:
            vector = self.settings.embeddings
            embeddings = embedder(vector.provider)(**vector.options) if vector else None
            for name, spec in self.settings.profiles.items():
                ontology = load_ontology((path.parent / spec.ontology).read_text())
                if rdf_profile(ontology) != (spec.processor == "rdf"):
                    raise ValueError(
                        "processor and ontology have incompatible contracts"
                    )
                self.profiles[name] = InstalledProfile(
                    self.store,
                    name,
                    ontology,
                    pipeline=f"{spec.processor}@{spec.version}/{digest(spec.options)}",
                    options=spec.options,
                    embeddings=embeddings,
                    load_processors=load_processors,
                )
        except Exception:
            self.store.close()
            raise

    def _worker(self, work, label):
        delay = 0.25
        while not self.stop.is_set():
            try:
                progress = work()
            except Conflict:
                self.stop.wait(0.1)
            except Exception as exc:  # noqa: BLE001 - keep the worker alive during provider outages
                # A provider failure leaves the event pending. Do not log user data.
                logger.error("%s failed (%s), retrying", label, type(exc).__name__)
                self.stop.wait(delay)
                delay = min(30, delay * 2)
            else:
                delay = 0.25
                if not progress:
                    self.stop.wait(delay)

    def start(self):
        for profile in self.profiles.values():
            if profile.writer is None:
                continue
            jobs = [profile.step]
            if profile.embeddings:
                jobs.append(profile.index)
            for work in jobs:
                thread = threading.Thread(
                    target=self._worker,
                    args=(work, f"{profile.name}/{work.__name__}"),
                    daemon=True,
                )
                self.threads.append(thread)
                thread.start()

    def close(self):
        self.stop.set()
        for thread in self.threads:
            thread.join()
        self.store.close()
