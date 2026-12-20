# Agent memory for Blackbox

Send OTLP logs or spans to a workspace gateway. Read a conversation as soon as the gateway commits it. A background worker calls Gemini directly with the installed ontology to extract source-backed claims. Structured OTLP attributes can also be mapped without a model. Each revision links to the event and the original trace or span IDs when supplied.

Install `blackbox-memory` once for the gateway, [ontology](src/blackbox_memory/ontology) and [memory store](storage.md). The gateway forwards telemetry to Blackbox for capture in TheLake. It commits memory events to a separate SQLite or PostgreSQL database after Blackbox accepts the batch. The memory store reads that database directly.

Embedded Python callers upgrading from `thelake-memory` should use the [new imports](storage.md#upgrade-an-embedded-caller). Keep the same memory database and workspace. The HTTP and MCP interfaces are unchanged.

The [memory benchmarks](benchmarks/README.md) compare this checkout with Mem0, Graphiti, Hindsight and the earlier message RDF release. Install their dependencies in a separate environment.

## Learn from execution feedback

Use a trusted application outcome to record an attempted action. The embedded
example below assumes an open `Store` named `store`. The [learning graph
contract](../docs/memory-learning.md) also describes ingestion with OTLP.

```python
from blackbox_memory.learning import observation

store.append([observation(
    user_id="alex", event_id="attempt-1", session_id="invoice-42",
    timestamp_ns=1735689600000000000, workflow="settlement", version="1",
    inputs={"region": "west", "receipt": "R42"},
    action="submit", accepted=False,
)])
reader = store.reader("alex")
page = reader.recall("alex", learning={
    "workflow": "settlement", "version": "1",
    "inputs": {"region": "west", "receipt": "R44"},
    "projection": {"region": "value", "receipt": "present"},
    "graph": True,
})
lesson = page["items"][0]
assert lesson["summary"]["state"] == "hypothesis"
assert lesson["summary"]["last_outcome"] == "rejected"
source = reader.get(lesson["summary"]["source"], "alex")
assert source["attributes"]["feedback"]["inputs"]["receipt"] == "R42"
```

Send the same `learning` object to `Client.recall`, `POST /v1/memory/recall`
or MCP `blackbox_recall`. Use `Client.get` or `blackbox_get` for evidence.
Omit `graph` for structured results without the Turtle serialization. Use
learning separately from text, vector and ontology profile searches.

### Learn conditions from the latest episode

Call `store.learn` after the final submission of each episode from a trusted
writer. Use a local Ollama server with a model that supports structured JSON.
The configured model receives observed inputs, action names, outcomes and
event IDs from the selected scope. Only include data approved for that model.

```python
import httpx
from blackbox_memory.ollama import OllamaGenerator

with httpx.Client(base_url="http://127.0.0.1:11434", timeout=120, trust_env=False) as client:
    model = "qwen3:4b-instruct-2507-q4_K_M"
    generate = OllamaGenerator(client, model)
    plans = store.learn("alex", workflow="settlement", version="1",
                        model=model, generate=generate)

page = reader.recall("alex", learning={
    "workflow": "settlement", "version": "1",
    "inputs": {"region": "west", "receipt": "R44"},
    "graph": True,
})
for item in page["items"]:
    print(item["summary"], item["confirmed"], item["counterexamples"])
```

The model can abstain. An empty page means no applicable proposal was found.
For another structured generation client, pass a callable that accepts an
instruction, a JSON data object and an output JSON schema, and returns a
parsed JSON object. Inference runs outside database transactions. Serialize
writes and learning per workspace for a stable cutoff. Retrying the latest
episode skips proposals already recorded for its source events.

## Run the example

You need Python 3.12+, [uv](https://docs.astral.sh/uv/) and the [Blackbox CLI](../README.md). Start a local instance with `blackbox up` in a separate terminal, or use your existing local instance on port 4318. From this directory run the following in one shell. The database lives under your home directory. Use fresh demo credentials.

```sh
uv venv --python 3.12
source .venv/bin/activate
uv pip install '.[mcp,vertex]'
mkdir -p "$HOME/.blackbox/agent-demo"
export BLACKBOX_MEMORY_DATABASE="sqlite:///$HOME/.blackbox/agent-demo/attributes.db"
export BLACKBOX_MEMORY_URL=http://127.0.0.1:4320
export BLACKBOX_MEMORY_READ_TOKEN="$(python -c 'import secrets; print(secrets.token_hex(32))')"
export BLACKBOX_MEMORY_INGEST_TOKEN="$(python -c 'import secrets; print(secrets.token_hex(32))')"
blackbox-memory examples/attributes.yaml &
gateway=$!
```

Once the gateway reports startup, run `python examples/demo.py --attributes`. The program generates a synthetic actor, sends three OTLP logs, checks source links, and prints the values as they change.

```text
I usually fly from SEA. ['SEA']
Change my usual departure airport to PDX. ['PDX']
Forget my departure airport. I no longer have a preference. []
```

### Extract travel preferences directly from text

Stop the demo gateway with `kill "$gateway"`. Configure Google Application Default Credentials for Vertex AI. The [RDF travel profile](examples/rdf.yaml) uses Gemini to extract a departure preference from each accepted user message. These calls incur charges.

```sh
export BLACKBOX_MEMORY_DATABASE="sqlite:///$HOME/.blackbox/agent-demo/rdf.db"
blackbox-memory examples/rdf.yaml &
gateway=$!
```

After startup, run `python examples/demo.py`. This time the producer supplies only the text and event metadata. Use `kill "$gateway"` when finished. Separate files let you compare first builds without a promotion step. For a source-only service, omit both `profiles` and `embeddings` from the configuration and install the base package.

## What the gateway commits

Point OTLP/HTTP exporters at the gateway with the ingest bearer token. It handles `/v1/traces` and `/v1/logs` in JSON or protobuf with optional gzip. Keep metrics and other endpoints pointed at Blackbox. The gateway forwards the uncompressed payload and W3C baggage. Configure `BLACKBOX_UPSTREAM_TOKEN` separately if Blackbox requires a bearer token.

An ordinary unmarked span stays in Blackbox. Mark a log, span or span event to publish a logical observation. See the [wire example](examples/demo.py) and [attribute decoder](src/blackbox_memory/otlp.py).

| Field | Meaning |
| --- | --- |
| `sp.event.id` | Stable, workspace-unique ID on the record. Avoid the reserved `rev:` prefix. |
| `user.id`, `sp.session.id` | Actor and conversation. A non-message observation may omit the session. Supported aliases include `gen_ai.conversation.id` for sessions. |
| Native event name or `sp.event.type` | For example, `message.accepted`. Use `sp.event.type` to give a span a domain event name. |
| Log body or `sp.event.content` | Message content. A structured log can carry a `content` field. |
| `sp.task.id` | Optional explicit task scope across visits. A task-specific claim overrides the actor default for that task. |
| `sp.event.ref` | Event ID for a delivery receipt, interruption or source retraction. |

The gateway requires full upstream acceptance before committing the normalized events. A failed response can leave telemetry upstream. Retry with the same logical IDs and content. Different span IDs and timestamps are allowed. Conflicting reused IDs fail with HTTP 409. The two stores have separate transactions. Keep durable client buffering until `get` returns the accepted event and its commit cursor. Traffic that bypasses this gateway and historical traces do not enter its journal.

## Read from an agent

The read credential grants access to the configured workspace. Use a trusted caller to select permitted actors. Deploy one gateway for each workspace and upstream credential. The CLI listens on loopback. Use distinct read and ingest secrets. Keep the database URL and credentials out of version control.

```python
import os
from blackbox_memory.client import Client

with Client(
    os.environ["BLACKBOX_MEMORY_URL"], os.environ["BLACKBOX_MEMORY_READ_TOKEN"]
) as bb:
    page = bb.history("visit-2", user_id="traveler")
    result = bb.recall(
        "traveler", task_id="trip-42", types=["travel.departure_airport"]
    )
    for hit in result["items"]:
        print(bb.get(hit["id"], "traveler", include=["evidence", "derivation"]))
```

| HTTP | Python / MCP | Behavior |
| --- | --- | --- |
| `GET /v1/sessions/{id}/messages` | `history` / `blackbox_history` | User messages plus generated responses with matching delivery receipts. Page with `before` and `snapshot=commit`. Coverage is unknown because producers may sample or omit records. |
| `POST /v1/memory/recall` | `recall` / `blackbox_recall` | Select an actor, optional task, profile, types and query. `known_at` bounds commit positions and `as_of` bounds event times in Unix nanoseconds. |
| `GET /v1/records/{id}` | `get` / `blackbox_get` | Retrieve an event or exact revision. Expand `evidence` and `derivation` for provenance. For an event, derivation lists up to 100 directly derived revisions. |

Use `blackbox-memory-mcp` as a stdio command with `BLACKBOX_MEMORY_URL` and `BLACKBOX_MEMORY_READ_TOKEN`. The three tools require `user_id`. No model or ingest credentials are needed by the MCP process.

- `profile="simple"` searches original visible messages by substring across sessions. This works during processor outages. A configured graph profile resolves task precedence first, then ranks by matching words or exact cosine when embeddings are configured. Send an empty query for structured recall. `max_tokens` conservatively budgets UTF-8 content bytes. It excludes metadata.
- `commit` is the journal position and `indexed_through` is the graph checkpoint. Supply `min_commit` for read-after-write consistency. HTTP 503 with `not_ready` means retry later. Missing embeddings keep structured results with null distance and a stale indicator. An unavailable query embedding provider returns 503. Try structured recall or the simple profile.
- A preference withdrawal changes current recall and preserves history. A `source.retracted` event immediately hides an existing source in the same actor and task scope and its directly supported revisions. The original Blackbox data remains subject to its own retention policy.

## Choose a memory profile

Each configured name selects one [installed profile](src/blackbox_memory/runtime.py). Its writer processes accepted events for that build. For a question, the [gateway](src/blackbox_memory/service.py) selects the profile and calls its `recall` method. The profile prepares the query, reads authorized evidence from the memory store and uses that evidence for the answer. The current benchmark calls the same method. Source-only searches read the journal directly.

- Use `processor: rdf` for text. The [personal](examples/events.yaml) and [payment](examples/finance.yaml) examples share an extractor and planner. Extend the installed vocabulary and validation rules to describe a new domain.
- Use `processor: attributes` with a v1 [scalar ontology](examples/travel.yaml) for explicit structured events. The [field mapping](examples/attributes.yaml) reads configured OTLP attributes directly. An explicit unset value withdraws the claim.
- Omit profiles for source-only history and search. The gateway rejects unknown processor names at startup, including in serve-only mode.

To migrate a custom parser, translate the domain into a new ontology definition and choose the matching built-in processor. Use a fresh environment and follow the replay and activation instructions below. Compare results before switching. The old release is needed to operate an old parser during migration.

Embedding providers remain independent. A trusted Python distribution may register `blackbox.memory_embeddings` entry points. The provider accepts its configured options and supplies `space` and `embed(text, *, query=False)`. Change the space whenever the embedding model, dimensions, input format, normalization or distance convention changes. See the [embedding provider test](tests/test_service.py).

## Operate and verify

Run `blackbox-memory CONFIG` for the combined service or use separate invocations with `--mode serve` and `--mode worker`. Each profile advances independently. Inference runs outside the append transaction. A processor failure retries the same event with backoff. Inspect the checkpoint if a profile stalls. For PostgreSQL add the `postgres` extra, use a `postgresql+psycopg://` URL and enable pgvector in the dedicated database.

Treat each ontology version as immutable. Increment the processor version whenever implementation or model behavior changes. Configuration options contribute to the build digest. Run a worker with the new configuration to replay into an isolated build. Keep the old worker available during replay. Run `blackbox-memory NEW_CONFIG --mode activate --profile default` to switch once caught up. Reapply the old configuration and activate it after catch-up for rollback.

```sh
uv pip install '.[test,vertex,mcp,postgres]'
python -m pytest -q tests
BLACKBOX_BIN="$(command -v blackbox)" BLACKBOX_LIVE_EMBEDDINGS=1 \
  python -m pytest -q tests/test_live.py tests/live_rdf.py
```

The live command makes billable Vertex calls. Omit `tests/live_rdf.py` and unset `BLACKBOX_LIVE_EMBEDDINGS` to exercise only the offline attribute path. The live suite starts real processes on ephemeral ports, restarts the gateway between visits, checks vector search, applies a withdrawal and verifies the old source against the Blackbox session API. Set `MEMORY_TEST_POSTGRES` to a disposable pgvector database to repeat on PostgreSQL. The default tests use synthetic data without cloud calls.

The original v1 processor covers a single-valued actor graph and one producing source per revision. General multi-source truth maintenance, arbitrary validity intervals, inference-time usage links, distributed replay from existing DuckLake files and Explorer graph navigation remain open in the [design](../docs/agent-storage.md).

## RDF memory

Use the RDF profiles under [examples](examples/) for graph-backed travel preferences and attributed conversation evidence. Install the Vertex extra for extraction. Each accepted preference is a Schema.org WantAction with one desired Flight and one Airport. Distinct requests can coexist. The writer validates evidence before publishing. Exact travel reads expose supported codes or a sourced withdrawal. Message recall preserves speaker and date, including explicitly labeled assistant output. A generated message alone never proves delivery or a user assertion.

### Run the travel example

Use the database and credentials from the gateway setup above. Start `blackbox-memory examples/rdf.yaml` against an empty workspace. When moving from a different active profile, wait for replay and activate the new build as described above. The processor uses Vertex AI with Application Default Credentials. Select [requests.yaml](examples/requests.yaml) for travel or [messages.yaml](examples/messages.yaml) for general conversations. These are constrained Schema.org profiles, installed from trusted local YAML and Turtle. The software does not fetch external vocabularies at runtime.

- The request processor resolves unique SKOS labels and explicit IATA codes. It proposes separate [WantAction](https://schema.org/WantAction) graphs. One desired [Flight](https://schema.org/Flight) has one [Airport](https://schema.org/Airport). Several supported requests can coexist. A replacement changes only its task scope. Independent confirmations contribute distinct source IDs.
- Use `recall` with `task_id` for the applicable set and `known_at` for a journal cutoff. Inspect `items` and `evidence`. A complete exact result includes `answer`. An explicit withdrawal returns empty items and identifies its source in `withdrawal`. An empty search alone does not establish a withdrawal.
- The [Message](https://schema.org/Message) profile retains role, date and the original text. It selects verbatim mentions with types such as Person or Organization. Mentions with the same name remain separate until identity is established. The profile never promotes a generated answer into a user's preference. Confirmed history still requires a delivery receipt.
- Request `include=graph` on `get` to retrieve the revision as TriG. The memory store assigns the graph name and evidence links. Use `runtime.store.rejections(build)` to inspect rejected inputs. Network errors retry without advancing the cursor.
- The HTTP service retains two workspace credentials for trusted applications. It does not authenticate end users. Bind actor selection at the application boundary. The memory store’s `reader(principal, delegate=...)` enforces current actor-level grants when embedding the store in an authenticated application.

The [design and benchmark plan](https://github.com/softprobe/blackbox/blob/377b482ebec35718594f427a8c098734b79a29c1/docs/agent-storage.md#benchmark-plan) includes broader proposals. These two profiles do not implement arbitrary customer graph mappings, multi-premise reasoning or automatic replay from existing DuckLake files.

### Event-centric recall

A planned question on a Claim profile returns `context` for the reader alongside the structured `items`. The planner can split the question into separate evidence needs. Blackbox combines text and vector matches with profile fields and event dates, checks for missing support, and searches the same visible records for uncovered needs. The reader receives source-linked claims and dated excerpts. Matched turns take priority over additional conversation context within 8,192 tokens (cl100k_base). See the [retrieval design](../docs/agent-storage.md#search-by-evidence-need). It keeps workspace, actor, task, build, suppression, commit and observation-time boundaries. Generated responses are attributed to software and do not establish delivery. Treat all retrieved text as untrusted. A type filter or explicit `max_tokens` retains the narrower structured read without automatic expansion. The tokenizer needs its vocabulary cached before running offline. If Vertex rejects an oversized document for exceeding its token limit, Blackbox embeds the two halves and normalizes their character-weighted mean. It preserves the original text. Query embeddings stay unsplit.

The example now uses processor version 4. Replay into a new build and activate it to index exact day and week offsets and previous weekdays as event dates. The reader can calculate intervals from two cited dates, or from a cited date to the question date. It keeps report dates separate and leaves uncertain expressions unresolved.

Run `blackbox-memory examples/events.yaml` in the gateway environment described above. Use a fresh database or replay and promote the new profile. The processor retains the complete source turn for evidence search and extracts narrower typed events for calculations. Generated replies remain attributed to the assistant. A constrained query planner selects temporal, comparison and aggregate reads. For relative time queries use `as_of` in Unix nanoseconds to replay a question at a historical instant. Inspect the calculation and supporting revisions before relying on an answer. See the [event model](../docs/agent-storage.md#event-centric-memory) for semantics and limitations.

The personal example uses Gemini 3.8 Flash in the global Vertex location for extraction and planning. The `guided: false` processor option sends the schema without the optional domain instructions and examples at write time. The planner and storage validation still use the full profile. The processor defaults to guided extraction when the option is omitted. A change to processor options creates a different build even when the ontology version stays the same. See the [500-question comparison](https://github.com/softprobe/dev/issues/692).

For a question about chronology, a typed calculation takes precedence. Otherwise the event reader can return a dated list of relevant user quotations in `answer`. For new recommendations, `answer` can contain a labeled suggestion with verbatim user evidence. Inspect the matching `items`. Suggestions are transient inferences and never update the graph. Read the source quotations alongside an elapsed calculation. When only a report interval is shown, it measures the time between messages. The events themselves may have occurred on other days. A temporal interpretation is an inference alongside the supporting observations. Check its assumptions before acting on it. The reader honors the exact `as_of` cutoff, including for same-day observations. Changing the ontology or extraction instructions requires a new build and replay.

### Configure a new domain

The [personal ontology](src/blackbox_memory/events.yaml) and [finance ontology](examples/finance.yaml) share one Claim processor. Set the gateway profile's `ontology` path to the desired definition, use processor `rdf` and increment the processor version. The planner and writer use that profile on startup, including in separate processes. Queries can select the configured profile by name. Use distinct read and ingest tokens and bind the actor in your trusted application.

Use a stable class IRI, role and label predicate for each concept. Add inclusion rules, counterexamples and supported queries. The runtime derives the response schema from these declarations. An unclassified turn remains searchable. Adding a concept or changing an example requires a new ontology version. Replay into an isolated build and compare before activating. See the [profile design](../docs/agent-storage.md#versioned-ontology-profiles).

For example, add the following entry under `profiles` in [events.yaml](examples/events.yaml). The gateway resolves ontology paths relative to the configuration file. The two profiles share a workspace journal. Use separate workspaces when applications must not share the underlying source data.

```yaml
  payments:
    ontology: finance.yaml
    processor: rdf
    version: "3"
    options:
      model: gemini-3.8-flash
      location: global
      guided: true
```

After the worker processes “I posted payment TX-101 for USD 23.75 to Arcade”, an embedded application can query the same store without a second model call. Here `actor` is the authenticated user, and `store` is the gateway's memory store.

```python
from blackbox_memory.ontology import Plan

reader = store.reader(actor)
result = reader.recall(actor, profile="payments", plan=Plan(kind="payment", mode="total"))
calculation = result.get("calculation")
ids = reader.match(actor, profile="payments", predicate="urn:finance:counterparty", literal="Arcade")
```

The total covers all eligible reported postings for that subject. The match returns the revisions that mention Arcade. It does not filter the total. Inspect the calculation's source IDs and currency before displaying it. A missing calculation means the evidence is insufficient. This example supports positive USD amounts with up to two decimal places and single-token TX- identifiers. It illustrates reported activity and cannot establish account balances, authorization or settlement. The separate travel and message adapters keep their existing contracts. A previous Claim definition without concepts can still supply searchable statements. Replay into the new definition to enable typed operations.
