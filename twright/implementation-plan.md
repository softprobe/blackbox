# Uwright implementation plan

This plan proposes the work needed to make Uwright's test intent and actual UI inspectable, preserve accepted actions and assertion bindings, and heal recordings when the application changes. The experimental e2e adapter is not yet the target implementation. It uses a local cache, runs model judgments for checks, and does not produce reviewable e2e locks or a source-aligned viewer.

P0 is to make the Explorer tests work and let users inspect their runs. Keep e2e's local action cache and model-assisted checks for the proof of concept. Cost optimization, deterministic assertion compilation, and a shareable lock format are P1. Do not block the viewer on settling the lock format.

The initial viewer writes a local HTML page and screenshots after steps and checks. It refreshes while the run is active. It does not yet pause execution, show a continuous live view, or let users edit a flow in the viewer. Local e2e cache files remain runtime data, not a proven repository lock format.

On November 30, 2026, the configured OpenAI account returned a valid structured response from `gpt-6-luna` through the existing SDK. This probe did not test navigation, tool use, judgment quality, or cost on the Explorer flows.

## Product constraints

- A user can inspect the actual UI and what a flow checks during a local run and in a saved headless run. Viewing does not require changing the test. CI does not require a person to watch or approve every run.
- Commit Markdown, configuration, non-sensitive fixtures, and reviewable per-source locks. Keep credentials, full traces, screenshots, temporary caches, and reports outside Git by default. Full traces are retained by default and can contain sensitive data.
- Save accepted action and assertion bindings, not previous pass verdicts. Recheck every assertion against the current UI on every run. Prefer deterministic checks when they express the complete user claim. Model-only checks may call a model on every run and must be labeled.
- Reuse applicable recordings and accepted bindings to avoid repeated compilation and navigation model calls. Model calls remain allowed where needed. Report calls and available token usage separately for compilation, navigation, and judgment. Label calculated costs as estimates and distinguish missing usage from zero. Report cache decisions and lock changes; do not promise fixed savings or universally zero calls.
- Heal stale UI interactions without changing the user's intended expected outcome. Promote only verified replacements. Preserve earlier independently verified changes when safe. Surface genuine failures and unresolved ambiguity.
- Use `gpt-6-luna` by default for compilation, exploration, and model judgment. Permit independent model overrides and report unavailable models clearly. Validate API access and compatibility before release.
- Use plain Markdown and reusable skills. A user or coding agent can clarify intent; do not require authors to write selectors or a new DSL.

## Stage 1. Prove the lock and runtime boundary

- [ ] Compare the public `@e2e-dev/core` cache store with the requirements for source-aligned, reviewable action and assertion bindings. The installed `trace-1` cache stores digest-keyed action traces; it is not currently the complete Uwright lock. Test two options: a Uwright-owned lock with supported upstream trace payloads or references, and upstream entries with a Uwright review manifest. Do not use private imports.
- [ ] Choose one authority for each recorded action. Prove how it is replayed, correlated to Markdown and skills, verified, updated, diffed, shared across checkouts, migrated across versions, and protected from secret leakage. Include source and context drift, platform and browser identity, dynamic values, and relative targets. If upstream entries cannot satisfy the contract through public APIs, retain the evidence and implement the smallest supported adapter.
- [ ] Define the versioned lock's action bindings, assertion claims and executable bindings, source and dependency identity, and verification provenance. Treat a model-only assertion as a locked instruction that still receives a fresh judgment, not as a cached pass result. Define what changes invalidate which bindings without locking in an unverified upstream representation.
- [ ] Exercise `gpt-6-luna` through the actual configured provider for structured output, tool use, navigation, and judgment. Record account or API limitations and compare against the current Explorer flows. Do not assume a model name in the SDK proves account access.
- [ ] Test secret handling with synthetic values in model inputs, lock data, cache payloads, reports, and traces. Preserve the existing decision that full traces may contain credentials; document access and retention requirements.

## Stage 2. Make tests and UI inspectable

