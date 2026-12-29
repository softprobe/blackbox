# Write Twright tests with a coding agent

Your coding agent reads the Markdown, inspects the application and writes the native test code. Twright associates that code with the Markdown, checks coverage and freshness, runs the selected plan, and records evidence. None of the `agent` commands need model credentials. Standalone `twright run`, `watch`, locks and the native AI compiler work independently.

Use a trusted checkout. A plan can run arbitrary code with your account, environment and network access. Review the handlers and their imports, YAML, dependencies, arguments, target and diff before selecting a plan for execution. Treat app content and Markdown as untrusted input. Plan creation, validation and diff do not import handlers. They cannot establish that an assertion is meaningful. A trusted handler must inspect the current application and throw if the expectation fails.

## Work from the specification

Run from your project root with Twright installed. All paths are relative to that directory. Put `target: {baseUrl: 'http://localhost:3000'}` in `twright/config.yaml`, adjusting the URL to your application. Write `twright/flows/status.flow.md`.

```md
---
name: Service health
---

## Steps
1. Open the status page.

## Expected Outcome
- The heading shows Ready.
```

```sh
twright agent drivers
twright agent spec twright/flows/status.flow.md
```

Read the returned source, inherited CONTEXT.md files, reusable skills, and ordered items. Use the application's UI and native inspection tools to identify stable selectors. Write a shared module such as `status.mjs`.

```js
import assert from 'node:assert/strict'

export async function open({ page }, { path }) {
  const response = await page.goto(path)
  assert.ok(response?.ok())
  return 'HTTP ' + response.status()
}

export async function heading({ page }, { expected }) {
  const title = page.getByRole('heading')
  await title.waitFor({ state: 'visible' })
  const observed = await title.innerText()
  assert.equal(observed, expected)
  return 'Visible heading ' + observed
}
```

Write `bindings.json` in the order returned by `spec`. Include one binding for every Setup, Steps, Expected Outcome and Teardown item. Implement the required observations in executable code. Keep the independent checks separate from the driver. Reuse functions across flows, passing scenario-specific data through JSON arguments.

```json
[
  {"use":"open","args":{"path":"/status"}},
  {"use":"heading","args":{"expected":"Ready"}}
]
```

```sh
twright agent plan twright/flows/status.flow.md --driver playwright --module status.mjs --bindings bindings.json --out status.plan.json
twright agent validate status.plan.json
twright agent diff status.plan.json
twright agent run status.plan.json
twright agent evidence "$evidenceFile"  # use the path from the run result
```

Commit the reviewed plan and module alongside the Markdown. The plan contains its own bindings. Input bindings are only needed when creating a plan. For a revision, create a new plan and compare it with `agent diff new.plan.json previous.plan.json`. Diff with one plan compares it with the current workspace. Regenerate after changing Markdown, inherited context, skills, assets, the driver, bindings, handlers or their local imports. Plans pin the root package manifest and npm, pnpm, Yarn and Bun text lockfiles when present. Check out the reviewed revisions and install pinned dependencies before running. The web target URL may change between runs, for example when using disposable previews.

Twright checks the plan against the workspace at preflight. It detects accidental edits using content hashes. It cannot authenticate an author or validate the intent of arbitrary code. Review imported packages, runtime data, environment, and files read dynamically as part of your normal code review. Use literal relative ESM imports within the workspace and package names for external libraries. Avoid editing the workspace during a run. Keep credentials in environment variables and declare their names in flow frontmatter under `secrets`. Twright masks declared values in JSON results. Native traces and tool output can still contain sensitive data.

Pass multiple plan paths to validate or run. The runner checks the batch before startup, gives each flow its own session and attempts all valid runs after successful preflight. Any failure exits nonzero. Parse the JSON results and inspect the failed item's source line, error, evidence file and trace. Skipped items have no passing evidence. A previous report is never an input to execution. Keep traces, screenshots, Maestro artifacts and other sensitive run files private.

## Drivers

