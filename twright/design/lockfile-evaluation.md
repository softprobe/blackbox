# Explorer lock POC evaluation

## Strict replay and healing update

On 2026-11-30, a serial `uwright run --mode strict` passed all four flows using the published locks. The reports show zero navigation model calls for every action. Strict mode also forbids compilation and model-selected navigation; assertions and no-action state checks are evaluated afresh with a model.

| Flow | Result | Run ID |
| --- | --- | --- |
| Session details | Pass | `6ef12a3a-cb9b-491d-92ea-beb91925923f` |
| Trace filters | Pass | `c10c0e3e-7b05-41d7-ab74-04895d25d2b3` |
| Empty TraceQL result | Pass | `f09f2dc4-d579-4582-b3e0-9ae0d60167c6` |
| TraceQL validation | Pass | `fae28fdb-8243-4ba0-9226-bae29f500067` |

All four locks passed structural preflight after the trace-reader validation was added. A temporary Git repository containing the flows, configuration and locks was committed and cloned; strict trace-filter replay from that clone passed with zero compiler calls, zero navigation calls and seven model-assisted checks. This verifies one flow from a fresh clone, not all possible environments.

In a separate strict watch run (`89d3e8b6-6c43-4559-bb4c-69ddffff92b8`), the UI displayed the nested sign-in actions and model-assisted checks before Start. Starting the flow from that UI completed successfully with zero navigation calls, and the UI displayed the action outcomes and run logs.

The live local healing fixture records a button action, replays it without compiler or navigation calls, changes the button label and checks that strict replay fails without a click or lock change. Heal mode then records the replacement and strict replay succeeds. Finally it changes a separate expected outcome and requires an assertion failure without a lock change. This is evidence for that scenario, not proof that every healed action preserves intent.

The session-details recording may select a previously recorded session rather than the current first session; relative selection remains a known P2 limitation. Model judgments can vary or fail, and app data, authentication or providers can change. One earlier run passed despite an error saving its trace; subsequent runs saved traces. These results do not guarantee a passing run or trace retention in every environment.

## Earlier exploratory runs

Evaluated on 2026-11-30 against the staging Explorer application with four Markdown flows. Each flow first passed while compiling its plan. The table records a subsequent successful run using the published plan, after the POC's stale-recording isolation change. Compiler calls are calls to Uwright's binding compiler, not all model calls. Checks are model-assisted checks, not a count of judge model calls.

| Flow | Result | Compiler calls | Navigation model calls | Checks | Run ID |
| --- | --- | ---: | ---: | ---: | --- |
| Session details | Pass on standalone retry | 0 | 8 | 5 | `7583d75e-253b-4c07-bd35-6913fb6e4dc3` |
| TraceQL validation | Pass | 0 | 4 | 6 | `c4ccd5e0-4ba1-470f-8808-7fa52e1ab0a5` |
| Empty TraceQL result | Pass | 0 | 7 | 5 | `0eace6b6-3eef-4bd8-a361-31cbd54dfddb` |
| Trace filters | Pass | 0 | 3 | 6 | `f3253ac3-44b1-4239-8a53-78c5f6249a68` |

Reports and full Playwright traces for these runs are in the Explorer workspace under `.uwright/artifacts/runs/<run-id>/` and `.uwright/artifacts/traces/<run-id>.zip`. These local files may contain credentials and application data.

The Trace filters flow also passed from a separate temporary workspace containing copies of the Markdown, configuration and published locks. It used zero compiler calls and three navigation model calls. This demonstrates one copied-workspace replay, not all four in a fresh Git clone.

The evaluation had two failed sign-ins during parallel test batches: validation run `8de5d79f-c2e3-4622-b6e3-74f076e15531` and session-details run `8c4497ae-ed99-4c4e-bf64-be3411b583e5`. The UI reported “Invalid session or Ingestion Key.” The latter trace shows that both input values matched the configured credentials, without establishing the callback failure's cause. Both cases passed on standalone retries. These failures remain part of the evidence and prevent a claim of repeatable passing in all circumstances.

Each published plan was checked for its bound sections, action instructions, assertion instructions and referenced recording files. An exact string scan found no configured Explorer email, password or OpenAI key in the JSON lock files. That scan is not a general secret-leak proof. In one inspection, session details had 7 recorded action keys out of 10; validation 7 of 9; empty result 6 of 9; and filters 5 of 7. These are recording references, not verified action coverage; an empty recording list can represent a no-action step or an unrecorded operation.

The automated checks passed: TypeScript typecheck, build, and 28 tests. The tests include unchanged plan reuse, invalidation after source change, failed-run isolation, concurrent lock conflict and exact declared-secret rejection. The real runs prove reuse of skill bindings and partial action replay; they do not prove deterministic checks, complete recording, strict replay or healing correctness.
