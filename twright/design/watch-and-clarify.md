# Watch and clarify a Uwright run

Status: design proposal. The committed POC produces an HTML report with step screenshots. It does not yet implement the live controls described here.

## Design decision

Use two familiar windows. Playwright opens the real application in a headed browser. Uwright opens a small local companion page that follows the test and its actions. The page is a local view of the running CLI process, not a desktop app. The existing static report and Playwright Trace Viewer handle completed and headless runs.

The user keeps Markdown in their editor. The companion page can propose a precise edit, show the diff, and ask the user to apply it. A coding agent can use the same run context through MCP. Model-assisted checks remain valid. Reducing model calls is P1.

The clickable [prototype](./watch-and-clarify.html) illustrates the two windows. It uses simulated data; its buttons do not change a real test.

## Watch a run

Proposed command: `uwright watch flows/trace-query-validation.flow.md`.

1. The CLI starts a headed Playwright browser with the application. It prints a local companion URL and opens it when the environment supports that. It falls back to the URL when opening a browser is unavailable.
2. The companion shows the flow name, current Markdown step, running action, and completed steps. A source path and line are visible for every step. The real application remains in the Playwright browser, so clicks, scrolling, and navigation are directly visible.
3. The action feed distinguishes replayed actions, model-selected actions, and checks. The current public pre-action hook identifies the action number and source, but not the target or action name. Until the runtime exposes more, show that limited information before dispatch and show the action summary after it completes. A check shows its claim and status. It identifies a model judgment as such. If evidence is unavailable, the page says so rather than inventing a reason.
4. **Pause after this step** requests a pause at the next Uwright step boundary. **Resume** continues. **Stop** ends the run and saves what is available. An action already executing finishes or fails before the pause takes effect. The UI shows `Pause requested` until then.
5. In an interactive run, keep the headed application open after a failure until the user closes it or selects rerun. Make that behavior visible in the CLI and allow it to be disabled. The companion shows the result and offers **Open trace**. The saved report remains available after the CLI exits. Headless CI uses the same report and trace without opening a browser or waiting for a person.

The page does not embed the application. The user can place the Playwright browser and companion side by side. This avoids an iframe, cross-origin restrictions, and a second remote desktop stream.

## Clarify a check

The Explorer run reported `No traces matched`, but the check said the query had failed. A user selects that check and chooses **Clarify**.

1. Show the original Markdown, source location, model verdict and explanation when available, and the UI snapshot for that check. Offer the full trace for more detail.
2. The user writes the intended meaning, for example: `Zero results are allowed. Fail only when the “Trace query failed” error banner appears.`
3. Uwright or an explicitly invoked coding agent proposes a minimal Markdown patch. Show the old and new text side by side. Explain that this changes the expectation, not just a locator. Do not silently apply it or claim a product regression is fixed.
4. **Apply to Markdown** writes only after the user chooses it and the file still matches the version used to make the proposal. If the file changed, show the current text and ask for a new proposal. **Open in editor** is the fallback and is always available. The browser receives no general-purpose file-system access.
5. **Rerun** starts a new run using the edited Markdown. The prior report stays unchanged. The new result and any cache update are separate. Until the rerun passes, the edit is an unverified proposal.

If a user merely wants a different interpretation during one run, the companion can collect the clarification, but it must label the result as temporary. Only an explicit Markdown edit makes the clarification durable. If no coding agent is connected, the user can edit the assertion directly. ACP is not required for this flow.

## Help with authoring

A user starts `uwright watch` on a Markdown draft. The companion displays unresolved or ambiguous steps as they arise. **Ask for help** passes the selected step, relevant redacted observation, source location, and the user's request to an explicitly connected coding agent. It does not send the whole trace by default. The agent proposes an edit and verification steps; it does not silently change an expected outcome.

The user can pin the selected step as context for the coding agent. The pin refers to the run, source line, and trace position. It does not add a screenshot or generated selector to the Markdown. The user can say what to compare, such as “this error banner, not the empty-results message.” Any screenshot sent to an agent follows the existing screenshot and secret policy.