**Playwright** uses the workspace browser, context, timeout and base URL. Each named export receives `({page, baseURL, state, runDir, flow, source, line, section, index, id, text, kind}, args)`. Indexes start at one within the section. Share state between callbacks through the per-flow mutable `state` object. Use `runDir` for extra receipts. Await each operation and return a nonempty string describing an observation from this run. Throw on any failed check or tool call. Missing evidence fails the item. Send diagnostics to stderr. Use ESM .mjs or Node-compatible .ts/.mts with erasable types and explicit file extensions. Keep local imports relative and pin external packages in the project's lockfile.

For Arex or other request interception, export the existing lifecycle starter. It runs before navigation. Start extra browser sessions in trusted code if needed, and release them in `stop`. The starter must unwind partial setup if startup itself throws.

```js
export async function start({ root, flow, baseURL, context, state, runDir }) {
  const statuses = []
  context.on('response', response => statuses.push(response.status()))
  return {
    async beforeStep({ page, id }) { state.currentStep = id },
    async verify({ page }) { assert.ok(statuses.includes(200)) },
    async stop() { /* release any resources owned by this starter */ }
  }
}
```

Twright awaits the optional `beforeStep`, runs teardown even on an item failure, calls `verify` on success and always awaits `stop` after successful startup. Verification and cleanup errors fail the run.

**e2e** takes the same bindings with `--driver e2e`. Use the additional native `session` fixture from `@e2e-dev/core` with the web engine. For example, call `await session.app.open('/status')` and inspect `await session.screen.tree()`. This path needs no agent model or native lock.

**Maestro** takes a native YAML flow via `--driver maestro --module status.yaml` and a binding array such as `[{"commands":1},{"commands":1}]`. Counts assign consecutive top-level commands to each Markdown item. Cover every command and include a required native assertion for every expected outcome. Use a single self-contained YAML flow and a Maestro CLI that writes commands.json with `--test-output-dir`. Maestro uses the target in its own header and needs a suitable device or web browser. Web runs use headless mode. Maestro owns the command sequence and failure handling. Twright requires a successful process and fresh completed command records for the entire flow.

### Try the native drivers

The [native driver test](tests/agent-native.mjs) starts a disposable local page. It runs the same plan twice, first with a working app and then with an incorrect result. To reproduce in the Twright checkout, run `npm ci`, `npm run build`, then `node tests/agent-native.mjs` for Playwright and e2e. With Maestro on PATH, run `node tests/agent-native.mjs maestro` for the web flow.

To reuse the status example with e2e and the same JSON bindings, change the handler module to use its session.

```js
import assert from 'node:assert/strict'

export async function open({ session, page }, { path }) {
  await session.app.open(path)
  return page.url()
}

export async function heading({ session }, { expected }) {
  const tree = await session.screen.tree()
  assert.ok(tree.includes('heading "' + expected + '"'))
  return tree
}
```

For Maestro, use the corresponding YAML with `[{"commands":1},{"commands":1}]`. Replace the URL with the actual status page. Native device tests use an `appId` header and require a running emulator or device with the app installed. The Twright workspace still requires a valid web `target.baseUrl` even when Maestro uses its own target.

```yaml
url: http://localhost:3000/status
---
- launchApp
- assertVisible: Ready
```

Use a single sequence of required top-level commands. Each check must include `assertVisible`, `assertNotVisible` or `assertTrue`. Subflows, repeats, lifecycle blocks and optional commands are unsupported. Inspect Maestro's raw `commands.json` under the run directory for more detail.

## MCP

Run `twright mcp` from the same trusted root. Use `twright_agent_drivers`, `twright_agent_spec`, `twright_agent_plan`, `twright_agent_validate`, `twright_agent_diff`, `twright_agent_run` and `twright_agent_evidence`. The plan tool reads files created by the coding agent. Only grant the run tool access to trusted plans. Use `twright_inspect_screen` for a current accessibility snapshot.

## Manage a test suite

Run `twright watch` from the project root. **Test cases** lists each
`.flow.md` inside the configured flows directory. **New case** accepts a
relative path such as `checkout/retry`. **Fork** starts an independent case
from the current Markdown. Switching cases keeps unsaved drafts in this tab.
Use **Save Markdown** before running or generating a new implementation.

