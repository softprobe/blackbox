"""Optional LangMem processor. The journal owns memory state across invocations."""

import google.auth
from langchain_google_genai import ChatGoogleGenerativeAI
from langmem import create_memory_manager
from pydantic import BaseModel, ConfigDict, Field, create_model


class NoChange(BaseModel):
    """No supported fact changed in this scope."""


_SCALARS = {"string": str, "integer": int, "number": float, "boolean": bool}


def _schemas(ontology: dict) -> dict[str, type[BaseModel]]:
    """Use opaque tool names so arbitrary predicate names never become function names."""
    schemas = {}
    for i, (predicate, relation) in enumerate(ontology["relations"].items()):
        target = relation["to"]
        if target in ontology["entities"]:
            key = ontology["entities"][target]["key"]
            description = f"Canonical {target} key ({', '.join(key)})"
            value_type = str
        else:
            description = target
            value_type = _SCALARS[target]
        schemas[predicate] = create_model(
            f"Fact{i}",
            __doc__=f"Record {predicate}. {relation.get('description', '')}",
            __config__=ConfigDict(strict=True, extra="forbid", allow_inf_nan=False),
            value=(value_type, Field(description=description)),
        )
    return schemas


class LangMemProcessor:
    """Use Vertex AI via Application Default Credentials for extraction and revision."""

    def __init__(
        self,
        *,
        model: str = "gemini-4-hydrogen",
        project: str | None = None,
        location: str = "global",
    ):
        credentials, default_project = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        project = project or default_project or credentials.quota_project_id
        if not project:
            raise ValueError("Set the Vertex project or GOOGLE_CLOUD_PROJECT")
        self.model = ChatGoogleGenerativeAI(
            model=model,
            vertexai=True,
            credentials=credentials,
            project=project,
            location=location,
            timeout=30,
        )

    def process(self, event: dict, existing: list[dict], ontology: dict) -> list[dict]:
        if event["event_type"] != "message.accepted" or not event["content"].strip():
            return []
        task = event["task_id"]
        if any(row["task_id"] != task for row in existing):
            raise ValueError("Existing claim outside task scope")
        scope = f"task {task!r} only" if task else "defaults across tasks"
        schemas = _schemas(ontology)
        manager = create_memory_manager(
            self.model,
            schemas=[*schemas.values(), NoChange],
            instructions=(
                f"Extract only explicit facts about this speaker for {scope}. "
                "Ignore questions, speculation and other people's preferences. "
                "Store one value per predicate. Use PatchDoc to replace /value on "
                "correction. Use RemoveDoc only for explicit withdrawal without "
                "replacement. Use NoChange if no relevant fact changed."
            ),
            enable_deletes=True,
        )
        previous = {row["claim_id"]: row for row in existing}
        memories = manager.invoke(
            {
                "messages": [{"role": "user", "content": event["content"]}],
                "existing": [
                    (row["claim_id"], schemas[row["predicate"]](value=row["value"]))
                    for row in existing
                ],
            }
        )

        # LangMem returns the full set, including untouched original memories.
        predicates = {schema: name for name, schema in schemas.items()}
        current = {row["predicate"]: row["value"] for row in existing}
        updates = []
        for memory_id, content in memories:
            if isinstance(content, NoChange):
                continue
            if content.__repr_name__() == "RemoveDoc":
                predicate = previous[memory_id]["predicate"]
                updates.append({"op": "withdraw", "predicate": predicate})
                continue
            predicate = predicates[type(content)]
            if current.get(predicate) != content.value:
                updates.append(
                    {"op": "set", "predicate": predicate, "value": content.value}
                )
        return updates
