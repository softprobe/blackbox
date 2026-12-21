# Learning from execution feedback

A trusted application records each submitted action and the observed outcome.
Blackbox compares independent episodes, summarizes the evidence for each
action and checks a hypothesis against subsequent observations. The caller
chooses the next action. Retrieval never changes a proposal or invokes a tool.

## Contract

The dedicated learning MCP server exposes observations and tentative lessons
together. The separate gateway recall API can return validated claims or
fixed projection summaries. All paths read the same trusted observations.

The existing journal accepts an `action.observed` event with a stable event ID
and a session ID for the episode. Give each retry a new event ID and reuse
the session ID for that decision. The actor, workspace and task must match
exactly. The OTLP `feedback` attribute is a KeyValueList containing `workflow`,
`version`, `inputs` (another KeyValueList), `action` and boolean `accepted`. Only authoritative
outcomes belong here. Keep model suggestions, simulations and summaries out of
this event stream. Use a new version when the application changes its contract.

## Learning with a Codex skill

The host fixes the workspace, actor, task, workflow and version when launching
the local stdio server. Run it only on a trusted machine with database access.
The agent cannot select a different identity or submit its own outcome. The
existing HTTP gateway and its read-only MCP client stay separate.

1. Codex uses `blackbox_recall` to compare current inputs with earlier episodes
   and any applicable lessons. Observations survive abstention and retirement.
   A projection narrows episodes by typed equality or populated status.
2. `blackbox_get` opens a scoped source record. `blackbox_explore` follows a
   property and the submitted action to find corroborating and conflicting
   outcomes in other sessions.
3. After trusted feedback arrives, Codex can propose a condition. For example,
   `["present:receipt","value:currency"]` binds the populated status of receipt
   and the typed value of currency from the source. `blackbox_validate` tests the
   conjunction without writing. The action and prediction come from the source.
4. Only a writer session can call `blackbox_remember` or `blackbox_revise`.
   Codex supplies a short tentative explanation, source IDs and the journal
   cutoff. The server checks scope and conditions again on a locked snapshot.
   An explicit revision replaces or retires the lesson. Original events remain.
   The host can skip this step entirely. Blackbox never calls a learning model.

### Storage and validation

`am_event` holds trusted feedback. `am_lesson` holds immutable agent submissions
keyed by workspace, scope and content ID with a source, journal cutoff,
parent and plan. The experimental `am_hypothesis` rows from the earlier PR
revision are ignored. Reuse the original journal to create new lessons.
A journal cutoff describes the available observations. It cannot order two
edits made at the same cutoff. A missing or hidden citation suppresses the claim.

On demand, construct RDF actions, typed property values and SHACL Core
`sh:hasValue` constraints. Only a later episode with previously unseen inputs
can confirm a prediction. Any opposite outcome among matching observations
contests it. Free text cannot change these counts. A graph export links the
claim and validation activity to matching events, their JSON pointer fields
and the sources used to propose the condition. The local implementation
reconstructs the scoped graph on each call. Test large histories separately.

## Fixed grouping baseline

Pass `learning` to the existing recall API with the current inputs, workflow,
version and a frozen projection. Use `value` for exact typed equality and
`present` for a populated field. False and zero count as present. Missing
fields never satisfy an exact comparison. Projection keys describe input
semantics and must be supplied independently of outcomes. A shared context
is evidence of similarity, never proof that an action will succeed.

The graph is a read-time projection over immutable events in SQLite or
PostgreSQL. The graph is rebuilt at the requested commit, using journal order
and current suppression. No copied summary can outlive a retracted input.
A summary links each outcome to its source and preserves counterexamples.
A later episode testing the same action supplies a prospective check. Repeated
attempts in one episode and duplicate input records cannot corroborate the
hypothesis. A contradiction retires the old hypothesis and starts a new one.
Replay tracks two predictions for each independent observation. One uses
the latest outcome. The other uses a majority of earlier independent outcomes
and abstains on ties. The returned `tests` give their attempted and correct
counts. These checks never add a vote. A repeat of the same input can still
reveal a change in outcome. Neither check can infer an untried action.

The optional RDF export uses schema.org Actions and Claims and PROV-O
entities, activities and derivations. A Claim links to its Actions. Each
Action links to field selectors on the source event, using JSON Pointer
escaping. A missing presence field points to its containing inputs object.
Follow the event ID with `blackbox_get` for the full authorized source.

Use `known_at` to bound commit order and `as_of` to bound event time.
SQL selects visible outcomes for this actor, task, workflow and version.
Replay then matches the caller's projection in memory. The existing
`am_sources` index bounds the actor and task. The cost grows with the
history in that scope. `limit` bounds the number of actions returned.
The full evidence list and optional Turtle can still grow with the number
of attempts. Send just the summary to a model for compact recall.

This implementation covers observed binary
feedback. General causal induction, free-form summary generation, autonomous
training and cross-user knowledge sharing are outside its scope.

## Evaluation protocol

Use the saved 24-decision development and 24-decision confirmation streams
from the [Alion DejaVuBench replication](https://github.com/atr-one/dejavubench-replication).
Both are familiar development fixtures. Keep the projection from the archive,
job order, action set, model, reasoning effort, retry limit and memory
byte ceiling fixed. The reference labels and evaluator groupings stay in the
grader. The saved projection was selected from field names before this
experiment. It compares work mode by value and the two location lists by
presence. Each arm starts empty and records only its own submitted attempts.
Each control retrieves once per episode. The skill may issue several MCP calls
within the evidence budget per submission. The retry feedback format is shared.

Compare the learning graph with a local cross-encoder reranking raw prior
episodes. Use the same task instructions and projection for all decision makers. Count a
repeated mistake only when a first submission repeats an earlier rejection in
the same evaluator group during an uninterrupted policy period. Report first
successes, solved cases, retries and paired regressions as well. An earlier
rejection can come from any submitted attempt in a previous episode. The
first observation after a policy change is a discovery case.
For diagnosis, `repeat_visible` counts repeats where the prompt included a
prior rejection of that label from the same group and uninterrupted period.
A summary's counterexample count alone cannot establish a visible rejection.

The decision output is a label. A retry receives all previous submissions on
that episode. No adapter may veto, replace or repair the selected action.

## Paired comparison

Use the saved streams and the commands in [the benchmark guide](../memory/benchmarks/README.md).
Compare raw history plus reranking, fixed projection summaries, the previous
model-generated hypotheses at the pinned revision and the Codex skill.
Keep trusted feedback separate for every stream and method. Report first
choices, solved episodes, retries, repeated mistakes and paired regressions.
The skill can explore iteratively. Record evidence bytes, tool use and
consolidation costs separately from decision costs.
