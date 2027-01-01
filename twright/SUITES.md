# Test suites

Run `twright watch` from a project root to open the test library. The existing `watch <flow>` and `watch <file.plan.json>` commands still open one test. Opening the library does not start a test or call an author.

## Files in a project

```text
twright/
  config.yaml
  flows/
    CONTEXT.md
    checkout/
      CONTEXT.md
      retry.flow.md
      success.flow.md
    search/
      success.flow.md
  reviews/
    checkout/
      retry.json
  plans/
    checkout/
      retry/
        playwright.plan.json
        maestro.plan.json
      success/
        playwright.plan.json
    search/
      success/
        playwright.plan.json
  locks/
  local/
    artifacts/
```

- The configured `flowsDir` is the suite root. Each nested directory is a suite of all its descendant cases. Each `.flow.md` file is one case. Discovery uses workspace-relative paths in lexical order, so identical names in different folders remain distinct. Keep folder context in `CONTEXT.md` and reusable instructions in `.skill.md`. Neither file is a case.
- Create or fork a case inside the flow tree. A fork copies the saved Markdown into a new path. Edit the copy to change the scenario. It has its own ID and inherits the destination's context. No compiled locks, plans or evidence are copied. A save checks the source revision and validates Markdown before replacing it.
- For each native driver the active plan lives at `twright/plans/<relative case without .flow.md>/<driver>.plan.json`. The case portion is relative to `flowsDir`, even for a custom flow tree. Commit that plan along with the referenced source files, shared imports, context and dependency locks. Paths in a plan are relative to the project root. Preserve source paths so relative imports keep working.
- The built-in AI compiler uses its own locks. It needs no coding agent. Generated plans use Playwright handler modules, e2e session modules or Maestro YAML. An optional paired `.injection.ts` belongs to the trusted host. Editing the Markdown, either source, or a pinned dependency invalidates that implementation. Selecting a different author only affects future generation. If the context, assets or target change on disk, reopen the case before generating. A change to a pinned input during execution also invalidates the result.
- Store reports, traces and screenshots in the private artifacts directory. Each execution gets fresh evidence. Never commit credentials or raw session payloads.

Use [a captured Blackbox session](SESSION.md) to propose a new case from approved evidence. Review the Markdown before adding it to the suite.

## Review changes to success criteria

Write the scenario in ordinary Markdown. Describe the starting conditions,
the actions and what a person should observe.

```md
## Setup
- I have a pending order.

## Steps
1. Pay by card.

## Expected Outcome
- I see a payment confirmation.
- The order records exactly one successful payment.
```

**Save Markdown** stores the draft. Ask your coding agent to propose how
to check each outcome. For example, inspect the confirmation heading
and compare the original order's payment records before and after
checkout. The agent can [propose checks](AGENT.md) through the CLI or SDK.
With Codex or Claude Code connected, choose **Propose checks** to draft
visible label checks for Playwright or e2e. For custom hosts, attach a
`propose(spec)` callback to your suite author. Return the same check
proposal accepted by `proposeChecks`. Select the case again after an
external change.

In **Test plan**, choose **Review checks**. Look for uncovered outcomes,
changed conditions and removed checks. Expand the checks to inspect the
actual values and observation points. **Approve checks** applies to the
revision shown. A changed proposal or Markdown requires fresh review.
Approval does not run code. Review the driver and injection code separately
before starting a run.

Keep the approved record under `twright/reviews/` with the case. Protect
review changes through your repository's review policy. Editing a case
with an approved mapping saves a draft and leaves the old checks intact.
Ask the agent for new checks before generating a new plan.

In **Live view**, review the expected and observed results. A failed
check means the observation contradicted the requirement. An inconclusive
check means evidence was missing. Both prevent a verified pass. Findings
describe additional observations outside the approved requirements.
Review a finding before deciding whether to add a requirement.

A case with driver assertions alone requires manual review before
generation and cannot receive the **Verified** badge or automatic repairs.
Use Playwright or e2e for independent web checks. The native compiler and
Maestro cannot run browser observations. Existing inline assertions remain
readable for migration. Avoid combining them with a separate check proposal.

### Review an external edit

From the project root, inspect what changed. Compare `before` and `outcomes`
with the business requirement, including the values inside each check.

```sh
twright review twright/flows/checkout/retry.flow.md
```

If the change is intentional, paste the displayed `revision` in place of
`REVIEWED_REVISION` and approve it. Regenerate the affected plan afterward.

```sh
twright review twright/flows/checkout/retry.flow.md --approve REVIEWED_REVISION
```

### Pin a trusted verifier

