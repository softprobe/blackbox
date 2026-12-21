import json
from contextlib import closing, contextmanager
from functools import partial
from importlib import metadata
from pathlib import Path

from ..models import EMBED, FLASH, FLASH_SUITE, MODEL, REGION, S_SUITE

PROFILES = ("events", "generic", "guided")


def verify_install(arm):
    if arm == "ontology":
        pins = Path(__file__).resolve().parents[1] / "requirements-ontology.txt"
        installed = json.loads(
            metadata.distribution("blackbox-memory").read_text("direct_url.json")
            or "{}"
        )
        revision = installed.get("vcs_info", {}).get("commit_id")
        if not revision or f"@{revision}#subdirectory=memory" not in pins.read_text():
            raise ValueError(
                f"Install {pins.name} in a separate environment for ontology"
            )
    else:
        import blackbox_memory

        local = Path(__file__).resolve().parents[2] / "src" / "blackbox_memory"
        if Path(blackbox_memory.__file__).resolve().parent != local:
            raise ValueError("Install this checkout with uv pip install -e '.[vertex]'")


def event_records(data, *, elapsed=False):
    if data.get("calculation"):
        result = data["calculation"]
        records = [result["text"]]
        if elapsed:
            support = set(result["revisions"])
            records.extend(
                row["content"] for row in data["items"] if row["id"] in support
            )
        return records
    evidence = [row["content"] for row in data["items"]]
    return [data["answer"], *evidence] if data.get("answer") else evidence


def observations(turns):
    return [
        {
            "event_id": f"e{i}",
            "user_id": "user",
            "session_id": str(t.session),
            "task_id": t.task,
            "timestamp_ns": int(t.date.timestamp()) * 10**9 + i,
            "content": t.text,
            "signal": "log",
            "trace_id": "",
            "span_id": "",
            "ref": "",
            "attributes": {},
            "event_type": "message.accepted"
            if t.role == "user"
            else "message.generated",
        }
        for i, t in enumerate(turns)
    ]


@contextmanager
def open_store(turns, suite, root, *, arm, as_of):
    from blackbox_memory import rdf_processor
    from blackbox_memory.embeddings import VertexEmbeddings

    messages_only = arm == "ontology"
    if messages_only:
        from thelake_memory import Store, load_ontology
    else:
        from blackbox_memory.ontology import load_ontology
        from blackbox_memory.runtime import InferenceError, InstalledProfile
        from blackbox_memory.storage import Store

    model, location = (
        (FLASH, "global") if suite in (FLASH_SUITE, S_SUITE) else (MODEL, REGION)
    )
    exact = suite == "travel"
    schema = "messages.yaml" if messages_only else "events.yaml"
    path = Path(rdf_processor.__file__).with_name("requests.yaml" if exact else schema)
    definition = load_ontology(path.read_text())
    embeddings = (
        None
        if exact
        else VertexEmbeddings(model=EMBED, dimensions=768, location=REGION)
    )
    pipeline = f"rdf@{model}"
    with closing(Store(f"sqlite:///{root}/memory.sqlite", "evaluation")) as store:
        if messages_only:
            build = store.install(definition, profile="default", pipeline=pipeline)
            writer = rdf_processor.RDFProcessor(model=model, location=location)
            step = partial(store.process_one, build, writer)

            def read(*, query, **filters):
                data = store.recall(
                    **filters,
                    query=query,
                    vector=embeddings.embed(query, query=True) if embeddings else None,
                    space=embeddings.space if embeddings else None,
                )
                return data, None
        else:
            guided = arm == "guided"
            if not exact:
                pipeline += "/guided" if guided else "/generic"
            if suite == S_SUITE:
                pipeline += "/4"
            profile = InstalledProfile(
                store,
                "default",
                definition,
                pipeline=pipeline,
                options={"model": model, "location": location, "guided": guided},
                embeddings=embeddings,
            )
            build, step = profile.build, profile.step

            def read(**filters):
                try:
                    return profile.recall(as_of=None if exact else as_of, **filters)
                except InferenceError as exc:
                    raise exc.__cause__ from None

        cursor = store.append(observations(turns))
        while step():
            pass
        rejected = store.rejections(build)
        if rejected and suite != S_SUITE:
            raise ValueError("RDF ingestion rejected a graph")
        while embeddings and (
            pending := store.missing_vectors(build, embeddings.space, limit=20)
        ):
            for row in pending:
                store.embed(
                    build, row.id, embeddings.space, embeddings.embed(row.content)
                )

        def recall(query, task):
            data, plan = read(
                user_id="user", query=query, task_id=task, min_commit=cursor
            )
            if data["index_status"] != "current":
                raise RuntimeError("Incomplete Blackbox index")
            recall.trace = {
                "evidence": [row["evidence"] for row in data["items"]],
                "calculation": data.get("calculation"),
                "plan": plan.model_dump() if plan else None,
            }
            if plan is not None:
                recall.trace.update(
                    derived=data.get("answer"),
                    build=build,
                    pipeline=pipeline,
                    reported=[row["valid_from"] for row in data["items"]],
                )
                if suite == S_SUITE:
                    recall.trace.update(
                        context=data["context"],
                        sources=data["context_sources"],
                        rejected=len(rejected),
                    )
                return event_records(data, elapsed=plan.mode == "elapsed")
            if exact and data.get("withdrawal"):
                return [data["answer"]]
            return [row["content"] for row in data["items"]]

        yield recall
