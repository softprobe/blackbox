# Memory tables and queries

This reference describes the [Blackbox agent storage proposal](agent-storage.md#storage-and-retrieval). It describes proposed SQL tables and queries for Blackbox memory. See the [memory store reference](../memory/storage.md) for the implemented tables and Python API. The examples use the same traveler, task and evidence as the [RDF example](agent-storage.md#use-an-existing-vocabulary).

| Question | Method | Read path |
| --- | --- | --- |
| What did the traveler say before this turn? | `history` | SQL by session and position, after delivery checks |
| What happened across visits on trip 42? | `history` per session, `recall` for the task | SQL by actor, task, episode and commit range |
| Show this revision or the source message. | `get` | SQL by opaque ID, with optional bounded DuckLake expansion |
| Why did the agent use PDX? What else used that message? | `get` | SQL derivation, reverse support and inference usage links |
| Who or what does this name identify? | `recall` | Scoped aliases, entity types and external keys |
| Which defaults, exceptions, instructions and policies apply? | `recall` | SQL graph pattern, typed values and applicable decisions |
| Who prefers SEA? Which team owns the affected service? | `recall` | Reverse edges and bounded joins over visible graphs |
| What changed? What applied then? What was known then? | `recall` | Valid time, recorded time, conflicting revisions and evidence |
| Find the exact error code or phrase. | `recall` | Exact field or full text with phrase verification |
| Find similar incidents or procedures like this document. | `recall` | Embed the query or authorized excerpt, search FAISS, fetch SQL revisions |
| Combine my preferences with relevant team policy. | `recall` | Separate permitted searches, then merge lexical and semantic ranks |
| What did I say, without a model? | `recall` with `simple` | Visible SQL message text and optional source expansion |
| What vocabulary is installed? Which inputs changed? | Internal metadata and processing | Versioned definitions and ordered SQL cursors |
| Count, audit, export or expire records. | Administrative reads | Authorized SQL relations or bounded DuckLake analysis |

Combine the filters. For instance, a similar incident last quarter requires a time range, a type, an audience and semantic ranking. Use complete relations for counts and absence checks. Approximate neighbors cannot establish either.

## Logical schemas

The writer reserves workspace-unique, opaque record handles across kinds and builds. Resolve a handle to its kind, original build and local key before lookup. Preserve the mapping when a build retires. The examples use disjoint event and revision IDs.

Each row belongs to a workspace. Include `ws` in every key, join and foreign key. For derived records, include the profile build as well. Use a dedicated application schema or database. Leave DuckLake catalog tables under DuckLake's control.

The table lists keys first. Identifiers and IRIs use `TEXT`. Positions, term IDs, labels, generations and UTC nanoseconds use `BIGINT`. Intervals include the lower bound and exclude the upper bound. An unknown date stays unknown. An open upper bound represents an ongoing interval.

| Relation | Key within workspace | Other columns and constraints |
| --- | --- | --- |
| `ontology` | `iri, version` | `format, definition, digest`. Immutable vocabulary artifact. |
| `shape` | `iri, version` | `turtle, digest`. Versioned SHACL shapes. |
| `build` | `build_id` | `profile, ontology_iri, ontology_version, shape_iri, shape_version, extractor, resolver`. Pin each version. |
| `membership` | `principal, audience` | `policy_version, valid_from, valid_to` for the current grant. Retain changes in the audit log. |
| `access_grant` | `audience, resource, permission` | `policy_version, valid_from, valid_to`. Include private audiences and delegated restrictions. |
| `record_handle` | `handle` | `kind, build_id, local_id`. Events have no build. A handle never changes its target. |
| `suppression` | `kind, handle` | `epoch, recorded_at, reason`. Advance the workspace suppression epoch in the same transaction. |
| `observation` | `event_id` | `position, actor, task, session_id, kind, body, receipt_for, source_time, recorded_at, digest`. Unique workspace position. |
| `source_locator` | `event_id` | `signal, row_time, trace_id, span_id, nested_id` or `block_id, payload_seq` for a document. |
| `term` | `term_id` | `kind, lexical, datatype_iri, language, blank_scope`. Unique canonical RDF term, with blank nodes local to an import. |
| `revision` | `build_id, rev` | `graph_iri, actor, task, content, recorded_at`. Unique `rev` and `graph_iri` across workspace builds. One immutable named graph per revision. |
| `quad` | `build_id, rev, s, p, o` | Three term references. The revision identifies the graph. Predicates are IRIs. |
| `decision` | `build_id, decision_id` | `rev, scope, valid_from, valid_to, known_from, known_to, disposition, prior_rev`. Preserve alternatives and the support for each decision. |
| `derivation` | `build_id, run_id` | `output_kind, output_id, activity_iri, processor_version, recorded_at`. Output is a revision or decision. |
| `support` | `build_id, run_id, input_kind, input_id` | `role, recorded_at`. Distinguish required evidence from context. Index the reverse direction. |
| `inference_use` | `inference_id, build_id, rev` | `position, recorded_at` when the application supplied the revision. |
| `checkpoint` | `build_id, stream` | `through_position`. Compare and advance atomically with results or durable rejection. |
| `embedding_space` | `space_id` | `model_version, input_format, query_mode, document_mode, dimensions, normalization, metric`. |
| `index_job` | `build_id, space_id, rev` | `input_digest, position, status`. Queue with the revision. Recreate the input from retained text. |
| `generation` | `build_id, space_id, gen` | `artifact_uri, checksum, through_position`. Immutable after verification. |
| `active_index` | `build_id, space_id` | `gen` references one verified generation. |
| `label_map` | `build_id, space_id, gen, label` | `rev`. Unique reverse lookup within the generation. A passage has its own revision. |

The application projects provenance through [PROV-O](https://www.w3.org/TR/prov-o/). A derivation requires all of its required inputs. Independent derivations are alternatives. Use current permissions and suppression status on each path. Full embeddings exist only during computation. FAISS snapshots contain compressed codes and the trained index.

## Executable example

Run the SQL blocks in order on one fresh SQLite or PostgreSQL connection. For SQLite, enable `PRAGMA foreign_keys = ON` on each connection before any transaction. The examples use a small projection of the schemas above. The temporary tables contain test data for one principal. The workspace is `demo`, the build is `travel@2` and the authorized traveler is `traveler-7`. Bind values in application queries. The fixed values below make the results reproducible.

### Tables and indexes

```sql
CREATE TABLE revision (
	ws TEXT NOT NULL, build_id TEXT NOT NULL, rev TEXT NOT NULL, graph_iri TEXT NOT NULL,
	actor TEXT NOT NULL, task TEXT, content TEXT NOT NULL, recorded_at BIGINT NOT NULL,
	PRIMARY KEY (ws, build_id, rev), UNIQUE (ws, rev), UNIQUE (ws, graph_iri)
);
CREATE TABLE term (
	ws TEXT NOT NULL, term_id BIGINT NOT NULL, iri TEXT NOT NULL,
	PRIMARY KEY (ws, term_id), UNIQUE (ws, iri)
);
CREATE TABLE quad (
	ws TEXT NOT NULL, build_id TEXT NOT NULL, rev TEXT NOT NULL, s BIGINT NOT NULL, p BIGINT NOT NULL, o BIGINT NOT NULL,
	PRIMARY KEY (ws, build_id, rev, s, p, o),
	FOREIGN KEY (ws, build_id, rev) REFERENCES revision (ws, build_id, rev),
	FOREIGN KEY (ws, s) REFERENCES term (ws, term_id),
	FOREIGN KEY (ws, p) REFERENCES term (ws, term_id),
	FOREIGN KEY (ws, o) REFERENCES term (ws, term_id)
);
CREATE INDEX outgoing ON quad (ws, build_id, s, p, o, rev);
CREATE INDEX by_property ON quad (ws, build_id, p, o, s, rev);
CREATE INDEX incoming ON quad (ws, build_id, o, p, s, rev);
CREATE INDEX by_actor ON revision (ws, build_id, actor, task, recorded_at);
CREATE TABLE observation (
	ws TEXT NOT NULL, event_id TEXT NOT NULL, actor TEXT NOT NULL, session_id TEXT NOT NULL,
	position BIGINT NOT NULL, recorded_at BIGINT NOT NULL, body TEXT NOT NULL,
	PRIMARY KEY (ws, event_id), UNIQUE (ws, position)
);
CREATE INDEX by_session ON observation (ws, actor, session_id, position);
CREATE TABLE label_map (
	ws TEXT NOT NULL, build_id TEXT NOT NULL, space_id TEXT NOT NULL, gen BIGINT NOT NULL, label BIGINT NOT NULL, rev TEXT NOT NULL,
	PRIMARY KEY (ws, build_id, space_id, gen, label),
	UNIQUE (ws, build_id, space_id, gen, rev),
	FOREIGN KEY (ws, build_id, rev) REFERENCES revision (ws, build_id, rev)
);
```

### Two visits and two named graphs

The first request is a default. The second applies to trip 42. The example loads just the IRI edges needed for the lookup. The writer validates the complete [SHACL input](agent-storage.md#validate-a-request) before publication. A full build includes the person, flight and airport types and the airport code literals.

```sql
INSERT INTO observation VALUES
	('demo', 'e1', 'traveler-7', 's1', 80, 177, 'I prefer flights from SEA.'),
	('demo', 'e2', 'traveler-7', 's2', 81, 179, 'For trip 42 only, fly from PDX.');
INSERT INTO revision VALUES
	('demo', 'travel@2', 'claim-16-r1', 'https://example.org/workspaces/demo/claim-16-r1',
	 'traveler-7', NULL, 'Prefer SEA.', 178),
	('demo', 'travel@2', 'claim-17-r1', 'https://example.org/workspaces/demo/claim-17-r1',
	 'traveler-7', 'trip-42', 'Use PDX for trip 42 only.', 182);
INSERT INTO term VALUES
	('demo', 1, 'https://schema.org/agent'),
	('demo', 2, 'https://schema.org/object'),
	('demo', 3, 'https://schema.org/departureAirport'),
	('demo', 4, 'https://example.org/workspaces/demo/traveler-7'),
	('demo', 5, 'https://example.org/workspaces/demo/request-1'),
	('demo', 6, 'https://example.org/workspaces/demo/desired-flight-1'),
	('demo', 7, 'https://example.org/workspaces/demo/SEA'),
	('demo', 8, 'https://example.org/workspaces/demo/request-2'),
	('demo', 9, 'https://example.org/workspaces/demo/desired-flight-2'),
	('demo', 10, 'https://example.org/workspaces/demo/PDX'),
	('demo', 11, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'),
	('demo', 12, 'https://schema.org/WantAction');
INSERT INTO quad VALUES
	('demo', 'travel@2', 'claim-16-r1', 5, 11, 12),
	('demo', 'travel@2', 'claim-17-r1', 8, 11, 12),
	('demo', 'travel@2', 'claim-16-r1', 5, 1, 4),
	('demo', 'travel@2', 'claim-16-r1', 5, 2, 6),
	('demo', 'travel@2', 'claim-16-r1', 6, 3, 7),
	('demo', 'travel@2', 'claim-17-r1', 8, 1, 4),
	('demo', 'travel@2', 'claim-17-r1', 8, 2, 9),
	('demo', 'travel@2', 'claim-17-r1', 9, 3, 10);
INSERT INTO label_map VALUES
	('demo', 'travel@2', 'travel-text', 9, 0, 'claim-16-r1'),
	('demo', 'travel@2', 'travel-text', 9, 1, 'claim-17-r1');
```

### Authorization and time

The examples use request-local relations as **test inputs**. These lists stand in for the policy and support checks in the [access contract](agent-storage.md#protect-personal-and-shared-memory). Never accept the lists from a client or reuse them across requests on a pooled connection.

For a live request, bind the authenticated workspace, principal, delegation and policy version. Select decisions valid at `as_of` and recorded at `known_at`. Check current access to the revision and at least one complete derivation. Exclude invalidated inputs and disallowed scopes. Include only confirmed dialogue in history. The example has two user messages, a single input per revision and no end dates. Positions 80 and 81 order the evidence. Recording positions 177 and 179 place the observations in the workspace publication order. The derived revisions appear at 178 and 182. At `known_at = 180` the second message is visible but its claim is still pending.

- `visible_event` contains the authorized messages and citations. Both are confirmed user messages here. In production apply delivery rules separately for history.
- `readable_revision` contains authorized, supported revisions, even those superseded. Its source IDs already passed an independent permission check. In production join the permitted support paths for multiple sources.
- `permitted_decision` holds the two permitted positive decisions. The example uses 1000 and 2000 as synthetic effective times in nanoseconds. The profile resolves withdrawals and other overrides before this step.
- `applicable_revision` selects candidates at effective time 3000 and recording position 182, before task precedence. The parameterized graph query evaluates the same conditions at different cutoffs.

```sql
CREATE TEMP TABLE visible_event (
	ws TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY (ws, event_id)
);
CREATE TEMP TABLE readable_revision (
	ws TEXT NOT NULL, build_id TEXT NOT NULL, rev TEXT NOT NULL, source_id TEXT NOT NULL,
	PRIMARY KEY (ws, build_id, rev)
);
INSERT INTO visible_event VALUES ('demo', 'e1'), ('demo', 'e2');
INSERT INTO readable_revision VALUES
	('demo', 'travel@2', 'claim-16-r1', 'e1'),
	('demo', 'travel@2', 'claim-17-r1', 'e2');
CREATE TEMP TABLE permitted_decision (
	ws TEXT NOT NULL, build_id TEXT NOT NULL, rev TEXT NOT NULL,
	valid_from BIGINT NOT NULL, valid_to BIGINT, known_from BIGINT NOT NULL, known_to BIGINT,
	PRIMARY KEY (ws, build_id, rev, known_from)
);
INSERT INTO permitted_decision VALUES
	('demo', 'travel@2', 'claim-16-r1', 1000, NULL, 178, NULL),
	('demo', 'travel@2', 'claim-17-r1', 2000, NULL, 182, NULL);
CREATE TEMP VIEW applicable_revision AS
SELECT v.* FROM readable_revision v JOIN permitted_decision d USING (ws, build_id, rev)
WHERE d.valid_from <= 3000 AND (d.valid_to IS NULL OR 3000 < d.valid_to)
	AND d.known_from <= 182 AND (d.known_to IS NULL OR 182 < d.known_to);
```

### History by session

`history(session_id="s2", user_id="traveler-7", limit=20)` returns `e2`. Use the pinned commit as the upper bound. Older pages also require `position < before_position`.

```sql
SELECT * FROM (
	SELECT e.event_id, e.position, e.body
	FROM observation e JOIN visible_event v USING (ws, event_id)
	WHERE e.ws = 'demo' AND e.actor = 'traveler-7'
		AND e.session_id = 's2' AND e.position <= 81
	ORDER BY e.position DESC LIMIT 20
) page ORDER BY position;
```

### Recall by graph pattern and task

The travel profile gives an applicable task request precedence over defaults for the same question. Resolve the predicate and traveler IRIs through `term` once. Here `1`, `2`, `3` and `4` identify agent, object, departure airport and traveler. Terms `11` and `12` restrict the request to `rdf:type schema:WantAction`. Join all edges inside the same named graph. A task instruction about a meal cannot suppress the departure default.

```sql
WITH request(task_id, known_at, as_of) AS (VALUES ('trip-42', 182, 3000)),
candidates AS (
	SELECT r.rev, r.task, airport.iri, v.source_id
	FROM revision r
	JOIN readable_revision v USING (ws, build_id, rev)
	JOIN permitted_decision b USING (ws, build_id, rev)
	JOIN quad t USING (ws, build_id, rev)
	JOIN quad a USING (ws, build_id, rev)
	JOIN quad f USING (ws, build_id, rev)
	JOIN quad d USING (ws, build_id, rev)
	JOIN term airport ON airport.ws = r.ws AND airport.term_id = d.o
	CROSS JOIN request q
	WHERE r.ws = 'demo' AND r.build_id = 'travel@2' AND r.actor = 'traveler-7'
		AND r.recorded_at <= q.known_at AND (r.task IS NULL OR r.task = q.task_id)
		AND b.valid_from <= q.as_of AND (b.valid_to IS NULL OR q.as_of < b.valid_to)
		AND b.known_from <= q.known_at AND (b.known_to IS NULL OR q.known_at < b.known_to)
		AND t.p = 11 AND t.o = 12 AND t.s = a.s
		AND a.p = 1 AND a.o = 4 AND f.s = a.s AND f.p = 2
		AND d.s = f.o AND d.p = 3
)
SELECT rev, iri, source_id FROM candidates
WHERE task IS NOT NULL OR NOT EXISTS (
	SELECT 1 FROM candidates WHERE task IS NOT NULL
)
ORDER BY rev;
```

| Replace the request values with | Expected airport IRI suffix | Source |
| --- | --- | --- |
| `('trip-42', 182, 3000)` | `PDX` | `e2` |
| `('trip-43', 182, 3000)` | `SEA` | `e1` |
| `('trip-42', 180, 3000)` | `SEA` | `e1` |
| `('trip-42', 182, 1500)` | `SEA` | `e1` |

For a different cutoff, recompute the visible relations at that cutoff. The creation check alone cannot undo a later correction. Both task requests survive if two alternatives are applicable at the winning scope. A withdrawal can suppress a default even when no positive task request remains. Apply those decisions before this lookup.

### Reverse graph lookup

Which visible flights mention PDX? The result is flight term `9` in `claim-17-r1`. To ask who currently prefers PDX, resolve each traveler's applicable requests before filtering by airport.

```sql
SELECT q.rev, q.s AS flight_term
FROM quad q JOIN applicable_revision v USING (ws, build_id, rev)
WHERE q.ws = 'demo' AND q.build_id = 'travel@2' AND q.p = 3 AND q.o = 10;
```

### Get a specific revision with evidence

`get("claim-17-r1", user_id="traveler-7", include=["evidence"])` returns the trip instruction and its authorized message `e2`. Follow the source locator only for the original payload. Use the original build from the handle. If retention removes the payload but leaves an authorized reference, the left join returns the ID with a null body. Revocation instead removes unsupported revisions from the readable set.

```sql
SELECT r.rev, r.content, a.event_id, e.body
FROM revision r JOIN readable_revision v USING (ws, build_id, rev)
LEFT JOIN visible_event a ON a.ws = v.ws AND a.event_id = v.source_id
LEFT JOIN observation e ON e.ws = a.ws AND e.event_id = a.event_id
WHERE r.ws = 'demo' AND r.build_id = 'travel@2'
	AND r.actor = 'traveler-7' AND r.rev = 'claim-17-r1';
```

### Text and semantic retrieval

Use [SQLite FTS5](https://www.sqlite.org/fts5.html) or [PostgreSQL full-text search](https://www.postgresql.org/docs/current/textsearch.html) for ranked words. Join hits to the permitted revision keys before selecting the top results. Use equality for codes. The portable example finds the substring `trip 42` in the authorized text of `claim-17-r1`. It also matches `trip 420`. Case rules depend on the engine.

```sql
SELECT r.rev, r.content
FROM revision r JOIN applicable_revision v USING (ws, build_id, rev)
WHERE r.ws = 'demo' AND r.build_id = 'travel@2'
	AND r.content LIKE '%trip 42%';
```

For semantic search, select labels from the pinned generation after resolving scope. Here the traveler asks for both instructions across visits, so the query includes the default and the exception. For the current departure on trip 42 use the graph result directly.

```sql
SELECT m.label
FROM label_map m JOIN applicable_revision v USING (ws, build_id, rev)
WHERE m.ws = 'demo' AND m.build_id = 'travel@2'
	AND m.space_id = 'travel-text' AND m.gen = 9
ORDER BY m.label;
```

The Python example uses a trained inner-product `IndexIVFPQ` with dense sequential labels, an array direct map and a normalized query. The caller chooses the strategy based on measured cost. Pass the allowed labels as a one-dimensional contiguous NumPy `int64` array. For a large set, construct a bitmap for this snapshot. Never reuse a bitmap across generations or permission changes. A missing match has label `-1`. Report underfilled results and apply the [search coverage contract](agent-storage.md#build-and-recover-semantic-search).

```python
import faiss
import numpy as np

def search(index, query, allowed, k, *, small_set, probes):
	if k <= 0 or allowed.size == 0:
		return []
	if small_set:
		scores = index.reconstruct_batch(allowed) @ query
		return allowed[np.argsort(-scores)[:k]].tolist()
	selector = faiss.IDSelectorBatch(allowed)
	params = faiss.SearchParametersIVF(nprobe=probes)
	params.sel = selector
	_, labels = index.search(query.reshape(1, -1), k, params=params)
	return [int(label) for label in labels[0] if label >= 0]
```

### Fetch ranked records in one batch

Suppose FAISS returned `[1, 0]` for the two-visit query. Bind the pairs of rank and label as a relation. Load the matching generation and workspace. Recheck eligibility under current permissions before release. The result is `claim-17-r1` followed by `claim-16-r1`. Both texts come from SQL.

```sql
WITH hits(ordinal, label) AS (VALUES (1, 1), (2, 0))
SELECT h.ordinal, r.rev, r.content
FROM hits h JOIN label_map m ON m.label = h.label
JOIN revision r ON r.ws = m.ws AND r.build_id = m.build_id AND r.rev = m.rev
JOIN applicable_revision v ON v.ws = r.ws AND v.build_id = r.build_id AND v.rev = r.rev
WHERE m.ws = 'demo' AND m.build_id = 'travel@2'
	AND m.space_id = 'travel-text' AND m.gen = 9
ORDER BY h.ordinal;
```

If policy or suppression changes during ranking, discard the affected result and restart under current authorization. A label can name a different revision in generation 10. Persist the revision ID in the citation. The index and SQL mapping must change together. A stale hit can never restore access to a suppressed revision.