For outcomes that depend on a backend, review the [check module](AGENT.md#trusted-check-modules)
and its imports before running any of them. Confirm that missing evidence
and mismatches throw an error. The module runs with your permissions.
Record its SHA-256 digest from a trusted copy.

```sh
shasum -a 256 checks.mjs
```

Replace `REVIEWED_SHA256` with the recorded digest. Store that value in
reviewed CI configuration. Computing a fresh hash on every run would accept
an edited verifier. The pin covers this file alone, so review dependencies
and lockfile changes separately.

```sh
twright watch --driver playwright --checks checks.mjs --checks-hash REVIEWED_SHA256
```

## Review and run

Choose the driver. Review Generated Code and the exact file paths before running. Select a case, a folder or the entire suite. Every selected case must satisfy the same target. A missing plan, unsupported target, stale source or failed check prevents a passing suite. Fix the code or choose a compatible target. Keep every requested assertion.

```sh
twright agent drivers
twright agent spec twright/flows/checkout/retry.flow.md
twright agent plan twright/flows/checkout/retry.flow.md --driver playwright --module retry.mjs --bindings retry.json
twright agent suite twright/flows/checkout --driver playwright
twright agent suite --driver playwright
```

Without `--out`, the plan command creates the appropriate suite path and refuses to overwrite an existing plan. Use `--out` to create a separate candidate for review. Check its diff before replacing a trusted implementation. `twright agent suite` accepts a case path, a folder path, or no path for all cases. It runs trusted code with your permissions, in order, without author calls. It returns JSON and a nonzero exit on any unsuccessful result or empty selection. For the built-in compiler use the existing `twright run` command.

## Authors and execution hosts

Use `watchSuite({ authors: { ... } })` from the SDK to identify the available authors by name. Use explicit `--author` selections in the CLI to opt into [Codex and Claude Code](AUTHORS.md). An author can also operate externally through CLI or MCP. Keep the credentials and test environment with the host.

```ts
import { createSuiteAuthor, watchSuite } from '@softprobe/e2e/twright'
import { generate, alternate } from './my-agents.js'

const watch = await watchSuite({
  driver: 'playwright',
  authors: {
    Codex: createSuiteAuthor(generate),
    'Claude Code': createSuiteAuthor(alternate),
  },
})
console.log(watch.url)
```

Each generator receives `{ spec, driver, contract }`. The contract describes native syntax, fixtures, binding shape, evidence and lifecycle. Return an [agent draft](AGENT.md) with that driver, native source, one ordered binding per Markdown item and optional injection source. This path validates without executing the code. For isolated exploration and repair, `createVerifiedSuiteAuthor` accepts the same options as `createVerifiedPlanner` and adds `driver` and `contract` to the author turn. A custom suite author can instead return the path to a validated candidate plan in the workspace. Publish only plans matching the selected driver and case.

Use `runSuite({ root, driver, scope, withWeb, withMaestro })` to run reviewed plans in CI. The same host adapters work in `watchSuite`. Review local runtime imports from the driver and the injection module in Generated Code. Both sets of imports are pinned. Type-only imports do not run. A paired web plan requires `withWeb`. It receives the browser context, plan, source, injection text, flow, run directory, state and abort signal. Validate the exact injection text against the project's API. Start a fresh injection session and return the usual lifecycle with `verify` and `stop`. A paired web module cannot also supply `start`. A paired Maestro plan requires [withMaestro](AGENT.md#verify-and-replay-maestro-plans). Neither host is installed automatically. Check delivery receipts and business state independently of UI observations. A standalone plan without injection uses the driver's normal lifecycle.

## Git folders in Blackbox

In Explorer, open **Twright → Test flows** and select a repository. The
branch selector separates the default branch from pending edits. Every nested
folder includes its descendants. Search narrows visible files without changing
the run selection. Before confirming a run, check the repository, Git revision,
target build, driver and selected files. **Run case**, **Run suite** and full
regression use one repository and one revision per request.

Owners can delegate a specific flow directory to a signed-in Blackbox workspace
by adding entries to `blackbox.repositories` in the private QA service config.
Install the GitHub App on each permitted repository first. For example:

```json
[
  {
    "repo": "example/web",
    "root": "twright/flows",
    "driver": "Playwright",
    "target": "Web staging",
    "readOnlyBranches": ["test-proposals/login"],
    "write": true
  },
  {
    "repo": "example/services",
    "root": "tests/twright/flows",
    "driver": "Playwright",
    "target": "API staging"
  }
]
```

Optional `readOnlyBranches` appear alongside the default branch in the selector.
Use these to review an existing test proposal without granting the branch
access to a runner. An owner or admin can pause a repository in Blackbox and
reconnect it after checking the installation. Pausing blocks new launches and
GitHub requests for that repository. Existing recordings remain accessible.

The list grants workspace members read access to the configured flow source and
PR review data through the installation. Only delegate repositories whose data
can be shared with the workspace. A member cannot nominate another repository,
commit, path outside the root or runner. Workspace admins and owners can propose
changes when both the GitHub installation and the configuration allow writes.
A save creates a Git commit on a dedicated test branch. Review the diff, then
open a separate test PR. New assertions and driver changes require review.
The default branch stays unchanged until the PR merges.

Without a trusted runner the library is browse-only for execution. Set
`runner` on the repository entry to the trusted workflow source with
`repo`, `ref` and full commit `sha`. Only owners and admins can launch tests,
and only at the confirmed head of the default branch. In Connections, a failed
GitHub check means the installation or its permissions need attention. The
automatic review setting applies to the configured PR profile and its allowed
branch prefix. Pausing it leaves capture, the library and manual runs available.

GitHub can populate a dispatched job's title and repository after queueing it.
Twright waits for completion on the original run ID and first attempt. It
checks the full workflow identity and revision before downloading any report.
