# Twright

[Review pull requests and run Git-backed suites in Blackbox](WORKSPACE.md)

Twright makes browser testing easier to write and cheaper to run. Describe a user journey in Markdown. AI helps you create and update the test, while routine runs replay it without relying on AI to drive every step.

With a coding agent, [author and run driver-native plans](AGENT.md) using the agent’s own reasoning. The `twright agent` commands make no model calls. The standard `twright run` and `watch` commands below continue to use the built-in AI compiler and locks by default.

Use `twright watch status.plan.json` to [review generated code and run a web plan live](AGENT.md#review-generated-code-and-run-a-plan-in-watch). This viewer serves the code locally. With a trusted observer and an isolated runner, you can [let your coding agent explore the app, run candidates and repair broken interactions on save](AGENT.md#explore-and-verify-on-save).

For [cloud PR reviews](GITHUB.md#automatic-cloud-review), run the [Twright service in Blackbox](recordings/README.md). Follow Cursor’s investigation, watch Playwright live and review the new test cases on GitHub.

## Manage a suite

In a trusted workspace, run `twright watch` without a file. The [suite layout](SUITES.md) uses one `.flow.md` file per case. Folders under `twright/flows/` group related tests. Open a case, create one in a subfolder or fork an existing case. Write expected outcomes in plain language. [Review how each outcome will be checked](SUITES.md#review-changes-to-success-criteria) separately from the generated code. Saving a suite case writes the file without starting a test or calling a coding agent.

Choose a case, folder or the whole suite. Watch runs cases one at a time, tracks each outcome and continues after failures. Stop ends the current run and skips remaining cases. Selecting a finished case restores its results and logs for this session. Keep the private Watch URL local.

The built-in compiler uses your existing locks and AI settings. Choose Playwright, e2e or Maestro to inspect a saved plan and its generated files. Only run code you trust, including every module in a batch. Changing the coding agent affects the next generation request. It leaves existing implementations intact. Generation requires an explicitly configured author. A missing or changed plan blocks that case until reviewed again. Paired Arex files require an injection host. The [suite SDK](SUITES.md) accepts trusted authors and hosts.

A trusted host can add a user-reviewed fork from a captured session. Pass the Markdown only after reviewing the source actions and sanitized traces. Creating a case never replaces another file. If your editor writes a new case directly, call `session.refresh()` to rediscover the tree.

```ts
import { watchSuite } from '@softprobe/e2e/twright';

const session = await watchSuite();
await session.createCase('twright/flows/checkout/retry.flow.md', reviewedMarkdown);
console.log(session.url);
// On shutdown, await session.close().
```

Use `twright watch <file.flow.md>` or `twright watch <file.plan.json>` to open the dedicated single-test view.

## Install or upgrade

Download the [Twright executable](RELEASING.md#install-the-executable) for your OS and add it to your PATH. Run `twright init` in your application and `twright watch` to open the editor. The executable includes the UI, CLI, MCP server and JavaScript runtime. Opening the editor requires no Blackbox server, Node.js or npm. The first browser test may download Chromium. Projects provide the dependencies their own test drivers import.

For JavaScript integrations, use [`@softprobe/e2e/twright`](https://github.com/softprobe/softprobe-js/tree/main/packages/e2e) with the executable on PATH. The SDK locates the installed runtime with `twright runtime`. Use `@softprobe/injection/twright` for optional Arex hooks.

**Moving from Uwright**

Install the executable and replace `uwright` commands with `twright`. Update JavaScript imports to `@softprobe/e2e/twright`. Update MCP clients to use `twright_*` tools and rename `UWRIGHT_*` variables to `TWRIGHT_*`. Restart your editor or MCP client.

Keep your existing `uwright/config.yaml` or `uwright.config.yaml` and project files in place. Run `twright validate` from the project root. Twright reads the original paths for flows, recordings, reviews, proposals and plans. It refuses mixed configurations. Skip `init` on an existing project.

New projects use `twright/`. Moving files to that path changes case identities. If you do move them, back up the project, update path references and ignore rules, and regenerate and review plans, checks and recordings. Never edit review hashes to force approval.

## Get started with the built-in AI compiler

You need credentials for OpenAI or Google Gemini, and a web app to test. Twright defaults to `gpt-6-luna` with OpenAI and `gemini-4-hydrogen` with Gemini. The first browser run downloads Chromium automatically.

1. In your app's repository, create a starter configuration and flow:

   ```sh
   twright init
   ```

   `twright/config.yaml` points to the DemoAir flight search app. For your own app, change `target.baseUrl` and update `twright/flows/flight-search.flow.md`. The starter flow demonstrates a London to Paris search:

   ```markdown
   ---
   name: Search London to Paris flights
   ---

   ## Steps
   1. Open the flight search home page at `/`.
   2. Select `London Heathrow (LHR)` as the departure airport and `Paris Charles de Gaulle (CDG)` as the arrival airport. Keep the default departure date.
   3. Click the Search button.

   ## Expected Outcome
   - The flight search results page shows at least one button named `Select →`.
   ```

2. Set credentials for the configured provider in the shell. Keep API keys out of Git. Validate the flow and open the live viewer:

   ```sh
   # OpenAI
   export OPENAI_API_KEY="your-openai-api-key"
   # Gemini API key mode
   export GOOGLE_GENERATIVE_AI_API_KEY="your-google-api-key"
   # Or Gemini ADC mode
   gcloud auth application-default login
   export GOOGLE_VERTEX_PROJECT="your-google-cloud-project"
   export GOOGLE_VERTEX_LOCATION="global"
   twright validate
   twright watch twright/flows/flight-search.flow.md
   ```

3. Review the steps in the browser and select **Start test**. The viewer shows the application, actions, checks, and logs. When the flow passes, Twright saves its lock under `twright/locks/e2e/`. Review the lock and commit it with the Markdown.

If the viewer does not open, use the URL printed in the terminal. Press Ctrl-C in the terminal to stop the watch server. The URL grants control of the local run; keep it private.

## Run and replay tests

Run these commands from the directory containing `twright/`:

```sh
twright run                         # Run all flows in heal mode
twright run twright/flows/flight-search.flow.md   # Run one flow
twright run --mode strict           # Replay locked actions
twright run --headed                # Open a visible browser for the app under test
twright watch twright/flows/flight-search.flow.md --mode strict
twright watch twright/flows/flight-search.flow.md --headed
twright lock status
twright lock diff
```

Heal mode reuses recorded actions and can ask the model to find a replacement when an action is missing or stale. It publishes updated locks after a successful run. Strict mode checks the lock before opening the application and replays locked actions without model-selected navigation. Both modes evaluate checks against the current page, and those model-assisted checks can make model calls. A passing replay therefore does not depend on a past model verdict, though model-assisted checks can still vary.

The terminal shows flow and step progress, a final result summary, and run statistics. Detailed runtime messages are saved to `run.log` beside each run's artifacts. E2e runs also save an HTML report and a Playwright trace. A run stops on the first failure and reports how many flows were not run. For e2e runs, **inconclusive** means Twright could not establish the requested result, for example because compilation, navigation, or a model-assisted check failed. A **failed** value comparison means the observed value differed from the captured value; review the evidence and instructions before attributing it to the app. A model-assisted check that cannot confirm the expectation is inconclusive, since a provider error or an ambiguous test can look like an app problem. Both failed and inconclusive runs exit nonzero. Passing means the recorded checks passed, not that every part of the app works.

Watch lets you pause after a step, control the page, edit the Markdown, and ask the model to help clarify an assertion. Save the Markdown before selecting **Rerun**. Environment variables are read when watch starts. Restart it after changing them.

## Run from Node.js

Import the web runner from `@softprobe/e2e/twright` in trusted test code. Give each run a fresh lifecycle when the test needs backend evidence or request interception. Markdown describes behavior and cannot import handlers.

```ts
import { runFlow } from '@softprobe/e2e/twright';

await runFlow({
  flow: 'twright/flows/search.flow.md',
  mode: 'strict',
  async start({ context, baseURL }) {
    const responses: number[] = [];
    const onResponse = (response: import('playwright').Response) => {
      if (response.url() === new URL('/api/search', baseURL).href) responses.push(response.status());
    };
    context.on('response', onResponse);
    return {
      beforeStep({ source, line, text }) {
        console.log(source, line, text);
      },
      verify() {
        if (responses.length !== 1 || responses[0] !== 200) throw new Error('Expected one successful search');
      },
      stop() {
        context.off('response', onResponse);
      },
    };
  },
});
```

`runFlow` uses the workspace configuration, reports and locks. Choose `heal` to record or refresh a plan or `strict` to replay it. The promise resolves with a report or rejects on failure.

- Twright awaits `start({ root, flow, baseURL, context })` after preflight, before the first application request. `root` defaults to the current directory and is absolute in hooks. `flow` is relative to it. If startup throws, the starter must unwind its own partial setup.
- The optional `beforeStep` runs before each authored item, including setup, nested skill invocations and postconditions, outcomes and teardown. It receives the live `page`, top-level `flow`, document `source`, `line`, `section`, one-based section `index`, `text`, `kind`, `id` and optional `parentId`.
- After the flow succeeds, Twright awaits `verify({ page })`. It awaits `stop()` exactly once for every started lifecycle, including on errors, before closing the managed browser. Verification and cleanup must both succeed for a passing run and a new lock. If the flow and cleanup both fail, the error includes both failures. Managed runs retain the original hook error as a cause for programmatic use. Log the redacted message, since the original cause may contain sensitive data.

### Use existing Playwright actions and assertions

With an isolated Playwright test fixture, call `runPlaywrightFlow` before navigating. Keep the first navigation in a step. The caller owns the page and context. This path uses no workspace config, AI, skill expansion or locks.

```md
---
name: Search flights
---
## Steps
1. Open the flight search.
## Expected Outcome
- The search form appears.
```

```ts
import { expect, test } from '@playwright/test';
import { runPlaywrightFlow } from '@softprobe/e2e/twright';

test('search', async ({ page, baseURL }) => {
  await runPlaywrightFlow({
    flow: 'twright/flows/search.flow.md',
    baseURL: baseURL!,
    page,
    steps: {
      'Open the flight search.': async ({ page }) => { await page.goto('/search'); },
      'The search form appears.': async ({ page }) => { await expect(page.getByRole('form')).toBeVisible(); },
    },
  });
});
```

Pass the same `start` hook here to verify backend behavior. Bind every setup, step, expected outcome and teardown item by its exact text, including punctuation and inline Markdown. Use distinct text for each. Twright rejects missing, duplicate or stale bindings before starting and runs the callbacks in Markdown order. An assertion must throw or reject on failure.

## Organize your tests

Commit `twright/`, including its config, flows, skills, context, non-sensitive fixtures, and locks. Review generated lock changes for sensitive data before committing. `twright/.gitignore` excludes local artifacts and lock publication state. Existing workspaces using `twright.config.yaml` continue to work with their configured paths.

Twright records full Playwright traces and screenshots in `twright/local/artifacts/`. These can contain credentials, page content, and network data. Keep them out of Git and restrict access to CI artifacts. Each run prints the report and trace paths. Open a trace with `npx playwright show-trace <path-to-trace.zip>`.

For sign-in flows, declare secret environment variable names in the flow or skill and supply their values through the environment. Do not put secret values in Markdown or lock files. Review generated locks before committing them.

## Configuration

Configure Twright in `twright/config.yaml`. Existing workspaces can continue using `twright.config.yaml`. The `target` section is required. The other sections have defaults.

### OpenAI

Set `ai.provider: openai` or omit `ai.provider`. Twright uses `gpt-6-luna` by default. Set `OPENAI_API_KEY` in the environment.

```yaml
ai:
  provider: openai
  defaultModel: gpt-6-luna
```

### Gemini

Set `ai.provider: gemini`. Twright uses `gemini-4-hydrogen` by default. Gemini supports API key and Application Default Credentials (ADC) authentication.

For API key authentication, set `ai.geminiAuth: api-key` or omit it. Set `GOOGLE_GENERATIVE_AI_API_KEY` in the environment.

```yaml
ai:
  provider: gemini
  geminiAuth: api-key
```

For ADC, set `ai.geminiAuth: adc`. Set `GOOGLE_VERTEX_PROJECT` and `GOOGLE_VERTEX_LOCATION`. Authenticate with `gcloud auth application-default login` or set `GOOGLE_APPLICATION_CREDENTIALS` to a credentials file.

```yaml
ai:
  provider: gemini
  geminiAuth: adc
```

### Shared AI settings

The model settings below apply to both providers. Set `ai.defaultModel` to use one model for compilation, navigation, and judgment. Set a role override to use a different model for that task.

| Setting | Default | Purpose |
| --- | --- | --- |
| `ai.defaultModel` | `gpt-6-luna` for OpenAI; `gemini-4-hydrogen` for Gemini | Model used by all three roles unless overridden |
| `ai.compilerModel` | `ai.defaultModel` | Model that compiles flow steps and checks |
| `ai.explorerModel` | `ai.defaultModel` | Model that selects browser actions |
| `ai.judgeModel` | `ai.defaultModel` | Model that judges model-assisted checks |
| `ai.maxStepsPerExplore` | `8` | Maximum action steps in one exploration |
| `ai.maxModelCallsPerFlow` | `30` | Model-call limit. The e2e runtime applies it per operation. |

### Workspace settings

| Setting | `twright/config.yaml` default | `twright.config.yaml` default |
| --- | --- | --- |
| `version` | `"2"` | `"2"` |
| `flowsDir` | `./twright/flows` | `./flows` |
| `lockDir` | `./twright/locks` | `./.twright/lock` |
| `artifactsDir` | `./twright/local/artifacts` | `./.twright/artifacts` |

Set these paths to move flows, locks, or run artifacts.

### Target settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `target.platform` | `web` | The supported target platform |
| `target.baseUrl` | Required | Base URL for the app under test |
| `target.browser` | `chromium` | Browser: `chromium`, `firefox`, or `webkit` |
| `target.headless` | `true` | Run the browser without a visible window |
| `target.viewport.width` | `1280` | Browser viewport width in pixels |
| `target.viewport.height` | `800` | Browser viewport height in pixels |

### Execution settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `execution.runtime` | `e2e` | Runtime: `e2e` or `legacy` |
| `execution.mode` | `heal` | Run mode: `strict`, `heal`, `record`, or `off` |
| `execution.defaultTimeoutMs` | `5000` | Default timeout for browser operations |

The e2e runtime supports `heal` and `strict` modes. Use `--mode` to override `execution.mode` for one run. The model-call limit applies per e2e operation, rather than across an entire flow. See the [execution lock specification](design/lockfile-spec.md) for lock behavior and recovery.

If an interrupted lock publication blocks a run, use `twright lock recover`. The command refuses to overwrite conflicting external edits.

### Compare a value across steps

In the e2e runtime, use separate steps to capture and compare the text of a unique accessible element or the value of a labeled input:

```md
1. Remember the text of the only heading as record.
2. Click Switch view.
3. Verify the text of the only heading equals the remembered record.
```

Twright compares the trimmed values exactly. The source must resolve to one visible element. Captures are local to the current flow or skill invocation and are read again on every run, including strict replay. Twright stores the source in the execution plan, not the captured value. Password fields are not supported. Run artifacts and browser traces can still contain page data.

## Current limits

- The e2e runtime is a preview. Model judgments are not deterministic and may fail or be incorrect. Review the report and clarify assertions when necessary.
- A recorded relative target such as “first session” can refer to the previously recorded item after the list order changes. Check the selected item independently.
- Natural-language guardrails are model instructions, not independently enforced safety rules. Use a test environment and test data.
- OpenAI and Gemini are supported model providers. The built-in compiler targets the web. [Driver-native plans](AGENT.md) also support Maestro. Static validation cannot resolve every natural-language reference.
- Locks do not yet support all dynamic values and asset-path inputs. Lock diffs show full changed records rather than a concise semantic summary.
- Tests can fail when the target UI, data, network, authentication, or model provider changes. Full trace creation can also fail.

The legacy runtime remains available in the source repository. See the [PRD](prd.md) and [implementation plan](implementation-plan.md) for planned work.

## Develop and release

From the `twright/` directory of the Blackbox repository, run the following commands.

```sh
npm ci
npx playwright install chromium
npm run verify
npm run build:binary
npm run test:binary
```

See [RELEASING.md](RELEASING.md) for standalone GitHub Releases and the `twright-v1.2.3` tag convention.

Run `npm run verify` for type checking, formatting and lint checks, tests, a build, and CLI and MCP smoke checks. Live AI tests are skipped unless `TWRIGHT_LIVE_AI` contains a JSON AI configuration. For example, set `TWRIGHT_LIVE_AI='{"provider":"gemini","geminiAuth":"adc","defaultModel":"gemini-2.5-flash"}'`, `GOOGLE_VERTEX_PROJECT`, and `GOOGLE_VERTEX_LOCATION`, then run `npx vitest run tests/live-ai.test.ts`. To test OpenAI instead, set `TWRIGHT_LIVE_AI='{"provider":"openai","defaultModel":"your-model"}'` and `OPENAI_API_KEY`. These tests make real model calls and may incur cost.

See the [verification guide](verification/README.md) and [feature map](verification/features/README.md) for focused checks by user feature.

## GitHub

[Set up PR checks and manual sandbox runs with Cursor](GITHUB.md).
