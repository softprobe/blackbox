# Agent storage in Blackbox

**Implementation status.** The [optional gateway](../memory/README.md) implements OTLP/HTTP ingestion, the three reads, Python and MCP clients, and independent builds. Use [event-centric claims](../memory/examples/events.yaml) for dated evidence and calculations, [RDF travel](../memory/examples/rdf.yaml) for typed requests and [RDF messages](../memory/examples/messages.yaml) for role-attributed evidence. The [memory store](../memory/storage.md) describes supported entailments, graph queries, permissions and index recovery. Only traffic sent through the gateway enters its journal.

**Broader design proposal.** An agent should be able to resume a conversation, recall knowledge across sessions and show its sources. Keep the original OpenTelemetry observations. Describe derived knowledge with [published ontologies](#ontologies-and-memory-algorithms). A team can then change its memory algorithm without changing instrumentation or rewriting history.

The [storage design](#storage-and-retrieval) uses SQL for the knowledge graph, FAISS for semantic search and DuckLake for original evidence. The [query reference](agent-memory-queries.md) includes schemas and sample queries. The [benchmark plan](#benchmark-plan) describes how to measure the contribution of the ontology.

Expose three reads, `history`, `recall` and `get`. Independent workers derive knowledge from committed observations. A reader groups observations into episodes when needed. Producers do not need to mark episode boundaries.

## One request across two sessions

A traveler says “I prefer flights from SEA.” Later, in a different session, they say “For trip 42 only, fly from PDX.” A travel agent calls a search tool twice after a timeout. It prepares a reply, but the connection drops before delivery.

| Question | Read | Expected result |
| --- | --- | --- |
| What did the traveler say in the second session? | `history` | One new instruction, even if both model calls included it. The undelivered reply stays out of confirmed dialogue. |
| Which airport should I use for trip 42? | `recall` | PDX, with the trip restriction and source message. An unrelated trip still uses SEA. |
| Why did the agent use PDX? | `get` | Follow the decision to the exact memory revision supplied to the model, then to the source message and trace. |

The trace graph records execution. A semantic graph represents one interpretation of the evidence. A provenance link joins a claim to its sources. An additional link from the inference to the retrieved record versions establishes what context was actually supplied. A claim extracted tomorrow cannot explain yesterday's input.

## Ownership and data flow

The optional gateway accepts OTLP and forwards it to Blackbox. After the upstream confirms the batch, the gateway appends normalized memory events to its own journal. A retry can reach Blackbox twice. A stable event ID keeps a matching retry from creating another memory event.

```text
Agent or application
    │ OTLP
    ▼
Blackbox memory gateway ───► Blackbox capture ───► TheLake traces and logs
    │ after acceptance
    ▼
Memory journal ──────────────────────────────────► history / get
    │ committed observations
    ▼
Profile worker ───► claims, evidence and indexes ─► recall / get
```

- **TheLake** stores the original telemetry in DuckLake. Session, trace and span identifiers let applications find the original evidence.
- **Blackbox memory** owns the journal, ontology and derived data. The [ontology](../memory/src/blackbox_memory/ontology) defines claims, validation and calculations. The [store](../memory/src/blackbox_memory/storage) checks scope, persists revisions, and reads eligible evidence from its own database. Neither operation requires access to TheLake’s catalog.
- **Memory workers** use the installed profile to constrain extraction. Blackbox calls the model directly for text. The attribute mapper reads structured OTLP fields without a model.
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

[OTLP permits duplicates and specifies delivery per hop](https://opentelemetry.io/docs/specs/otlp/#duplicate-data). A collector acknowledgment cannot serve as a storage receipt. Keep standard OTLP responses. A durable client retains pending events until `get` confirms their stable IDs, matching payload digests and commit cursor. Both parties hash the same versioned canonical content, including actor, session, task, event kind and typed body. Exclude transport IDs that change on retry. A digest mismatch is a conflict, even if the event ID exists. Read that confirmation from the committed record, independently of asynchronous session summaries and semantic indexes. For atomic batch append, expected-revision checks or undo, use a transactional framework adapter that returns a commit cursor and exports the committed events with the same IDs. Avoid independent application writes to both paths.

Durable ingestion must capture native event names and typed bodies before normalization. The [log model](https://github.com/softprobe/thelake/blob/6376b284880583683686fb66efbeca440412ab25/src/models/log.rs#L11-L44) stores string bodies and lacks a native event name field. Preserve the original fields before projecting this model.

For the proposed durable OTLP path, commit a manifest of memory-bearing traces and logs with their DuckLake evidence. Include stable IDs, logical locators and order within the commit. Project the feed in DuckLake commit order and then by ordinal within each commit. Serialize workspace position assignment and bind each locator to the accepted attempt. Projection retries preserve that position. Advance its cursor in the same transaction as the readable journal entries. Retain the feed for replay. A [best-effort span hook](https://github.com/softprobe/thelake/blob/6376b284880583683686fb66efbeca440412ab25/src/ingest/post_commit.rs#L1-L15) can wake a worker. Recovery needs the durable feed for both signals.

Deduplicate logical events by workspace and event ID before paging. An identical retry returns the original identity. Conflicting content under the same ID is an error. Keep transport attempts separately. Assign a stable session position at commit. A single ordered producer can supply sequence numbers to detect gaps before advancing the contiguous prefix. Concurrent writers use expected revisions. Never order a resumable feed by producer timestamps.

## Three reads for applications and agents

| SDK | Proposed HTTP route | Proposed MCP tool |
| --- | --- | --- |
| `history` | `GET /v1/sessions/{id}/messages` | `blackbox_history` |
| `recall` | `POST /v1/memory/recall` | `blackbox_recall` |
| `get` | `GET /v1/records/{id}` | `blackbox_get` |

Use the same request validation and typed results for HTTP, SDKs and [MCP structured output](https://modelcontextprotocol.io/specification/latest/server/tools). Resolve authorized scope before retrieval, ranking or expansion. Actor filters narrow that scope. Check every referenced record on expansion.

```python
page = bb.history(session_id="s2", user_id="traveler-7", limit=20)
context = bb.recall(
    query="Which airport should I use?",
    user_id="traveler-7",
    task_id="trip-42",
    profile="travel@2",
    min_commit=page["commit"],
    max_tokens=800,
)
for item in context["items"]:
    source = bb.get(item["id"], user_id="traveler-7", include=["evidence", "derivation"])
```

### History

Return the latest visible items in chronological order. Use `complete` only when the producer and commit record establish full coverage. Otherwise report gaps or unknown coverage. An opaque `before` cursor retrieves older pages against the same snapshot. Return a separate `commit` cursor for subsequent reads. This cursor identifies the workspace evidence snapshot and can be compared with the selected profile’s `indexed_through` position by the server. With `min_commit`, serve at least that committed revision or return a retryable `not_ready` error. A pending summary must never look like an empty conversation. Filter out instrumentation and apply delivery rules before the limit.

```json
{
  "items": [{"id": "e2", "role": "user", "content": "For trip 42 only, fly from PDX."}],
  "before": null,
  "commit": "c81",
  "completeness": "complete"
}
```

### Recall

Accept free text, structured filters or both. Use the authorized actor as `user_id`. Optional fields include `task_id`, `types`, `as_of`, `known_at`, `max_tokens` and `profile`. A task query can include applicable actor defaults alongside task-specific exceptions. Exclude unrelated tasks. The selected profile declares precedence and conflict handling. Preserve unresolved alternatives and their sources.

```json
{
  "items": [{
    "id": "claim-17-r1",
    "type": "https://schema.org/WantAction",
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

`as_of` selects when a claim applies. `known_at` selects a server recording boundary. The server orders observations, published revisions, derivations and decisions at their actual SQL commits. A rebuild cannot backdate new knowledge. Every required input and supporting decision must already be recorded at the cutoff. Apply current permissions and suppression in all cases.

`min_commit` is a separate lower bound on evidence coverage. Reject an incompatible request if the requested evidence commit had not been recorded by `known_at`. Report the resolved profile version, indexing progress and any truncation. A lagging profile reports `stale`. If it cannot satisfy `min_commit`, return a retryable `not_ready` error. The `simple` profile retrieves scoped source text without an ontology, embeddings or a model call.

### Get

Resolve one opaque, workspace-scoped reference to an event, message, claim revision or other evidence. Resolve the original record kind and build even after a profile switch. Check readability separately from current applicability. A superseded SEA revision remains readable to an authorized caller. Return original content or a reference to a large payload. Optional `include=evidence,derivation` adds a bounded expansion with source IDs, ontology version and generating run. Keep a stable reference to an unavailable source and report its availability within the caller's scope. Never silently substitute a newer revision.

## Ontologies and memory algorithms

An **ontology** supplies the terms a domain uses and their meaning. A **shape** checks the data a particular application needs. A **memory algorithm** decides how evidence changes the answer. For example, “PDX also works” and “PDX instead of SEA” can describe the same desired flight from PDX. Only the second message gives a reason to stop offering SEA. A constraint on the number of airports cannot make that decision.

### Use an existing vocabulary

Represent an interpretation as an [RDF graph](https://www.w3.org/TR/rdf11-concepts/). Use the published identifiers of the selected domain vocabulary. A customer can supply an existing [RDFS vocabulary](https://www.w3.org/TR/rdf-schema/) or [OWL ontology](https://www.w3.org/TR/owl2-syntax/#Ontologies) without translating its classes and properties into a Blackbox schema. Use the same identifiers in graph data, type filters and read results. When a term is missing, preserve the source for review. A domain owner can publish a new vocabulary version without changing the storage protocol.

A profile pins the vocabulary release or version IRI, the exact artifacts and the validation shapes. Record the extraction and resolution versions separately. Changing any of these creates a new build over the same evidence. Existing revisions keep their original meanings.

The travel example uses [Schema.org 30.1](https://schema.org/version/30.1/schemaorg-current-https.ttl). In message `e2` the traveler wants a flight departing from PDX. [WantAction](https://schema.org/WantAction) expresses that desire. [departureAirport](https://schema.org/departureAirport) belongs to the desired flight. This evidence says nothing about whether a booking succeeded.

The following [TriG](https://www.w3.org/TR/trig/) dataset shows the result of publishing one interpretation. Blackbox uses the name of an [RDF named graph](https://www.w3.org/TR/rdf11-concepts/#section-dataset) to identify one immutable claim revision. The default graph uses [PROV-O](https://www.w3.org/TR/prov-o/) to link that revision to its source and the activity that produced it. All `ex:` names identify instances. Every class and property comes from a published vocabulary.

```trig
@prefix ex:   <https://example.org/workspaces/demo/> .
@prefix s:    <https://schema.org/> .
@prefix prov: <http://www.w3.org/ns/prov#> .

ex:claim-17-r1 {
  ex:request-2 a s:WantAction ;
      s:agent ex:traveler-7 ;
      s:object ex:desired-flight-2 .
  ex:traveler-7 a s:Person .
  ex:desired-flight-2 a s:Flight ; s:departureAirport ex:PDX .
  ex:PDX a s:Airport ; s:iataCode "PDX" .
}

ex:claim-17-r1 a prov:Entity ;
    prov:wasDerivedFrom ex:e2 ;
    prov:wasGeneratedBy ex:run-8 .
ex:e2 a prov:Entity .
ex:run-8 a prov:Activity ; prov:used ex:e2 .
```

The graph describes **what** was requested. The application supplies **where it applies**. Blackbox binds the authenticated workspace and checks the actor and task from the authorized observation. The memory store records that scope with the revision. In this case `e2` carries `sp.task.id=trip-42`. The restriction travels with every result and export. A graph alone cannot authorize a read or turn a trip request into a default. The writer assigns revision and source references and rejects attempts by a model to change scope.

### Validate a request

This [SHACL](https://www.w3.org/TR/shacl/) shape, written in [Turtle](https://www.w3.org/TR/turtle/), applies to the named graph above. The travel profile requires one departure airport per proposed flight. A traveler can express several preferences in separate requests. Validation checks the explicit triples without requiring an OWL reasoner.

```turtle
@prefix s:  <https://schema.org/> .
@prefix sh: <http://www.w3.org/ns/shacl#> .

[] a sh:NodeShape ;
   sh:targetClass s:WantAction ;
   sh:property [
       sh:path s:agent ; sh:class s:Person ;
       sh:minCount 1 ; sh:maxCount 1
   ] ;
   sh:property [
       sh:path s:object ; sh:class s:Flight ;
       sh:minCount 1 ; sh:maxCount 1 ;
       sh:node [
           sh:property [
               sh:path s:departureAirport ; sh:class s:Airport ;
               sh:minCount 1 ; sh:maxCount 1
           ]
       ]
   ] .
```

Require a request as the validation target before accepting a travel candidate. An empty graph would otherwise pass without checking any request. Two airports on the **same flight** produce a violation. Two valid requests from the **same traveler** pass.

The writer checks scope independently of SHACL. A different traveler could satisfy the shape and still be unauthorized. For invalid output, preserve the source, record a failed validation against the input and build, and publish no claim. Advance past a permanent failure only when the rejection is durably recorded and visible in the build report. This lets later observations proceed. A transient processor failure leaves the checkpoint unchanged for retry.

### Use the ontology throughout recall

A vocabulary can improve what the agent extracts, how it joins evidence and which questions it can answer without a model. The profile declares the supported rules. Store the rule version with each build. Preserve the original terms and the derivation of every inferred fact.

| Stage | Proposed behavior | Example or guard |
| --- | --- | --- |
| Extract | Give the extractor relevant classes, property definitions and examples from the pinned vocabulary. Validate the resulting graph. | A desired flight and a confirmed reservation have different types. A booking requires evidence of success. |
| Identify | Resolve scoped keys first. Use [SKOS labels](https://www.w3.org/TR/skos-reference/) to retrieve candidates when words differ. | A name or a nearby embedding alone cannot establish identity. Keep two people named Alex separate. |
| Expand types | Follow a profile's explicit [RDFS subclass and subproperty](https://www.w3.org/TR/rdf-schema/) edges. | A search for a place can include an airport if the installed vocabulary supplies that path. |
| Traverse | Permit declared inverse properties and bounded joins. Track visited nodes, paths and required sources. | Find a service owner via a project and a team. Check every edge before exposing the result. |
| Resolve time | Keep applicability and recording order separate. Map explicit dates and intervals to [OWL-Time](https://www.w3.org/TR/owl-time/) where the domain uses it. | A report about a past trip supplies no current default. |
| Answer | Return supported values and visible citations directly for exact questions. Use full text and semantic search for ambiguous or descriptive questions. | A trip exception wins even if the default scores higher. |

For example, an approved airport directory can link an alternate label to the resource with IATA code PDX. Resolve that resource before joining the desired flight. Preserve the directory version and message as support if both are required. A second candidate with the same label requires disambiguation. Never merge resources from a label match.

Apply only the listed, tested entailments. [OWL 2 profiles](https://www.w3.org/TR/owl2-profiles/) describe broader reasoning options. This proposal makes no claim of full OWL support. Keep absent information unknown. Detect cycles and bound traversal. Mark truncated results incomplete. Resolve corrections through the profile's evidence policy. A functional property or a failed shape cannot determine which speaker is authoritative.

Store inferred results separately from asserted graphs. Link each inferred revision to the rule, input revisions and vocabulary version. Require all necessary premises to be readable at the same cutoff. Suppress and recompute conclusions if any required premise loses support. A cached inferred answer obeys the same access checks as a fresh traversal.


### Decide which claims apply

The resolver considers the message, its scope, the extracted graph and earlier supported claims. Record the evidence for each decision, including which earlier revision a correction supersedes. Preserve unresolved alternatives when the evidence is ambiguous. Resolve scope and corrections before ranking or applying a token budget.

Each row starts independently with `e1`, “I prefer flights from SEA.” These are decisions of the example travel profile.

| Later evidence | Expected recall |
| --- | --- |
| “PDX also works.” | SEA and PDX, each with its own evidence. |
| “Use PDX instead of SEA.” | PDX. An authorized read before the correction still returns SEA. |
| “Use PDX for trip 42 only.” | PDX for trip 42 and SEA elsewhere. |
| “I used to prefer PDX.” | No new current preference. The statement alone gives no exact dates. |
| “I no longer have a preference.” | No current preference. The messages remain in history. |
| A second message independently confirms SEA. | One SEA answer with both sources. Removing either source leaves the other. |

**Withdrawing a preference** is new evidence about what the traveler wants. **Retracting a source** invalidates evidence. If the sole source for “instead” is retracted, its effect on SEA also loses support. The travel profile returns SEA again, provided `e1` remains eligible. Other profiles must declare their own conflict policy.

Keep independent derivations separate. A conclusion requiring two sources loses that derivation if either source disappears. A second, independent derivation can still support the conclusion. Record inputs used only for context separately from supporting evidence. When an inference actually consumes a revision, record the inference activity's `prov:used` link to that revision. A search hit alone does not establish use.

### Publish and replay

| Responsibility | Input | Output |
| --- | --- | --- |
| Extractor | Authorized observations and pinned vocabulary | Candidate RDF graphs and source references |
| Resolver | Valid candidates, messages and relevant existing revisions | Supported conclusions and decisions about their applicability |
| Memory writer | Authorized, validated results and expected checkpoint | Immutable revisions, provenance and a new checkpoint in one transaction |
| Indexer and retriever | Committed revisions and authorized query scope | Rebuildable search structures and ranked, source-linked results |

The source-only profile reads messages directly. The RDF worker compiles the installed profile into model instructions and a response schema. Run inference outside the ingestion and publication transactions. Only the built-in attribute mapper accepts explicit scalar updates from structured telemetry. A custom parser cannot supply arbitrary mutations or change the query contract. An embedding provider may supply vectors independently of extraction.

Read observations by commit position, including late arrivals. Keep a checkpoint per workspace, build and input stream. Deduplicate retries by input and output identity and compare the expected checkpoint at publication. Publish an external search generation only after it is complete, by committing its reference with the checkpoint. Crashes leave the prior generation readable subject to current access and retention rules.

When a source is retracted, immediately exclude affected results from reads and caches, including historical and vector reads. Recompute dependent decisions from remaining eligible evidence in commit order. Mark unaffected results `stale` or return `not_ready` until repair finishes. Compare live processing with a rebuild using the same recorded extractions and resolver version. Replaying stored decisions must respect their evidence dependencies. Calling a model again creates a separate derivation.

## Versioned ontology profiles

One event stream can serve several domains. The outer Schema.org Claim always identifies who said what. Its subject matter can be any class declared by a trusted profile, including a class in a private namespace. A purchase, a delivery and a stated intention have different evidence requirements. The model receives the definitions before it sees a question. It never invents permanent classes, actor IDs, permissions or query code.

### How applications extend memory

Declare new concepts, predicates, examples and query capabilities in a versioned profile. The gateway uses the same definition to extract claims and plan queries. Registering arbitrary Python parsers would allow a writer to produce claims that the reader cannot interpret. Additional resolution semantics require an explicit, tested change to the shared implementation. Parser entry points are no longer loaded. For migration, replay the original journal into a new RDF build and check its evidence before activation. The earlier build keeps its original meaning.

### What belongs in a profile

- An immutable name and version identify the RDF vocabulary, SHACL shapes, concepts, field mappings, extraction guidelines, positive and negative examples, and permitted queries. The memory store hashes the complete definition. Changing even a guideline requires a new version. Install the next build beside the active one, replay the journal, inspect rejections and promote only after catching up. Keep the earlier build for rollback.
- Each concept maps a local key to an absolute RDF class, the participant predicate, and a label predicate or named resource. Additional fields map verbatim text to declared predicates. Optional capabilities cover dated actions, recurrence, amounts and distinct identifiers. Only trusted profile files define these mappings. Blackbox validates the declaration before installation and the proposed values again before writing a graph.
- The shared extractor always receives the allowed keys and field semantics. The guided form adds the relevant rules and contrasting examples. Candidate selection prioritizes matching guidance while retaining the full type list. The generic experimental control sees the same schema without the domain instructions or examples. Both use identical publication checks, planning and retrieval. With no matching concept, preserve the attributed message as searchable evidence.
- Source and occurrence dates have distinct meanings. Never count a generated reply as a user event. Store exact quotations and reject unsupported names, dates and fields. Materialize only authorized triples, apply SHACL, and store the graph, evidence, query fields and build checkpoint transactionally. Repeated reports can support one event. Profile identity rules decide which reports can be combined. A conflict must remain visible.
- At read time the planner chooses an allowed operation and terms from the question. The memory store resolves visibility, suppression, authorized actor, task and both time cutoffs first. It runs the chosen operator on the eligible projection before ranking or pagination. Bounded operations include distinct counts, totals, latest and previous states, and elapsed time. Vector and lexical search find supporting text. Read-time interpretations require source quotations and stay out of the graph.

### Extend a business application

The [finance example](../memory/examples/finance.yaml) models posted payments with a transaction ID, explicit currency, amount and counterparty. Two payments of equal value with distinct IDs contribute separately. A repeated posting with the same ID supplies more evidence. Currency conflicts and inconsistent amounts must not yield a precise total. Install the profile with the same gateway and Store APIs used by the [personal profile](../memory/src/blackbox_memory/events.yaml). Additional concepts using these operators need only profile data. New calculation semantics require a reviewed operator. Automatic schema induction and unrestricted model-generated queries are outside this implementation.

The [personal gateway example](../memory/examples/events.yaml) uses schema-only extraction with Gemini 3.8 Flash. It supplies the declared concept keys, field semantics and capabilities on each write. The planner still sees the profile guidance. The writer always checks the profile's evidence and exclusion rules. Applications that need contrasting extraction examples, such as the payment profile, can use guided extraction with the same API. Changing the extraction settings creates a separate build. Reprocess the journal and promote the new build before relying on its results.

### Profile extension limits

A Claim profile supports up to 64 declared concepts and 16 additional string fields per concept. The compiler shows all concept names and the field mapping to the model. It selects at most eight sets of extraction instructions and examples by lexical overlap. The writer checks each field against its concept and evidence, assigns a different scoped IRI to each resource role and validates the resulting asserted graph against SHACL before inference. A typed extraction can still be semantically wrong even if its text and structure validate. Unclassified text remains available to search. Profile changes do not confer access to the journal.

The [integration example](../memory/README.md#configure-a-new-domain) shows the two ways to query payments. A typed plan calculates the total of supported IDs. Graph matching finds postings by counterparty. A restricted total by counterparty requires an explicit filter operator. Currency conversion, credit and debit semantics, account-level permissions and a system of record for balances are separate application concerns.

### Evaluation contract

Run all 500 LongMemEval Oracle IDs with the previous fixed extractor, the generic schema control and the guided profile. Keep the earlier 404/500 result as a separate fixed target. Compare Hindsight on the same questions with its existing adapter. Preserve the exact Blackbox question clock, the standard 20-record and 6,000-character reader budget, and Gemini 3.8 Flash for the reader and MemEval judge. Keep the question, grading metadata, reference and relevance flags away from the writer. Never select the best answer across trials. Report paired gains and losses, incomplete attempts and the effect of evidence visibility. The personal corpus has informed development. Test an independently configured finance application as a separate extension check.

## Event-centric memory

A message is evidence of what a speaker said. A described event can have a different date, subject, place and outcome. Keep the message in the journal and publish one named graph per supported [Schema.org Claim](https://schema.org/Claim). An actor's statement about a friend belongs to that actor's access scope. It does not change the friend's records. A generated reply stays attributed to software and can answer questions about prior advice. Only accepted user statements can contribute to calculations about the user.

### From evidence to events

1. Extract before seeing the question. Preserve the entire accepted turn as attributed evidence for search, including related clauses, questions, prices, and corrections. A statement records what the user said. Only independently supported event excerpts can supply operands for calculations. When an event excerpt covers the entire turn, its text already provides the searchable source. Select exact spans in a single source. Distinguish completed activities and established routines from suggestions and future plans. Preserve other statements as attributed evidence. A span match checks provenance. It cannot establish the truth of a model interpretation.
2. The memory store binds workspace, actor, task, speaker and source. It checks the constrained proposal, constructs the graph, validates local SHACL shapes and publishes its query fields, quads, evidence and commit position together. Multiple claims from one message have separate revision IDs. Retracting a source removes all its contributions, including earlier views. Replay uses the unchanged journal.
3. Keep source time, journal position and occurrence date separate. Resolve today and yesterday against the source's UTC calendar date, never the server's current day. Leave missing occurrence dates unknown. Use report order by source time and then journal position for successive observed states. Avoid inferring the exact day a schedule changed from the day it was reported.

For example the first report describes a weekly activity. A later report establishes a two-week interval. The graph below shows the latter assertion with shortened instance identifiers.

```turtle
@prefix s: <https://schema.org/> .
@prefix prov: <http://www.w3.org/ns/prov#> .
@prefix ex: <https://example.org/> .

ex:claim a s:Claim ;
    s:author ex:traveler ;
    s:text "I play tennis every other week" ;
    s:about ex:activity .
ex:activity a s:Event ; s:name "tennis" ; s:eventSchedule ex:cycle .
ex:cycle a s:Schedule ; s:repeatFrequency "P2W" .
ex:graph prov:wasDerivedFrom ex:observation .
```

Use [MoveAction](https://schema.org/MoveAction) with a destination, [Schedule](https://schema.org/Schedule) for recurring events, [SportsEvent](https://schema.org/SportsEvent) for competition, [ReceiveAction](https://schema.org/ReceiveAction) for acquisitions, and [Event](https://schema.org/Event) for dated participation. A reported fundraising result describes both an event and a [MonetaryAmount](https://schema.org/MonetaryAmount). Do not infer payment from receipt of an object. The authored claim and the attached resources preserve what each speaker reported. These are application mappings to published classes. Query modes and resolution policies belong to the application.

### Retrieval and computation

A planned Claim query returns a reader-ready `context` alongside the structured page. Keep every retrieval pass on one authorized projection. A source must have a visible claim in the active build. Scope conversations by workspace, actor, exact task and session, with suppression, commit and observation cutoffs applied before ranking. A session cannot prove delivery. Explicit type or byte limits retain their narrower structured reads.

#### Search by evidence need

1. Plan from the question and installed vocabulary. In addition to the existing deterministic operations, identify up to four independent evidence needs. Each can describe a search, an optional profile concept, person, literal date phrase and whether multiple sources are needed. A comparison can need both endpoints even when only one is explicit. Generated search phrases guide retrieval only. They never supply facts, scope, arithmetic operands or authorization.
2. Run the original text and vector search alongside structured retrieval. Use the declared concept and role, object labels, profile fields and event time. Resolve relative query phrases against the question clock and source phrases against their own report clock. Match a calendar range without giving it false day precision. Treat missing fields as unknown. Keep ordinary statements eligible and preserve exact deterministic calculations.
3. Check the proposed page for each need. For a missing endpoint, insufficient distinct support or a weak match, perform a bounded targeted search of the same eligible rows using the need's own terms and, when available, embedding. Reserve space for distinct supporting sources before filling from the original ranking. A search match is a candidate, never proof of completeness. Do not invent absent operands, silently sum repeated reports or discard conflicting statements.
4. Render the supported structured fields next to the source, distinguishing speaker, actor, action, object, event date and precision, report date, quantities, units, lower bounds and profile attributes where present. Keep source identity. Combine repeated hits on a turn and retain separate evidence for different events.
5. Spend the reader budget on matched turns across sessions first. Expand around anchors for missing context, neighboring questions and answers, conflicting accounts and exact assistant passages. Use chronological order within each selected conversation and label generated speech. Keep whole source material available for follow-up. Bound the default context at 8,192 cl100k_base tokens. This is a ceiling, not a target. No model-generated draft becomes evidence.

The query path uses the existing Claim projection, support IDs and embedding space. No new ingestion schema, customer-specific branches or labels from a benchmark are required. A finance profile can supply a transfer type, counterparties and currency through the same query and evidence path.

The date resolver is shared by RDF publication and read-time calendar hints. Ground exact day and week offsets and previous weekdays in the source UTC day. An approximation, a contradictory weekday or an unsupported date must not supply a precise operand. Persist supported typed dates through the declared time property. The query processor can also link exact date phrases to quoted endpoints when the events have different types or only a statement exists. Compute differences in calendar days and whole weeks with remainder from those verified dates. Label them as derived, distinct from the spacing between messages. Never persist an inferred interpretation as an observed occurrence.

Blackbox maps a question to a bounded typed query or ordinary search. The planner sees only the question. It cannot supply SQL, identity, permissions, evidence, amounts, result values or dates for arithmetic. The memory store evaluates the query over the authorized projection before vector ranking, the page limit and the reader's character budget. Restrict the eligible set by workspace, actor, task, active build, source suppression, journal cutoff and observation cutoff. Never persist an aggregate as an independent assertion. Its support is the contributing revisions for that read.

| Intent | Inputs | Resolution |
| --- | --- | --- |
| Current state or previous and current | Same subject and activity or move | Select chronologically distinct states and preserve their sources |
| Distinct participation | Confirmed competitive activities | Count distinct normalized activity names, retaining independent evidence |
| Fundraising total | Completed events with beneficiary and amount | Group repeated evidence by event identity, then sum once per event using decimal arithmetic. Never deduplicate by amount alone. Expose lower bounds and ambiguous totals. |
| Elapsed calendar time | One occurrence and question date, or two named occurrences | Subtract resolved dates. Report whole weeks and remaining days where applicable. |
| Other factual, preference or assistant queries | Dated excerpts with role attribution | Search attributed turns and typed excerpts, preserving speaker identity and the path to the original message |

For SQLite and PostgreSQL, reuse the tables in the [query reference](agent-memory-queries.md). Store the canonical typed projection in `am_claim_revision.value`, reader text in `content` and source IDs in `am_support`. Use the same projection to build `am_graph`, `am_quad` and `am_term`. Its normalized names are scoped grouping keys, never global identity assertions. No extra Parquet reads are needed. A complete calculation over extracted events cannot prove capture completeness. Require evidence inspection for ambiguous names, conflicting amounts or unclear dates. This design covers bounded personal histories. Large histories require measuring the cost of loading the eligible projection.

### Using dates and preferences at recall

The Blackbox planner distinguishes a new recommendation from a request to recall a prior answer. A recommendation can use personal constraints, prior choices and interests expressed in the user's own words. The model selects verbatim support in the authorized page and proposes a suggestion. The gateway checks the quoted text against the cited user records. It labels the suggestion as an inference in the response and never stores it as an asserted preference. A matching quotation supports inspection, but cannot guarantee the suggestion is appropriate.

For chronology questions, a typed calculation takes precedence. Otherwise Blackbox selects relevant user quotations and orders them by report time. It resolves relative day and week expressions against each source's UTC date, keeping approximate language and the original quotation. For elapsed-time questions about two events, exactly two distinct report dates also yield a labeled interval between the reports. Use the stated event dates when they differ. A report date alone does not prove when an event occurred. A separate, labeled temporal interpretation can connect dates and estimate an interval when the evidence supports an inference. It must retain uncertainty and stays outside the asserted graph. An explicit weekday that conflicts with a relative offset prevents a precise date annotation. Both kinds of derived context use the existing response budget, leave the original items intact and depend only on the visible page. A missing or invalid citation cannot become an answer.

An explicit `as_of` always excludes observations after that instant. If an application has only a calendar date, it can supply the last nanosecond of that UTC day. For comparisons, report this separately from the exact timestamp policy and keep the reader and judge fixed.

### Supported interpretation boundaries

The shared example handles English text with explicit dates, today and yesterday, and daily, weekly, fortnightly or monthly recurrence. For an omitted year it chooses the most recent matching past calendar date. The gateway accepts the original user and generated messages as source material. Generated replies remain attributed excerpts. The user-side extractor proposes quotations and task-specific fields. Unclassified text can remain a plain quotation. Verbatim matching, speaker checks and SHACL reject structural errors. An extraction model can still misunderstand attribution or miss an event.

The resolver groups activity names with limited spelling and article normalization. It compares reports within a task before considering actor defaults. Unknown competing dates, conflicting states in one observation and ambiguous payment identity limit precision. For reported fundraising, it groups explicit dollar amounts by beneficiary, task and date, retaining repeated evidence. Differently worded reports of the same nominal contribution can only support a conservative bound. Do not treat that bound as an exact total. These rules do not establish identity across people with the same name.

A calculation includes supporting event and revision IDs. Pagination affects the displayed rows. The caller can request an individual revision's graph and evidence through the normal authorized read. With a byte budget, the computed text consumes budget first. Unmatched requests use the evidence search path. The gateway plans only for an active event build and checks the planned build again when reading. The earlier build stays readable during replay.

## Storage and retrieval

Blackbox stores claims, RDF graphs and supporting evidence in a dedicated SQLite or PostgreSQL database. It calculates answers at read time. A memory can outlive the session that produced it. Both a ten-year-old preference and today's trip exception need indexed access. See the [table schemas and runnable queries](agent-memory-queries.md) for the two trips.

| Store | Durable data | When a reader uses it |
| --- | --- | --- |
| SQLite or PostgreSQL | Message order and visible text, claim revisions, RDF terms and quads, vocabulary versions, shapes, permissions, evidence links, full-text indexes and FAISS manifests | Every read, including the final batch of ranked results |
| DuckLake Parquet | Original traces, logs, documents and large payloads | Explicit evidence expansion, replay of original inputs and bulk analysis |
| FAISS | A derived search index with compressed codes, codebooks, centroids and integer labels | Semantic search within a permitted set of revisions |

Keep the SQL tables separate from DuckLake's internal catalog. Store short, self-contained passage text with its document and revision references. Ordinary recall reads no Parquet files. A source reference can lead to a separate authorized read of the original.

### Choose a query method

1. Bind the workspace and principal from authentication. Intersect the principal's grants with any delegation to the agent. A request can narrow this scope.
2. Select supported revisions for the requested subject, task, profile and time. Resolve defaults, exceptions and conflicts before applying a limit. Include mandatory rules even if they have low text similarity.
3. Use indexed SQL for identifiers, history, typed graph patterns and time. Use full text for words or phrases. For similarity, search eligible labels in FAISS. Search personal and shared knowledge separately when both matter.
4. Combine the ranked lists by rank and deduplicate by revision. For example, use the sum of `1 / (60 + rank)` across lists, starting at rank one. Keep conflicting facts and their scopes visible. Reserve space for each requested audience.
5. Batch-fetch the exact revisions from SQL in rank order. Check current access and source suppression again before release. Apply the response budget and report truncation. A caller can follow the citations with `get`.

For "book my usual flight for trip 42 under our travel policy", the graph selects PDX. The company rule on cabin class comes from a separate authorized policy lookup. Semantic search can find relevant guidance. If a rule prohibits PDX, report the conflict and keep the traveler's preference unchanged.

### Protect personal and shared memory

Distinguish the caller, the subject of a fact, its audience and the task where it applies. Alice's assistant can have fewer rights than Alice. Treat producer-supplied `user.id` and task attributes as assertions. Require an authenticated application mapping or delegation for the subject, task and audience at ingestion and publication. Exclude unverified assertions from private history and derivations. New personal records are private. A team, project or organization receives access through an explicit grant. Publishing a shared procedure requires an authorized action and approved sources.

Local mode assumes one trusted principal. Keep memory tables and FAISS files inaccessible to ordinary SQL clients. [Raw trace readers](../README.md#query-your-sessions), including direct DuckLake access, can bypass memory filters. Restrict these credentials to trusted roles within the data domain. Apply equivalent source checks or isolate workspaces for shared Explorer, MCP, Grafana, plugin and export access.

Check access before every graph hop, search, expansion and export. For an ordinary derived revision, require access to every necessary input of at least one surviving derivation. Return only visible evidence. Bind the text, triples, snippets and compressed code to that revision. A public fact cannot authorize details taken from a private source. Evaluate each correction through its visible support. A private decision cannot close a shared interval for other readers.

Enforce current revocation, deletion and source invalidation even on historical reads. Cache only stable revision IDs. Key eligibility by workspace, principal, delegation, build, scope, time cutoffs, policy version and suppression epoch. Map IDs to labels only for the pinned generation. Recheck the versions against fresh state before returning a page or committing worker output. If a change could alter the answer, repeat the affected read or deny it. Never reveal hidden IDs, counts or scores. Audit access and publication. Track physical erasure separately across source snapshots, SQL rows, search artifacts, backups and caches.

### Locate original evidence after compaction

Keep [TheLake's time-bounded trace layout](https://github.com/softprobe/thelake/blob/30062b5f856c02d582af00fb52f140bbd9aae07b/docs/architecture/event-time-layout.md). Resolve the evidence ID in SQL to the signal, persisted row timestamp, session, trace, span and event keys. A nested event at 00:01 can belong to a span that started at 23:59 the previous day. Use the parent row's timestamp for pruning and the nested event ID for selection. For a log without trace or span IDs, match `sp.event.id` in the attributes and verify the accepted digest. Group requests by UTC day. Use TheLake's checked engine with finite lower and upper timestamp bounds.

For a separate document table, store an immutable logical block and sequence number in the source locator. Partition by block and sort by sequence. Bind the block, a narrow sequence range and exact IDs in each batch. Query the logical table at one snapshot so DuckLake applies file visibility and deletes. Limit expansion by blocks and bytes. Scattered IDs can still touch many files.

[DuckLake row IDs survive file moves](https://ducklake.select/docs/stable/duckdb/advanced_features/row_lineage), but an ID filter alone gives no file-read bound. [Compaction](https://www.ducklake.select/docs/stable/duckdb/maintenance/merge_adjacent_files) can change every file path. No SQL citation or FAISS label stores a path, row group or offset. Compaction alone requires no index update.

### Build and recover semantic search

Use one index per workspace, build and embedding space. A space pins the model revision, input format, document and query modes, dimensions, normalization and metric. Keep the exact permitted input text or a deterministic rendering of retained revision fields. Record the input digest. If a provider retires a model, create a new space and rebuild before switching queries.

Train FAISS IVF-PQ on a representative authorized sample. During training and indexing, compute full vectors in bounded batches and discard them after use. **Persist no full embeddings in SQL or Parquet.** For normalized 768-dimensional float32 vectors, evaluate 256-byte PQ codes with 256 subquantizers of 8 bits each and 8-byte labels. The original vector uses 3,072 bytes. Budget separately for dictionaries, the direct map and SQL. Measure filtered recall before choosing code size and probe count. If training data is insufficient, expose that gap and keep graph and text reads available.

- For small authorized sets, resolve dense labels in SQL and use [FAISS DirectMap](https://github.com/facebookresearch/faiss/wiki/Special-operations-on-indexes) to reconstruct and score those approximate vectors. No original vector is required.
- For large sets, probe the nearest lists with a [FAISS ID selector](https://github.com/facebookresearch/faiss/wiki/Setting-search-parameters-for-one-query). Sparse filters can leave too few results. Probe more lists within budget or report incomplete search. Filtering a global top ten afterward can miss all of a user's records.

Publish a complete, immutable generation. Stage changes against a private copy or rebuild from all retained, searchable revisions. Include superseded revisions needed for historical queries. Assign dense labels with `add` and construct the direct map before saving. Verify the artifact checksum, label mapping and coverage before atomically activating the SQL manifest. Pin the generation and matching map for each reader. Retain the old pair until readers finish. Recheck live suppression even when the artifact is stale. Report coverage separately for the resolver and semantic index. Index coverage ends at the last contiguous resolver position with all required jobs complete. Expose gaps and permanent failures. Do not advance past a missing job. Enforce `min_commit` on every required path.

On restart, [load a trusted snapshot](https://github.com/facebookresearch/faiss/wiki/Index-IO%2C-cloning-and-hyper-parameter-tuning) with its matching map. Restore the last verified pair after corruption. Use its coverage cursor and replay all later work, including jobs marked complete for a lost generation. Return `not_ready` while required coverage lags. If no usable pair survives, re-embed retained inputs and train a new generation. This costs provider calls and recovery time. PQ reconstruction is approximate. Exact reranking, exact offline evaluation and retraining require new full vectors. A new embedding run need not reproduce the old scores.

## Framework compatibility

Framework adapters translate native lifecycle operations. An [OpenAI session](https://openai.github.io/openai-agents-python/ref/memory/session/) needs ordered reads, batch append, pop and clear. A [LangGraph store and checkpointer](https://docs.langchain.com/oss/python/langgraph/persistence) handle different state and recovery contracts. For example, an OpenAI session may supply `e1` and a LangGraph application may supply `e2`. With the same authorized traveler and workspace, both can recall the trip exception through MCP. Each framework retains its own recovery state. Test retries, interruption and restart against the native contract before advertising an adapter.

## Learning from execution feedback

See the [learning graph and replay protocol](memory-learning.md) for scoped
outcomes, temporal validation, provenance and counterexamples.

## Benchmark plan

Freeze the existing RDF message release and compare the event profile against that build, Mem0, Graphiti and Hindsight. Use fresh isolated stores, identical histories, models, budgets and the original judge. Reuse the travel profile as a regression control. Pass the public question date as the event query clock. Keep ranked candidates, calculation evidence, rendered reader input and answers locally. Publish only numeric outcomes and an audit of disputed grades. Separate a missed extraction, missing candidate, clipped evidence, incorrect calculation and reader error. The six diagnosed questions motivated the design and cannot estimate held-out generalization.

Use the [memory benchmark runner](../memory/benchmarks/README.md) to compare the working tree with the message RDF release and other providers. Its profile audit pairs the fixed event release, schema-only extraction, guided extraction and Hindsight by question ID.

### Compare memory systems

Use [MemEval](https://github.com/ProsusAI/MemEval) for dataset normalization and scoring. Pin the [Mem0](https://github.com/mem0ai/mem0), [Graphiti](https://github.com/getzep/graphiti) and [Hindsight](https://github.com/hindsightai/hindsight) open-source versions. Distinguish Graphiti from managed Zep. Include a lexical baseline, dense retrieval and full history where the context fits. Report any changes to the upstream adapters, prompts, models and judges.

| Evaluation | What it tests | Primary outcome |
| --- | --- | --- |
| [LongMemEval](https://github.com/xiaowu0162/LongMemEval) | User and assistant facts, preferences, updates, time, multi-session questions and abstention | Binary judge accuracy per category, with token F1 as a diagnostic |
| [LoCoMo](https://github.com/snap-research/locomo) | Long dialogues, temporal questions and reasoning across turns | Answer F1 and judged accuracy by question type |
| [GroupMemBench](https://github.com/UCSB-NLP-Chang/GroupMemBench) | Multiple speakers, audience-specific wording, terminology and belief updates | Asker-specific accuracy and wrong-speaker attribution |
| [STATE-Bench](https://github.com/microsoft/STATE-Bench) agent learning track | Apply prior experience in enterprise workflows, starting with travel | Task success, policy compliance and final database state |
| [MemoryArena](https://arxiv.org/abs/2602.16313) and [LongMemEval-V2](https://github.com/xiaowu0162/LongMemEval-V2) | Interdependent tasks and learning from execution histories | Task completion and environment-specific answers |
| Blackbox contract cases | Alternative, replacement, exception, withdrawal, lost support, late facts, two users, changed grants and replay | Exact applicable set, source IDs, historical reads and isolation |

Start with a reproducible, category-balanced LongMemEval oracle sample and a separate travel diagnostic. The oracle split supplies evidence sessions without the full distractor history. It checks integration and answer quality under favorable conditions. Run the full cleaned S split and held-out enterprise cases before making comparative claims. Use the official runner where MemEval lacks a benchmark.

### Isolate the contribution of ontology

1. Compare lexical, vector and combined retrieval on the same visible source text.
2. Add extracted facts without graph expansion. Repeat with typed extraction and SHACL checks. Count incorrect types, rejected facts and missing evidence.
3. Add scoped identity resolution, then graph paths, temporal decisions and explicit entailments one at a time. Include unseen labels, overlapping names and contradictory messages. Remove each component from the complete build to check interactions.
4. Compare graph-only answers with graph plus text and vector retrieval. Measure incremental gains by query family. Compare PQ with transient exact neighbors separately to isolate compression loss.

Use the same evidence and recorded extractions when varying only retrieval. When varying extraction, measure the complete write and read path. Freeze schemas and prompts before test queries. Keep a held-out domain to catch vocabulary overfitting. Give each competitor the same source roles, dates, permissions and applicable task metadata. Record any lack of native support.

### Score and report

For the Muse Glimmer 1.5 xhigh comparison, freeze all 500 cleaned S histories, ingestion builds and document embeddings. Re-plan Blackbox queries and render the adaptive evidence without generated drafts. Submit each complete prompt using the same AMB instructions, day cutoff, 98,304-token window, 32,768-token generation allowance, sampling configuration and judge as the original full-context replay. Reuse the prior Blackbox, Synap and Hindsight answers and grades only after verifying IDs, reference and protocol. Report paired differences, evidence coverage, abstention and input lengths. Changes to retrieval and presentation are evaluated together. A separate ablation is required to attribute any gain to one change.

LongMemEval-S uses the cleaned 500 histories with distractors. Freeze all IDs and keep the question and labels out of ingestion. Compare Blackbox and the archived Hindsight retrieval on the same 8,192-token limit, AMB prompts, Gemini 3.8 Flash reader and Gemini 2.5 Flash-Lite judge. Use the full supplied day for the date-only comparison. Report the exact Blackbox clock separately and reuse identical prompts. Report all rejections, paired outcomes and per-category scores. This evaluates answers on the given retrieval, not relative provider throughput. Keep historical Oracle scores separate.

Use a fresh store per history. Keep the answer model, question, evidence cutoff, context budget and judge fixed. Record system-specific extraction and embedding settings. Deliver evidence chronologically without passing answers, evidence labels or future turns to the memory system. Separate missing answers from failed calls and publish denominators. Never treat an adapter error as a correct abstention.

Report paired question results, macro scores, latency percentiles, indexing lag, tokens, model costs, storage and recovery time. Include uncertainty clustered by independent history and repeat stochastic runs before ranking systems. Trace errors to extraction, identity, resolution, retrieval or answer generation. Manually review judge disagreements. Flag any unauthorized disclosure as a release blocker regardless of average accuracy. A small pilot cannot establish enterprise isolation or a winner.


## Delivery sequence and acceptance tests

1. **History and evidence.** Normalize two independent framework exports. Verify [OTLP success and partial-success responses](https://opentelemetry.io/docs/specs/otlp/), native event names, stable IDs and lossless content. Exercise immediate first read, duplicate export, conflicting retry, concurrent append, crash after commit and paging past 1,000 unrelated tool spans. Confirm a missing receipt never becomes confirmed speech.
2. **Source retrieval.** Ship the three reads with the simple profile and equivalent MCP results. Replay the two-trip example with a second traveler. Check scope, exact source references, page stability, token limits, late events and stale indexes on SQLite and both [PostgreSQL workspace configurations](../README.md#verification).
3. **Ontology and validation.** Parse the TriG dataset and validate the named graph with the Turtle shapes. Reject a missing departure, a second airport on one flight and a non-airport. Separately reject a valid graph for an unauthorized actor. Follow invalid output with a valid request from another traveler and verify that processing continues. Accept two independent valid requests. Exercise every row in [the travel cases](#decide-which-claims-apply).
4. **Evidence and replay.** Retract the correction before processing, after publication and before rebuilding. Require identical visible answers and sources for all three schedules, including when another source survives. Verify a withdrawal preserves history. The original inference must still identify the exact revision used, subject to access and retention.
5. **Independent changes.** Hold extraction and resolution fixed while changing the vocabulary version, then hold the vocabulary fixed while changing extraction guidance. Compare each build with source-only recall. Interrupt publication and retry. Require stable prior revisions, no duplicate claims and unchanged producers.
6. **Enterprise search.** Run the [query examples](agent-memory-queries.md) on SQLite and PostgreSQL. Test overlapping grants, a revoked team membership during retrieval, cross-workspace ID collisions and a hidden correction. Verify that a historical cursor cannot bypass current authorization.
7. **Storage and recovery.** Count Parquet reads for ordinary recall and require zero. Expand a cited nested event across midnight before and after compaction. Interrupt index publication, restore a matching snapshot, then test reconstruction from retained text after losing both index and backup. Measure recovery time and re-embedding cost.
8. **Filtered recall.** Compare both FAISS methods with a transient exact baseline. Include sparse grants, label reuse after revocation, direct map restoration and historical queries after a rebuild. Verify a superseded revision remains readable, a revoked one disappears and expired payloads preserve authorized references.

Measure time from commit to first visible message, p95 retrieval latency, indexing lag, evidence recall, incorrect attribution, task completion and model cost per profile. Keep the retrieval budget, evidence cutoff and answering model fixed when comparing algorithms. A faster query that loses the exception fails the travel example.