When the run pauses at a step boundary, the user can inspect the actual page. A manual interaction can change the app's state. After one, Uwright marks the cached continuation as potentially stale. **Rerun from the start** is the default. **Continue from this page** is an explicit choice: re-observe the page, verify the expected precondition, and heal if the old action no longer fits. Never treat a skipped assertion as passed. Do not replay an already dispatched action solely because the companion reconnected.

## Implementation boundary

- Reuse the existing `RunViewer` data and saved screenshots for reports. Add a small loopback-only HTTP server with server-sent events for the active run. If it disconnects, the test continues and the static report remains usable. Bind to loopback, use a per-run unguessable capability for control requests, validate origin and request bodies, and restrict file edits to the selected workspace and exact source version. Run artifacts may contain secrets and remain ignored by Git.
- The installed e2e public `onBeforeAction` and `onAction` hooks can expose action progress, including replay versus model. Hooks are observe-only. The after-action hook runs after the screen settles, and hook time counts toward the step timeout. Publish events quickly. Do not drive the browser from a hook or hold a hook open while a user thinks.
- Gate pause and resume between Uwright steps first. Action-level pause inside one `agent.act` is a separate feasibility experiment, not a promised capability. Do not equate Playwright Inspector's `page.pause()` with a supported pause of the entire e2e agent.
- Wrap source steps in Playwright trace groups where supported, and associate groups with source paths and lines. Verify the installed Playwright and e2e versions before relying on exact trace navigation. Playwright tracing created outside its test runner does not automatically record test-runner assertions; Uwright must record judgment results separately.
- Keep the headed app browser, companion page, and trace viewer independent. Do not depend on a custom desktop shell, browser extension, or modified Playwright.
- Preserve the current e2e cache and `agent.waitFor` behavior for the first version. A cached action may still hand off to the model; model-only assertions still judge the live UI. A saved pass is never proof of the next run.

## States and error handling

| State | User sees | Available actions |
| --- | --- | --- |
| Starting | Flow and connection status | Stop |
| Running | Current step, action feed, real headed browser | Pause after step, stop, select completed step |
| Pause requested | The current step is finishing | Cancel pause, stop |
| Paused | Current app state and next source step | Resume, clarify, open editor, rerun |
| Needs clarification | Claim, available evidence, and proposed edit | Edit, review diff, apply, dismiss |
| Passed or failed | Results, screenshots, errors, and trace | Review, clarify, rerun, open trace |
| Companion disconnected | CLI and headed browser remain the source of truth | Reopen local URL or saved report |

A failed or inconclusive check is a failure. A screenshot is not a judgment explanation. If the model API or browser is unavailable, show the affected step and preserve the report. If a trace or screenshot is missing, label it unavailable. Never convert an unavailable result to a pass.

## Acceptance checks

- Run the Explorer TraceQL validation flow in headed mode. Watch the actual app and see each source step and action in the companion, including cache replay and model actions where present.
- Pause at a step boundary, inspect the page, resume, and verify that the same flow completes. Test stop and a companion disconnect. Confirm no action is duplicated.
- Run a deliberately ambiguous or false assertion. See its claim, actual UI, and failure. Propose a clarification, review a diff, change the Markdown only on explicit apply, and rerun. Confirm the old report remains unchanged.
- Change the source in the editor after the proposal and verify that applying the stale proposal refuses to overwrite it. Test a coding agent through MCP and a user without an agent.
- Run headlessly and inspect the report and Playwright trace after completion. Check that the result and source mapping match the headed run and that failed or missing evidence is visible.
- Confirm authentication, screenshots, traces, run URLs, and proposed edits do not leak to unrelated processes or committed files. Use synthetic secrets for inspection. Full traces may contain sensitive data under the existing retention decision.

## Alternatives considered

The existing screenshot-report POC is one prototype. It can show completed steps and actual snapshots, but it cannot show the live browser or accept a clarification. The linked two-window mockup is a second prototype for those interactions; it is not an implementation. An embedded live browser requires a stream or iframe and introduces extra state and cross-origin complexity. A terminal-only companion is useful as a fallback, but is less direct for reviewing the actual UI and a proposed edit. The two-window design reuses the actual headed browser and the existing trace viewer while keeping Uwright's interface to a small local page.
