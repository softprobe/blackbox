"""One journal, a checkpoint per profile build and optional derived vector indexes."""

import logging
import os
import threading
from functools import partial
from importlib.metadata import entry_points
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl
from thelake_memory import Conflict, Store, load_ontology
from thelake_memory.ontology import Loader, digest

logger = logging.getLogger(__name__)


class Spec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    options: dict[str, Any] = Field(default_factory=dict)


class Profile(Spec):
    ontology: str
    processor: str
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


def extension(group, name):
    matches = list(entry_points(group=f"blackbox.memory_{group}", name=name))
    if len(matches) != 1:
        raise ValueError(f"missing or ambiguous {group} plugin {name}")
    return matches[0].load()


def processor(name):
    if name == "rdf":
        from .rdf_processor import RDFProcessor

        return RDFProcessor
    if name == "attributes":
        return Attributes
    if name == "langmem":
        from .langmem_processor import LangMemProcessor

        return LangMemProcessor
    return extension("processors", name)


def embedder(name):
    if name == "vertex":
        from .embeddings import VertexEmbeddings

        return VertexEmbeddings
    return extension("embeddings", name)


class Runtime:
    def __init__(self, path: Path, *, load_processors=True):
        self.settings = Settings.read(path)
        database = self.settings.database or os.environ["BLACKBOX_MEMORY_DATABASE"]
        self.store = Store(database, self.settings.workspace)
        self.stop = threading.Event()
        self.threads = []
        self.builds = {}
        self.processors = {}
        self.planners = {}
        try:
            vector = self.settings.embeddings
            self.embeddings = (
                embedder(vector.provider)(**vector.options) if vector else None
            )
            for name, spec in self.settings.profiles.items():
                ontology = load_ontology((path.parent / spec.ontology).read_text())
                rdf = ontology["specVersion"] == "blackbox.ontology.v2"
                if (spec.processor == "rdf" and not rdf) or (
                    rdf and spec.processor in {"attributes", "langmem"}
                ):
                    raise ValueError(
                        "processor and ontology have incompatible contracts"
                    )
                if spec.processor == "attributes":
                    fields = spec.options.get("fields")
                    if not fields or set(fields) - ontology["relations"].keys():
                        raise ValueError("fields must reference ontology predicates")
                planner = (
                    spec.processor == "rdf"
                    and ontology["root"] == "https://schema.org/Claim"
                )
                if load_processors or planner:
                    bound = {"ontology": ontology} if spec.processor == "rdf" else {}
                    proc = processor(spec.processor)(**bound, **spec.options)
                    if load_processors:
                        self.processors[name] = proc
                    if planner:
                        self.planners[name] = proc
                pipeline = f"{spec.processor}@{spec.version}/{digest(spec.options)}"
                self.builds[name] = self.store.install(
                    ontology, profile=name, pipeline=pipeline
                )
        except Exception:
            self.store.close()
            raise

    def step(self, name):
        return self.store.process_one(self.builds[name], self.processors[name])

    def index(self, name):
        model = self.embeddings
        build = self.builds[name]
        todo = self.store.missing_vectors(build, model.space, limit=1)
        if not todo:
            return self.store.publish_index(build, model.space)
        row = todo[0]
        self.store.embed(build, row.id, model.space, model.embed(row.content))
        return True

    def _worker(self, work, label):
        delay = 0.25
        while not self.stop.is_set():
            try:
                progress = work()
            except Conflict:
                self.stop.wait(0.1)
            except Exception as exc:  # noqa: BLE001 - isolate exceptions from third-party processors
                # A provider failure leaves the event pending. Do not log user data.
                logger.error("%s failed (%s), retrying", label, type(exc).__name__)
                self.stop.wait(delay)
                delay = min(30, delay * 2)
            else:
                delay = 0.25
                if not progress:
                    self.stop.wait(delay)

    def start(self):
        for name in self.builds:
            for work in [self.step, self.index] if self.embeddings else [self.step]:
                thread = threading.Thread(
                    target=self._worker,
                    args=(partial(work, name), f"{name}/{work.__name__}"),
                    daemon=True,
                )
                self.threads.append(thread)
                thread.start()

    def close(self):
        self.stop.set()
        for thread in self.threads:
            thread.join()
        self.store.close()
