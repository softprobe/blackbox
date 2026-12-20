# Learning from execution feedback

A trusted application records each submitted action and the observed outcome.
Blackbox compares independent episodes, summarizes the evidence for each
action and checks a hypothesis against subsequent observations. The caller
chooses the next action. Retrieval never changes a proposal or invokes a tool.

## Contract

The existing journal accepts an `action.observed` event with a stable event ID
and a session ID for the episode. Give each retry a new event ID and reuse
the session ID for that decision. The actor, workspace and task must match
exactly. The OTLP `feedback` attribute is a KeyValueList containing `workflow`,
`version`, `inputs` (another KeyValueList), `action` and boolean `accepted`. Only authoritative
outcomes belong here. Keep model suggestions, simulations and summaries out of
this event stream. Use a new version when the application changes its contract.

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
job order, action set, local model, decoding settings, retry limit and memory
byte ceiling fixed. The reference labels and evaluator groupings stay in the
grader. The saved projection was selected from field names before this
experiment. It compares work mode by value and the two location lists by
presence. Each arm starts empty and records only its own submitted attempts.
Retrieve once per decision and use the same current retry feedback format.

Compare the learning graph with a local cross-encoder reranking raw prior
episodes. Give both arms the current projection and the same prompt. Count a
repeated mistake only when a first submission repeats an earlier rejection in
the same evaluator group during an uninterrupted policy period. Report first
successes, solved cases, retries and paired regressions as well. An earlier
rejection can come from any submitted attempt in a previous episode. The
first observation after a policy change is a discovery case.
For diagnosis, `repeat_visible` counts repeats where the prompt included a
prior rejection of that label from the same group and uninterrupted period.
A summary's counterexample count alone cannot establish a visible rejection.

The primary reader emits just a label. After observing the primary outcome,
use a separate diagnostic reader that also reports one comparable acceptance
and rejection, if available, before its choice. Keep all actions available.
Never replace the primary result or select the better prompt per case.

## Primary local replay

The [runner](../memory/benchmarks/README.md#replay-saved-execution-feedback-locally)
used Qwen3 4B Instruct 2507 Q4_K_M for both arms. The primary reader made
identical submissions on both methods within each stream.

| Memory | Repeated mistakes | Correct first | Solved in three | Submissions | Reported prompt tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reranked history | 14/36 | 30/48 | 30/48 | 84 | 53,674 |
| Learning graph | 14/36 | 30/48 | 30/48 | 84 | 20,011 |

Each stream contributed seven repeats per arm. The model retried the same
label on all 18 failed cases in each arm. Replaying the recorded submissions
to reconstruct prompt evidence found a relevant rejection on 14 of 14 history
repeats and 13 of 14 graph repeats. On development case 6 the frozen projection
grouped two different situations together. A newer acceptance displaced the
relevant rejection in the summary. The evidence list still retained it.
The graph reduced reported prompt usage. These data show no reduction in
repeated mistakes. The streams share a policy schedule and cannot establish
performance on new workflows.

| Input | Revision |
| --- | --- |
| Study ZIP, SHA-256 | `59a50cf2562cf685d92b7141fd77aaf738aa6fe49c8aa37eb3fd20e9011b7e0c` |
| Ollama model digest | `0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0` |
| Xenova/ms-marco-MiniLM-L-6-v2 | `a09144355adeed5f58c8ed011d209bf8ee5a1fec` |