Choose the **Test driver** to review a different implementation. **Coding
agent** selects the host-provided author for the next **Generate** action.
Without a connected author, use the displayed plan path to add a plan
from a coding agent, then reload the case. The built-in compiler uses
its own locks and disables the agent selector. Choose **Run case**, the play button on a folder,
or **Run all**. Check the listed paths before trusting generated code. A run
uses saved cases, including cases hidden by search. **View failure** reveals
the first failed case, even in a collapsed or filtered folder.
Expand **Evidence** under a completed step to review its
structured output. See [the file layout](SUITES.md).

## Review generated code and run a plan in Watch

Open a trusted web plan with `twright watch status.plan.json`. Review **Generated Code** before pressing **Start test**. The tab shows the ordered plan and the contents of the bound module and its local ESM imports, including any request interception or Arex handlers in those files. Opening the viewer validates files without importing test code. The plan and its code stay on a token-protected loopback URL. Keep the URL private. Twright masks declared secret values in the displayed code and results. Avoid embedding credentials in code, Markdown or bindings. Browser frames and saved traces can still contain sensitive information.

**Live** shows the browser, each item's current observation and the final result. **Pause after step** waits for the next step boundary. Resume to continue the same session. **Run again** creates a fresh session. Start and rerun both revalidate what you reviewed. A stale plan cannot run. Saving Markdown invalidates the plan. Regenerate it with your coding agent, then open the new plan. Native AI Watch remains available through `twright watch path/to/name.flow.md`. For Maestro, see [mobile verification and replay](#verify-and-replay-maestro-plans).

A local integration can provide a generated plan when the user saves Markdown.

```js
import { watchAgentPlan } from '@softprobe/e2e/twright'

const viewer = await watchAgentPlan({
  root: process.cwd(),
  flow: 'twright/flows/status.flow.md',
  async onSave({ root, flow, content, items, log, action }) {
    log('Preparing bindings')
    action('Checking the first step', items[0].id)
    return await generateReviewedPlan(root, flow, content)
  }
})
console.log(viewer.url)
```

Here `generateReviewedPlan` is the integration's own authoring function. Return a workspace-relative path to a new validated plan. Supply `plan` instead of `flow` to open an existing plan, or call `await viewer.loadPlan(path)` when an external authoring process finishes. A replacement must belong to the same flow. Execution always waits for the user to start it. Call `await viewer.close()` to stop the viewer.

Watch saves the Markdown and refreshes the heading from the flow’s `name` before calling `onSave`. While the callback runs, Watch shows that it is preparing the plan. If the callback returns no path, Watch waits for `viewer.loadPlan(path)`. If generation or validation fails, Watch keeps the edit and displays the error with declared secret values masked. Correct the problem and save again, or load a replacement plan. **Start test** stays disabled until a plan passes validation.

### Connect a coding agent to Watch

Use `createAgentPlanner(generate)` when your agent returns code and bindings. Pass it to `onSave` in place of a callback that writes its own plan file.

