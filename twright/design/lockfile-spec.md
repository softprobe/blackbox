# Uwright execution locks: POC specification

## Purpose and scope

Markdown and skills are the requirements. The execution lock records their compiled interpretation and the replay data for a flow. It is a Git artifact, not a cached test verdict. A run executes the plan against the current target and evaluates checks again. This document describes the implemented POC and explicitly identifies properties it does not yet guarantee.

## Storage and identity

For `flows/X.flow.md`, the POC stores `.uwright/lock/e2e/X.flow.md.recordings/plan.json` and upstream e2e JSON recording files in the same directory. Paths inside the plan are relative to the workspace. Temporary staging, traces, screenshots and run reports are local artifacts. Credentials are supplied through environment variables, never intentionally persisted.

`plan.json` has version `1` and the following members:

- `flow`: workspace-relative flow path.
- `dependencies`: relative path and SHA-256 digest for the flow, skill catalog, contexts and files in applicable asset directories. Asset bytes are not copied into the plan.
- `config`: effective target, execution and AI configuration. `policy` captures the initial path, action and check deadlines, visual-check setting and teardown policy. `engine` captures installed e2e core, web and Playwright versions and the Uwright protocol. The `fingerprint` hashes all of these and the dependency digests. A mismatch clears the staged plan and recordings for that run and requires recompilation; old published files remain until the new run passes.
- `documents`: source-aligned Markdown sections, with item text and line number, including setup, steps, teardown, expected outcomes and skill postconditions.
- `bindings`: maps each relative source, section and skill-invocation identity to the compiler's numbered skill calls, input bindings and check numbers. A skill input is either a literal or a secret environment key. All other numbered steps are actions. Different call sites have separate identities.
- `assertions`: maps each reached assertion to its model instruction. That instruction is reused, but its verdict is not.
- `actions`: maps source, section, ordinal and invocation to its redacted execution instruction, the number of actions observed on the last successful run and the exact e2e recording selected by the runtime when available. When upstream cannot record a single action, the plan can instead contain a unique field locator with a secret environment-variable name and its bound skill parameter, an authored literal fill, a uniquely observed named click target, or a same-origin navigation. A step that performed no action can instead contain a model-assisted state check, verified before publication and re-evaluated on replay. The runtime reuses the locked instruction to preserve the e2e lookup identity. Only one action representation is authoritative for a given step; preflight rejects a secret fill whose skill input points elsewhere.

The runtime validates the schema and each skill binding before execution. It compiles a missing section with the configured model; a fingerprint-matched locked section is reused. It evaluates all checks again, using the current model-assisted mechanism. Compiler outputs are not run results and are promoted only after the flow passes.

Each action recording remains an upstream e2e payload; the plan references it instead of duplicating its executable actions. The e2e cache controls lookup, replay and fallback. The identity includes the action key, instruction and parameters. An action may have no recording, including when the model reports zero actions. In heal mode a miss can call the model. Recording counts are not coverage guarantees.

## Lifecycle and publication

The runtime copies the published recording directory to an isolated staging directory. It loads the matching plan and executes the test against staged recordings. After the flow passes, browser shutdown settles upstream recordings, then the runtime writes the plan and publishes changed files. It rejects a changed file containing a declared secret value. A failed test discards staged updates. Teardown failure is reported but does not change the primary result.

Publication uses a directory mutex, checks the full input snapshot for concurrent changes, and writes a recovery journal before replacing files. Each file replacement is atomic; Uwright readers fail closed while a journal is present. `uwright lock recover` completes an interrupted transaction only when files match the journal's before or after values. External Git readers can still observe an intermediate state. A secret scan is not proof that all sensitive material has been removed; review lock diffs and protect traces.

## Replay and healing

`heal` loads matching bindings and tries e2e replay for each action. A missing or stale recording can lead to model navigation. `strict` preflights all reachable bindings, assertions and action references before opening the application, fails when any are absent or stale, permits fresh model-assisted checks, and blocks model-selected browser actions before execution. Preflight uses the installed e2e trace reader to reject malformed or truncated recordings and rejects model-tool gaps. It also checks that plan metadata matches the current fingerprint inputs. The same Markdown check is re-evaluated against the live UI. The test fails if execution or a check fails, rather than accepting a previous verdict. A successful replacement can be published. The user sees cache outcomes in run logs, and `uwright lock status` reports structural coverage; it cannot establish that a live UI will still support replay.

The POC does not guarantee an action recording exists for every step, semantic equivalence of healed actions, or deterministic model judgments. A plan can therefore be reproducible at the binding level while action execution or checks still use a model. The model can fail, the target and data can change, and an unchanged plan does not guarantee a passing result.

## Required production properties beyond this POC

Before calling this a complete production execution lock: support safe dynamic-value and asset-path input references; provide a source-aligned semantic diff; expand portability and healing tests to more workflows; and assess whether healed actions preserve intent beyond their observed checks. The POC depends on e2e's exported trace reader and the installed version is part of the fingerprint; compatibility across upgrades needs continuing evaluation. Model-assisted checks must remain clearly identified and must not reuse past verdicts.
