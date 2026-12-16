# Agent storage in Blackbox

**Implementation status.** The [optional gateway](../memory/README.md) implements OTLP/HTTP ingestion, the three reads, Python and MCP clients, versioned ontology builds, LangMem updates and exact cosine retrieval. The examples below describe the broader target. Use the [runnable configuration](../memory/examples/langmem.yaml) for supported fields and [TheLake graph store](https://github.com/softprobe/thelake/tree/6376b284880583683686fb66efbeca440412ab25/packages/agent-memory) for the persistence contract. The gateway only journals traffic directed through it. Existing standalone Blackbox deployments continue to serve [session queries](../README.md#query-your-sessions).

An agent should be able to resume a conversation, find relevant knowledge from other sessions and show the observations behind a claim. A team should be able to change how it extracts and retrieves knowledge without changing its instrumentation or losing the original record.

Use OpenTelemetry for inputs. Expose three reads, `history`, `recall` and `get`. Let independent workers derive knowledge from committed observations. **An episode is a grouping chosen by a reader or a plugin.** A producer never has to decide where an episode begins or ends.

## One request across two sessions

A traveler says “I usually fly from SEA.” Later, in a different session, they say “For trip 42 only, fly from PDX.” A travel agent calls a search tool twice after a timeout. It prepares a reply, but the connection drops before delivery.

| Question | Read | Expected result |
| --- | --- | --- |
| What did the traveler say in the second session? | `history` | One new instruction, even if both model calls included it. The undelivered reply stays out of confirmed dialogue. |
| Which airport should I use for trip 42? | `recall` | PDX, with the trip restriction and source message. An unrelated trip still uses SEA. |
| Why did the agent use PDX? | `get` | Follow the decision to the exact memory revision supplied to the model, then to the source message and trace. |

The trace graph records execution. A semantic graph represents one interpretation of the evidence. A provenance link joins a claim to its sources. An additional link from the inference to the retrieved record versions establishes what context was actually supplied. A claim extracted tomorrow cannot explain yesterday's input.

## Ownership and data flow

```text
Agent framework, application, tool or external event source
                    │ OTLP
                    ▼
         Blackbox ingestion and workspace routing
                    │
                    ▼
         TheLake evidence ──────────────► history / get
                    │ committed changes              ▲
                    ▼                                │
         Memory workers ──► claims, indexes and evidence links
                                    │
                                    ▼
                              recall / get
```

- **TheLake** stores original records, stable references and versioned derived data. Keep the local SQLite catalog and filesystem warehouse, and the PostgreSQL catalog and object storage deployment.
- **Blackbox** authenticates the workspace, normalizes supported conventions, serves the read API and lets Explorer follow references in either direction. A local installation and a hosted deployment share the same contracts.
- **Plugins** choose how to group observations, resolve identities, extract claims and rank results. An external provider can implement the entire pipeline.
- **The application** owns actor selection, tool execution, scheduled work and confirmation of effects. A search result or model response alone cannot establish that a booking succeeded.

## Ingest once

Keep `POST /v1/traces` for agent runs, model calls, tools and other operations. Keep `POST /v1/logs` for [named events](https://opentelemetry.io/docs/specs/semconv/general/events/) such as a message, an external update or a delivery receipt. Keep `POST /v1/scores` for evaluation and feedback. Use span parents within a trace and native span links across traces.

Existing [OTLP instrumentation](../README.md#query-your-sessions) can supply evidence without a Blackbox SDK. TheLake already recognizes [several session ID conventions](https://github.com/softprobe/thelake/blob/30062b5f856c02d582af00fb52f140bbd9aae07b/src/models/attr_keys.rs#L92-L102). Preserve the source convention and raw payload. A model's [input messages](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/client-inference.md) may repeat history or omit content entirely. Only explicit message events or a documented framework mapping with stable item identities may advance the conversation. Report incomplete history when evidence is insufficient.

### Optional conventions for reliable history

Use existing OTel fields for time, trace and span IDs, service, actor (`user.id`) and conversation (`gen_ai.conversation.id`). Bind the workspace from the authenticated connection. A session can contain multiple tasks and a task can span sessions. A background event can have a task without a session.

| Proposed attribute | Meaning |
| --- | --- |
| `sp.event.id` | Stable, workspace-unique logical event ID. Preserve it when a retry creates a new trace. |
| `sp.event.type` | Domain event name for exporters without native `EventName`. Prefer the native name and flag conflicting values. |
| `sp.event.sequence` | Optional source order within a single producer stream. Sequences from separate producers are incomparable. |
| `sp.task.id` | Optional application reference shared across visits, workers and callbacks. |
| `sp.schema` | Optional versioned body schema, independent of the ontology used later. |

A decoded OTLP log record for the exception could contain these fields. The example shows the normalized values, omitting the OTLP wire envelope.

```json
{
  "eventName": "message.accepted",
  "attributes": {
    "gen_ai.conversation.id": "s2",
    "user.id": "traveler-7",
    "sp.event.id": "e2",
    "sp.event.sequence": 1,
    "sp.task.id": "trip-42",
    "sp.schema": "chat.message@1"
  },
  "body": {"role": "user", "content": "For trip 42 only, fly from PDX."}
}
```

For delivery-aware applications, keep `message.generated`, `message.delivered` and `message.interrupted` distinct. A receipt references the generated item. Preserve failed attempts for inspection. Distinguish unknown delivery from confirmed delivery. Preserve structured tool calls, results and content parts when translating framework messages.

### Delivery and ordering

| Mode | Contract |
| --- | --- |
| Observability | Accept ordinary exporters and collectors. Trace inspection works with partial inputs. Expose gaps or unknown completeness to readers. |
| Durable session storage | Require stable event and session IDs, unsampled input, durable buffering, retries and a commit receipt from the storage service. Make the committed item readable by the next turn. |

[OTLP permits duplicates and specifies delivery per hop](https://opentelemetry.io/docs/specs/otlp/#duplicate-data). A collector acknowledgment cannot serve as a storage receipt. Keep standard OTLP responses. A durable client retains pending events until `get` confirms their stable IDs and returns a commit cursor. Read that confirmation from the committed record, independently of asynchronous session summaries and semantic indexes. For atomic batch append, expected-revision checks or undo, use a transactional framework adapter that returns a commit cursor and exports the committed events with the same IDs. Avoid independent application writes to both paths.

Deduplicate logical events by workspace and event ID before paging. An identical retry returns the original identity. Conflicting content under the same ID is an error. Keep transport attempts separately. Assign a stable session position at commit. A single ordered producer can supply sequence numbers to detect gaps before advancing the contiguous prefix. Concurrent writers use expected revisions. Never order a resumable feed by producer timestamps.

## Three reads for applications and agents

| SDK | Proposed HTTP route | Proposed MCP tool |
| --- | --- | --- |
| `history` | `GET /v1/sessions/{id}/messages` | `blackbox_history` |
| `recall` | `POST /v1/memory/recall` | `blackbox_recall` |
| `get` | `GET /v1/records/{id}` | `blackbox_get` |

Use the same request validation and typed results for HTTP, SDKs and [MCP structured output](https://modelcontextprotocol.io/specification/latest/server/tools). Resolve authorized scope before retrieval, ranking or expansion. Actor filters narrow that scope. Check every referenced record on expansion.

```python
page = bb.history(session_id="s2", limit=20)
context = bb.recall(
    query="Which airport should I use?",
    user_id="traveler-7",
    task_id="trip-42",
    max_tokens=800,
)
for item in context.items:
    source = bb.get(item.id, include=["evidence", "derivation"])
```

### History

Return the latest visible items in chronological order. An opaque `before` cursor retrieves older pages against the same snapshot. Return a separate `commit` cursor for subsequent reads. This cursor identifies the workspace evidence snapshot and can be compared with the selected profile’s `indexed_through` position by the server. With `min_commit`, serve at least that committed revision or return a retryable `not_ready` error. A pending summary must never look like an empty conversation. Filter out instrumentation and apply delivery rules before the limit.

```json
{
  "items": [{"id": "e2", "role": "user", "content": "For trip 42 only, fly from PDX."}],
  "before": null,
  "commit": "c81",
  "completeness": "complete"
}
```

### Recall

Accept free text, structured filters or both. Optional fields include `user_id`, `task_id`, `types`, `as_of`, `known_at`, `max_tokens` and `profile`. A task query can include applicable actor defaults alongside task-specific exceptions. Exclude unrelated tasks. The selected profile declares precedence and conflict handling. Preserve unresolved alternatives and their sources.

```json
{
  "items": [{
    "id": "claim-17-r1",
    "type": "travel.departure_airport",
    "content": "Use PDX for trip 42 only.",
    "task_id": "trip-42",
    "evidence": ["e2"]
  }],
  "profile": "travel@2",
  "indexed_through": "c81",
  "index_status": "current",
  "truncated": false
}
```

`as_of` selects when a claim applies. `known_at` limits the evidence and revisions available to the agent at that time. Report the resolved profile version, indexing progress and any truncation. A lagging profile returns `stale` or a retryable error when freshness is required. The default profile retrieves scoped source text without an ontology, embeddings or a model call.

### Get

Resolve one opaque, workspace-scoped reference to an event, message, claim revision or other evidence. Return original content or a reference to a large payload. Optional `include=evidence,derivation` adds a bounded expansion with source IDs, ontology version and generating run. Keep a stable reference to an unavailable source and report its availability within the caller's scope. Never silently substitute a newer revision.

## Pluggable ontologies and memory algorithms

An ontology describes the allowed entities, properties and relations. A profile selects how to obtain and use them. Each has an independent version. Adding a domain should require a package and configuration change, with no change to the ingestion protocol.

```yaml
name: travel
version: "1"
entities:
  Person:
    key: [traveler_id]
    properties:
      traveler_id: string
  Airport:
    key: [iata]
    properties:
      iata: string
relations:
  departure_airport:
    from: Person
    to: Airport
    temporal: true
    qualifiers:
      task_id: string
```

Validate packages against a versioned schema. Namespace types by ontology. Permit adapters for typed SDK models, JSON Schema and RDF/OWL. Keep provider-specific data alongside common fields. A plugin can propose new types in a separate version. Existing claims retain their original interpretation.

```yaml
profiles:
  simple:
    retriever: builtin.fulltext@1
  travel@2:
    ontology: travel@1
    extractor: message-facts@3
    resolver: temporal@2
    indexer: hybrid@1
    retriever: scoped@2
  experiment:
    provider: external-memory@1
```

The package names illustrate configuration. Pin the exact versions used by each run. A caller can compare `simple`, `travel@2` and `experiment` over the same evidence snapshot without changing producers.

| Plugin | Input | Output |
| --- | --- | --- |
| Extractor | Observations plus optional ontology | Candidate entities and claims with evidence references |
| Resolver | Candidates and existing revisions | Identity links, scoped exceptions, corrections and withdrawals |
| Indexer | Committed evidence or claim changes | Rebuildable search, vector or adjacency index |
| Retriever | Authorized scope, query, filters and budget | Ranked, source-linked records and freshness metadata |

A provider can implement all four stages behind one adapter. Keep model execution outside the ingest process. Workers may run locally or remotely and communicate through a versioned change feed and publication contract.

```python
for batch in bb.changes(consumer="travel-v2", after=checkpoint):
    results = pipeline.derive(batch.events)
    bb.publish(consumer="travel-v2", results=results,
               expected_checkpoint=batch.start, checkpoint=batch.end)
```

Read in commit order, including late arrivals and retractions. Scope checkpoints by workspace, pipeline version and input stream. Default to source events as input to prevent feedback loops. Deduplicate publication by batch and output identity. Atomically publish results and advance the checkpoint. For external indexes, build an immutable generation first and publish its reference with the checkpoint. A crash before publication leaves the old generation readable. Reprocessing into a new version must leave the prior version available for comparison.

## Physical storage and compatibility

Keep [TheLake's time-bounded trace layout](https://github.com/softprobe/thelake/blob/30062b5f856c02d582af00fb52f140bbd9aae07b/docs/architecture/event-time-layout.md). A session index maps positions to bounded source windows. Maintain separate access paths for frequently queried entities and relationships. A current preference may originate years before the active visit.

| Logical data | Required identity and access |
| --- | --- |
| Original traces, logs and scores | Workspace, event or span identity, source time and session |
| Session items | Workspace, session, committed position, event ID and source reference |
| Entities and assertions | Profile version, entity ID, typed predicate, entity or literal value, qualifiers, validity interval and recorded revision |
| Evidence links and derivations | Claim revision, source references, generating run, model and ontology versions. Support reverse lookup for corrections. |
| Checkpoints and index generations | Consumer, input stream, committed cursor and active generation |

For example, the semantic record behind the travel result might look like this.

```json
{
  "id": "claim-17-r1",
  "subject": "person:traveler-7",
  "predicate": "travel.departure_airport",
  "object": {"entity": "airport:PDX"},
  "qualifiers": {"task_id": "trip-42"},
  "valid_from": "2026-12-15T11:00:00Z",
  "valid_until": null,
  "recorded_at": "2026-12-15T11:00:02Z",
  "ontology": "travel@1",
  "derivation": "travel@2/run-8",
  "evidence": ["e2"]
}
```

The task qualifier limits the exception even when its end date is unknown. Corrections append revisions. Distinguish a one-trip exception from a change to the usual airport. Record deletions and invalidate affected derived results and caches. A replay must honor the same workspace and retention rules. [W3C PROV-O](https://www.w3.org/TR/prov-o/) supplies vocabulary for derivations and revisions. [GraphRAG's output tables](https://microsoft.github.io/graphrag/index/outputs/) illustrate keeping source references alongside derived entities.

Framework adapters translate native lifecycle operations. An [OpenAI session](https://openai.github.io/openai-agents-python/ref/memory/session/) needs ordered reads, batch append, pop and clear. A [LangGraph store and checkpointer](https://docs.langchain.com/oss/python/langgraph/persistence) handle different state and recovery contracts. Google ADK separates session and memory services. Hermes can consume recall through a memory provider. MCP clients can use the three reads directly. Advertise each adapter only after testing its native contract, including retries, interruption and restart.

## Delivery sequence and acceptance tests

1. **History and evidence.** Normalize two independent framework exports. Verify [OTLP success and partial-success responses](https://opentelemetry.io/docs/specs/otlp/), native event names, stable IDs and lossless content. Exercise immediate first read, duplicate export, conflicting retry, concurrent append, crash after commit and paging past 1,000 unrelated tool spans. Confirm a missing receipt never becomes confirmed speech.
2. **Source retrieval.** Ship the three reads with the simple profile and equivalent MCP results. Replay the two-trip example with a second traveler. Check scope, exact source references, page stability, token limits, late events and stale indexes on SQLite and both [PostgreSQL workspace configurations](../README.md#verification).
3. **Plugins and provenance.** Compare a declarative ontology pipeline and an external provider against the same raw baseline. Interrupt a worker before and after publication, rebuild an index, retract a source and replay a historical decision. Require stable old revisions, no duplicate claims and no ingestion changes when switching profiles.

Measure time from commit to first visible message, p95 retrieval latency, indexing lag, evidence recall, incorrect attribution, task completion and model cost per profile. Keep the retrieval budget, evidence cutoff and answering model fixed when comparing algorithms. A faster query that loses the exception fails the travel example.