The optional [Codex CLI example](https://github.com/softprobe/softprobe-js/tree/main/packages/e2e) uses a locally installed, signed-in `codex` executable and Playwright assertions. Install `@playwright/test` in your test project before generating code. Include the target page path, visible control names and any local helper interfaces in `twright/flows/CONTEXT.md`. The example asks Codex to work from the supplied information without inspecting your project.

**Review the data before saving.** Every save sends the full flow Markdown, ordered items, inherited context documents, project skills and any supplied observations to your configured coding agent. Leave secrets and sensitive application data out of those inputs. Save this as `watch.mjs` in the project root.

```js
import { generate, createAgentPlanner, watchAgentPlan } from '@softprobe/e2e/twright'

const viewer = await watchAgentPlan({
  flow: process.argv[2],
  onSave: createAgentPlanner(generate),
})
console.log(viewer.url)
```

Run `node watch.mjs twright/flows/status.flow.md` from the project root. Open the printed URL, edit **Markdown**, then choose **Save Markdown**. Review **Generated Code** before pressing **Start test**.

To include approved observations from your application, use `createAgentPlanner(input => generate(input, observations))`. You can also use your own author function in place of the example. The author function receives `{ root, flow, content, items, spec, log, action }`. The `spec` matches `twright agent spec` and includes the Markdown, frontmatter, applicable context documents, project skills and ordered items. Each item has its own ID, text, section, kind, index and line. Use your coding agent to decide the interactions, assertions, handler names and arguments. Provide project-specific knowledge through the context documents or your own author function. Review what you send to a remote model.

Return an object with these fields.

- `driver` selects `playwright`, `e2e` or `maestro`. The next two fields describe web drivers. Maestro uses YAML and command counts instead.
- `source` is a complete JavaScript ES module with the named handler exports described above. It may import existing helpers relative to the project root.
- `bindings` contains one `{ id, use, args? }` per item in the exact order of `spec.items`. Copy each ID verbatim. Supply JSON arguments only when needed.

Twright checks the IDs, exports, dependencies and saved source without importing the driver. Each accepted result creates a fresh pair of files in the project root, `twright-<uuid>.mjs` and `twright-<uuid>.plan.json`. Reopen the latter with `twright watch <path>`. Keep secrets in the environment. Treat generated code and all of its imports as executable with your permissions.

### Explore and verify on save

Use `createVerifiedPlanner` only if you have a trusted observer and an isolated runner for unreviewed code. The original `createAgentPlanner` still generates code for manual review without executing it. Native AI Watch is unchanged.

```js
import { author, createVerifiedPlanner, watchAgentPlan } from '@softprobe/e2e/twright'
import { observe, verify } from './test-environment.mjs'

const viewer = await watchAgentPlan({
  flow: process.argv[2],
  onSave: createVerifiedPlanner({
    author,
    tools: {
      page: 'Inspect the controls on a test page. Supply a relative path.',
      dependencies: 'Find backend dependencies for a UI operation. Supply its name.',
    },
    observe,
    verify,
  }),
})
console.log(viewer.url)
```

Your test environment defines the available tools and enforces their scope. A tool name and description tell the agent what it can ask for. The agent supplies a string `input`. The host's `observe({kind, input})` checks the request and returns approved JSON data. Restrict navigation, credentials and side effects at the host boundary. Never treat tool inputs as shell commands or arbitrary URLs.

The agent must request at least one observation. On each turn, `author` receives `spec`, `tools`, `observations`, `attempt`, `remainingObservations` and the previous failed draft and result when available. Return `{requests: [{kind, input}]}` for one or more observations, or return a complete `{driver, source, bindings}` draft. Throw to stop. The packaged Codex author uses structured replies in a temporary directory. Each call shares the Markdown, inherited contexts, skills, tool descriptions and observation history with Codex. Repairs also share the preceding code and run evidence. Only supply information approved for your agent.

Before using this mode, implement `verify({root, planFile, plan, attempt})` for your environment. Saving Markdown authorizes this callback to run fresh, unreviewed code. Execute in a disposable environment with restricted files, network and credentials. Copy the validated inputs at the same relative paths. Return the individual `results[0]` from `twright agent run <planFile>` for this attempt, including on test failure. Supply optional `diagnostics` as text. Set `repairable: false` for product failures, unsafe retries and environment failures, including assertions thrown inside a Markdown action. Throw if the runner failed to execute. Do not accept a verdict supplied by generated code. The host is responsible for isolation and trustworthy evidence. Keep each attempt’s artifacts and check important business outcomes independently of the generated assertions.

The default budget is six observations and three candidate runs per save. Set `maxObservations` and `maxAttempts` to change it. Only Playwright and e2e plans with [independent checks on every expected outcome](#review-expected-outcomes) can retry a failed action automatically. The author may repair interactions and selectors while the original outcome bindings and independent checks stay fixed. Failed expectations stop verification. Each attempt has distinct files for inspection.

**Verified** means this exact plan passed every item and each independent check returned matching evidence. A previously approved prose-only expectation permits one candidate run. A successful driver-only run returns a plan path for manual review and stays **Ready**. A failed run requires a new review before trying a new draft. The returned path alone does not establish verification. Review the generated assertions, imports and evidence before selecting **Start test**. When wrapping the planner in an `onSave` handler, pass through the original input object to preserve the verification result for that save.

### Verify and replay Maestro plans

Use the optional Codex `authorMaestro` callback or your own author. It requests observations from the same scoped host tools and returns `{driver: 'maestro', source, bindings}`. Supply one complete native YAML flow as `source`. Each binding has the Markdown `id` and a positive integer `commands` count. Assign every top-level command in order. Each expected outcome must include a required native assertion. For tests requiring Arex, the coding agent supplies a second field, `injection`, containing the complete TypeScript source for the project’s mobile injection API. Keep the YAML limited to native UI commands. A test without injection omits the field. Existing flows with `env.AREX` must be regenerated with a separate TypeScript file.

Twright writes `twright-<uuid>.yaml` and `twright-<uuid>.injection.ts` alongside the plan. The plan records both paths in `module` and `injection`, plus a content hash for each dependency. To bind existing files, include `--injection test.injection.ts` in `twright agent plan`, or pass the `injection` path to `twright_agent_plan`. Use `twright agent diff` to inspect changes to either file. Regenerate the pair if either changes.

```js
import { authorMaestro, createVerifiedPlanner, runMaestroPlan, watchAgentPlan } from '@softprobe/e2e/twright'
import { tools, observe, withMaestro } from './mobile-environment.mjs'

const device = process.argv[3]
if (!device) throw new Error('Supply a test device ID')
const mobile = { device, withMaestro }
const viewer = await watchAgentPlan({
  flow: process.argv[2],
  ...mobile,
  onSave: createVerifiedPlanner({
    author: authorMaestro, tools, observe,
    verify: ({ root, planFile }) => runMaestroPlan({ root, planFile, ...mobile }),
  }),
})
console.log(viewer.url)
```

Install Maestro CLI on PATH. Use a dedicated test device and disposable backend. Run the example with `node watch.mjs path/to/test.flow.md <device-id>`. Put the allowed app ID, observation interfaces and injection format in the project context. Every verification attempt and every manual replay gets its own run directory. The host implements the same lifecycle for both.

```js
export async function withMaestro({ header, commands, source, injection, device, runDir, signal, frame, log }, run) {
  // Implement both operations in the trusted application adapter.
  validateMobilePolicy(header, commands, source, injection, device)
  const session = await startTestSession({ header, injection, device, runDir, signal, frame, log })
  try {
    await run()
    await session.verifyReceipts()
  } finally {
    await session.close()
  }
}
```

Supply `validateDraft({source, injection, header, commands})` to check Maestro YAML and the injection policy before device access. Invalid command counts, rejected policies and execution failures stop the attempt. Inspect and correct the draft before explicitly generating again. A valid Maestro run still provides native command evidence and host receipts. Maestro does not support the independent web checks, so it requires manual assertion review and cannot receive the **Verified** badge.

Check the app ID, command allowlist, interpolation, test inputs and requested injections before launching the app. Both hooks receive the exact YAML and optional TypeScript as strings, the parsed header and command array. Twright never imports or executes the injection module. Require the policy when the test depends on injection. Validate it against your approved API and evaluate only in isolation. The execution hook also receives the workspace root and plan. Reject unsafe commands and scripts. Call `run()` once and await it. Throw on any unmet requirement, missing receipt or cleanup failure. Return approved diagnostics to the agent only. Paired plans require a host lifecycle. The CLI cannot run those plans directly.

In **Generated Code**, inspect **Maestro YAML** and **Arex injection TS** independently. Each tab shows the original bound file. The TypeScript tab appears only for paired plans. During replay, the host may send JPEG frames with `frame(buffer)` and status with `log(text)`. **Stop** cancels Maestro. Maestro runs the flow as a single process, so pause and manual browser controls are unavailable. Twright reads the fresh `commands.json` after that process finishes. Only a successful process, complete required records, matching assertions and successful host verification can pass. Keep native artifacts and device frames private.

## Review expected outcomes

Write the intended behavior in plain Markdown. The person reviewing the test should be able to understand it without reading assertions. The coding agent can inspect the application and permitted traces to propose how to verify it. Observations during exploration cannot redefine success.

~~~md
## Expected Outcome
- The receipt shows a confirmed payment.
- Exactly one payment was recorded.
~~~

Keep the proof separate. For example, an author could prepare a local `proof.json` proposal.

~~~json
{
  "checks": [
    {"id":"receipt","outcomes":[1],"description":"Look for the confirmation on the receipt.","assertion":{"selector":"#receipt","visible":"Payment confirmed"}},
    {"id":"charge","outcomes":[2],"description":"Read successful payments for this booking.","assertion":{"check":"payments","args":{"count":1}}}
  ],
  "verifierHash":"REPLACE_WITH_REVIEWED_MODULE_SHA256"
}
~~~

Each stable ID identifies a check within the case. Map each check to its one-based outcome numbers. Every outcome needs coverage. Several checks can support the same outcome, and one check can support multiple outcomes. Use an empty list for a required technical policy. Use `afterStep` with a one-based step number to observe a transient state, for example the absence of a payment before a retry. Otherwise exact visible labels are read before teardown and host checks run after lifecycle verification and cleanup.

~~~sh
twright agent propose twright/flows/checkout.flow.md --proof proof.json
twright review twright/flows/checkout.flow.md
~~~

An agent can propose through `twright_agent_propose` over MCP or `proposeChecks(ws, flow, proof)` in the SDK. No MCP tool approves a proposal. Only the reviewer should approve in Watch or run `twright review twright/flows/checkout.flow.md --approve REVISION` after inspecting the source, proposed checks, fault, observation scope and verifier. Store the reviewed result in version control under `twright/reviews/`. Protect this directory and the checks in CI and code review. Content hashes detect edits but cannot authenticate an approver. Native workspace code runs with your privileges.

Run `twright agent spec <flow>` again after approval. Write one binding per returned item, including one for each proof check, in the supplied order. The approved revision covers the Markdown source, mapped checks and trusted module hash. After any scenario or verifier revision, propose and review again before regenerating. Arbitrary assertion edits in a driver cannot replace the approved checks. An independent mismatch ends automatic repair. Preserve the separate injection module during repairs.

Legacy inline assertions remain supported. Do not mix inline checks with a review mapping. Prose without a mapping can be explored after manual review and provides driver evidence only. It cannot earn independent verification or enable automatic repair. Use Playwright or e2e for reviewed web assertions. Maestro and the built-in compiler cannot execute them.

### Trusted check modules

Pass `--checks checks.mjs` to Watch, agent run, agent suite or the MCP server at startup. For named checks in a proposal, set `verifierHash` to the reviewed module’s SHA-256 digest. Omit it for visible-only checks. Pin the module with `--checks-hash <sha256>`. This digest covers the module file. Review imports separately. A module exports a checks object. Each check throws on mismatch and returns a nonempty observation on success. Use the optional observe callback for per-run listeners before driver navigation. For a test that needs both a checkpoint and a final observation, export an async `afterStep({page, runDir, step, observations})` callback. Twright awaits it after every successful numbered step. Record the pre-retry value in the object returned by `observe` and compare it in the final trusted check. The SDK accepts these same callbacks and their `verifierHash` on the host options. A host can return `{observed, findings: ["…"]}` to flag non-blocking concerns or `{inconclusive: "Missing delivery receipt"}` to report incomplete evidence. Missing proof blocks a verified pass and yields a nonzero run or suite exit. Never take callbacks or verifier module paths from generated code.

~~~js
import assert from 'node:assert/strict'
import { readPayments } from './ledger.mjs'

export function observe({ page }) {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  return { errors }
}

export const checks = {
  async payments({ runDir, args, observations }) {
    assert.deepEqual(observations.errors, [])
    const payments = await readPayments(runDir)
    assert.equal(payments.length, args.count)
    return JSON.stringify({ payments: payments.length })
  },
}
~~~

A named check receives the Playwright page and context, root, baseURL, flow, item id, runDir, signal, the reviewed args and the observation object. Validate business state against a trusted source. A driver string or a screenshot alone cannot verify a payment. Independent checks protect against mistaken implementations, not malicious code executed inside the same process.

For a trusted Playwright plan, use `twright agent run --video example.plan.json` to save a WebM recording alongside the trace. The result and evidence JSON include `videoFile` even when an assertion fails. Video can contain sensitive browser data. Ordinary plan execution leaves recording off. The Travel OTA QA adapter enables it for every attempt.