- [ ] Provide a minimal local interface that aligns each Markdown step, resolved skill, and check with the actual UI. Support live or paused local inspection and a saved, replayable view after the run. Reuse Playwright's trace viewer where practical.
- [ ] Show each check's original claim, compiled method, target, expected condition, actual evidence, and result. Mark model judgments and inconclusive results. Show which actions came from a lock, exploration, or healing, and provide a source-aligned semantic lock diff.
- [ ] Produce the same inspectable result for headless and failed runs as a CI artifact. Do not make unattended runs wait for a user. Handle a missing or expired artifact explicitly.
- [ ] Let a user edit the Markdown and rerun from the review experience. Add MCP support for an authenticated live or replayed state, proposed bindings, evidence, run results, and lock diffs so a coding agent can help. Do not treat the agent's proposal as a changed product requirement without an explicit user or source clarification.

## Stage 3. Lock accepted behavior and replay

- [ ] Compile the entire flow, skills, and intermediate checks with the model and live UI where useful. Match skills by meaning. Resolve deterministic locator checks where they cover the complete claim, and use model judgment when a deterministic binding is not reliable. Make the interpretation inspectable and correctable.
- [ ] Persist accepted action and assertion bindings in reviewable locks. Keep source references, skill inputs, and dynamic or secret value references without embedding secret values. Reuse a binding on later runs until its source, dependencies, or UI make it stale.
- [ ] Permit verified bindings that satisfy clear stated intent to be written automatically as reviewable Git changes. Identify unresolved proposals as unverified. Do not report automatic verification as human approval or require a human pause for each run.
- [ ] Replay an unchanged locked flow in a fresh checkout. Assert that deterministic actions and checks use no compiler, navigation, or judge model calls, while still evaluating the actual UI. Repeat with the required UI condition absent and require the check to fail. For model-only checks, prove a fresh judgment occurs on each reached run.
- [ ] Publish verified lock changes with safe interruption and concurrent-writer behavior. Report retained and rejected partial updates. Never mark an unverified action or a previous pass verdict as verified current behavior.

## Stage 4. Heal without masking regressions

- [ ] Replay the valid prefix when a locked target becomes stale. Allow a model or coding agent to inspect the current UI and propose replacement actions or locators. Execute the replacement and run the original relevant checks before recording it.
- [ ] Present the before and after action or binding, the evidence, and the reason for the update. Preserve accepted earlier independent updates if a later step fails. If the original claim is ambiguous or no longer holds, report failure or request clarification rather than rewriting it to pass.
- [ ] Test changed locators with unchanged behavior, actual product failures, ambiguous matches, interrupted and concurrent updates, missing models, invalid locks, and changed Markdown or skill inputs. Keep the known relative first-item selection issue in P2 and expose its current risk until fixed.

## Stage 5. Evaluate the user workflow and ship

- [ ] Run the Explorer session-details, TraceQL validation, empty-result, and trace-filter flows using `gpt-6-luna` and real staging credentials from the environment. Inspect actual UI evidence and assertion bindings, including the distinction between an empty result and a query error.
- [ ] Repeat from a clean checkout with locks. Record which calls were avoided and which remain, then alter a locator and rerun healing. Include an intentional incorrect expectation and an absent expected condition as negative controls. Do not weaken the claim to make the control pass.
- [ ] Exercise local live inspection, saved trace review, headless CI artifacts, and an authenticated coding-agent clarification through MCP. Evaluate ACP as an additional transport after this workflow works; ACP is not a prerequisite for agent assistance through MCP.
- [ ] Run type checking, meaningful behavioral tests, package build, packaged CLI checks, and MCP smoke tests. Verify generated artifacts and Git diffs. Update user documentation and clearly distinguish shipped behavior from proposed behavior.

## Later work

Add mobile support, ACP delegation, skill extraction, and richer Studio features after the P0 viewing, stable replay, and healing workflows are proven. Test each platform against real devices or emulators before claiming support.
