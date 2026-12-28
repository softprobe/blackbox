# Test suites

Run `npx uwright watch` from a project root to open the test library. The existing `watch <flow>` and `watch <file.plan.json>` commands still open one test. Opening the library does not start a test or call an author.

## Files in a project

```text
uwright/
  config.yaml
  flows/
    CONTEXT.md
    checkout/
      CONTEXT.md
      retry.flow.md
      success.flow.md
    search/
      success.flow.md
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
- For each native driver the active plan lives at `uwright/plans/<relative case without .flow.md>/<driver>.plan.json`. The case portion is relative to `flowsDir`, even for a custom flow tree. Commit that plan along with the referenced source files, shared imports, context and dependency locks. Paths in a plan are relative to the project root. Preserve source paths so relative imports keep working.
- The built-in AI compiler uses its own locks. It needs no coding agent. Generated plans use Playwright handler modules, e2e session modules or Maestro YAML. An optional paired `.injection.ts` belongs to the trusted host. Editing the Markdown, either source, or a pinned dependency invalidates that implementation. Selecting a different author only affects future generation. If the context, assets or target change on disk, reopen the case before generating. A change to a pinned input during execution also invalidates the result.
- Store reports, traces and screenshots in the private artifacts directory. Each execution gets fresh evidence. Never commit credentials or raw session payloads.

Use [a captured Blackbox session](SESSION.md) to propose a new case from approved evidence. Review the Markdown before adding it to the suite.

## Review and run

Choose the driver. Review Generated Code and the exact file paths before running. Select a case, a folder or the entire suite. Every selected case must satisfy the same target. A missing plan, unsupported target, stale source or failed check prevents a passing suite. Fix the code or choose a compatible target. Keep every requested assertion.

```sh
npx uwright agent drivers
npx uwright agent spec uwright/flows/checkout/retry.flow.md
npx uwright agent plan uwright/flows/checkout/retry.flow.md --driver playwright --module retry.mjs --bindings retry.json
npx uwright agent suite uwright/flows/checkout --driver playwright
npx uwright agent suite --driver playwright
```

Without `--out`, the plan command creates the appropriate suite path and refuses to overwrite an existing plan. Use `--out` to create a separate candidate for review. Check its diff before replacing a trusted implementation. `uwright agent suite` accepts a case path, a folder path, or no path for all cases. It runs trusted code with your permissions, in order, without author calls. It returns JSON and a nonzero exit on any unsuccessful result or empty selection. For the built-in compiler use the existing `uwright run` command.

## Authors and execution hosts

Use `watchSuite({ authors: { ... } })` from the SDK to identify the available authors by name. Use explicit `--author` selections in the CLI to opt into [Codex and Claude Code](AUTHORS.md). An author can also operate externally through CLI or MCP. Keep the credentials and test environment with the host.

```ts
import { createSuiteAuthor, watchSuite } from 'uwright'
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
