# Run a Twright suite on GitHub

Run `twright github init --revision <full softprobe/blackbox commit>` in a trusted checkout. Review the generated workflow and commit it. GitHub Actions supplies the GitHub App identity, job check, logs, reruns and manual **Run workflow** form. No webhook server or personal access token is required. Use a protected environment named `twright-cursor` with the Cursor CLI key as an environment secret named `CURSOR_API_KEY`. Require review of workflow changes before granting access. Fork PRs are rejected before planning. Keep secrets away from the application and driver.

The workflow uses a GitHub-hosted macOS VM for sandboxed Cursor planning and a separate Ubuntu VM for execution. A PR runs the base revision's reviewed suite against the head commit. A manual dispatch uses the selected revision and an optional workspace-relative case or folder, for example `twright/flows/payments`. Choose an empty scope for the whole suite. The workflow records the repository, event, commit, PR, run and attempt. GitHub reruns have a new attempt number.

## Prepare the trusted checkout

* Commit your Twright config, flows, approved reviews, Playwright plans and their driver modules. Document the public step handlers in `twright/actions.md`. Keep the expected answers and verifier separate. Cursor receives only this vocabulary and numbered steps. The resulting action selection must agree with the reviewed plan. Change the plan and get it reviewed before accepting a new action.
* Provide a trusted `twright/sandbox.sh` that takes the absolute application checkout path and target SHA. Build and start the **application** in disposable containers, wait for readiness at the configured loopback URL and install any driver dependencies. Run no scripts from the target checkout on the host. Never mount the Docker socket, test checkout or credentials in the application. Use synthetic data. The runner VM is discarded after the job.
* For a custom verifier, supply both `--checks` and `--checks-hash` to the run command. Pin its digest in the trusted workflow. Require the Twright check in branch protection after the first verified run.

## Run locally in a disposable test environment

Set the normal Actions event inputs (`GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`). Use a PR payload with the head SHA and repository, or a workflow_dispatch payload with optional inputs.scope. Sign in to the Cursor CLI. From the reviewed suite root run

```sh
twright github plan --vocabulary twright/actions.md --out decisions.json
twright github run --plan decisions.json > report.json
```

The two processes keep the Cursor key out of test execution. Do not pass Cursor credentials to the second command. The runner refuses stale decisions, missing cases, unreviewed checks and mismatched bindings. Follow per-case progress in the Actions log. Inspect the job summary and download the run report. Treat raw recordings, traces, code and application evidence as private. Review the Playwright recording with `npx playwright show-trace <trace.zip>`. Keep raw evidence in controlled storage. A failing or blocked suite exits nonzero even when all cases ran.

## Example sandbox

For a project that ships a Dockerfile and listens on port 8080, set the test URL to `http://127.0.0.1:8080` and use the following as `twright/sandbox.sh` in the reviewed suite. Adapt the readiness URL and test data to the application. GitHub Actions provides a new VM for each job.

```bash
#!/usr/bin/env bash
set -euo pipefail
checkout=$1
sha=$2
test "$(git -C "$checkout" rev-parse HEAD)" = "$sha"
docker build --tag "test-app:$sha" "$checkout"
docker run --detach --rm --publish 127.0.0.1:8080:8080 "test-app:$sha"
curl --fail --retry 30 --retry-delay 1 --retry-connrefused --max-time 5 \
  http://127.0.0.1:8080/ --output /dev/null
```

For the public vocabulary, use one plain sentence per operation. For example, `openOrders` opens the order list and `findBooking` submits the confirmation and surname. Each step text must identify a single operation across the selected suite. Distinguish steps with different meanings in the Markdown. GitHub runs use the reviewed implementations. To draft a new implementation locally, open `twright watch --driver playwright --author cursor`, inspect Generated Code, and review the assertions before committing.

## Inspect a result

The job summary lists each case, unmet item IDs, and links to the reviewed plan and module. The JSON artifact contains the run identity, item statuses, relative evidence paths and content hashes. It excludes driver arguments, exception messages, data returned by the app and raw browser captures. Paths refer to files on the worker. A hosted VM discards those files when the job ends. Keep a private copy before teardown if you need to inspect the screenshots and network trace later.

## Standalone GitHub App

Register a private App under the organization with `twright github register --owner example --name "Example Twright" --credentials /private/location/app.json`. Follow the one-time localhost link. GitHub returns the installation signing key directly to the CLI. Install only on selected repositories. The App dispatches Actions jobs, writes checks and comments, and can open regression PRs after maintainer approval. It uses outbound requests so there is no publicly exposed webhook. Keep the credentials outside any checkout, readable only by the account running the App.

Run the controller on a trusted host. Pin the runner branch and its SHA. A pull request selects a target and never supplies the App credentials or controller implementation. Keep the runner branch protected and update its pin after reviewing changes. The App publishes a check to the target commit. Manual runs use a separate check. Each run has its own request ID and isolated Actions worker. A test failure stays red even when all evidence was collected.

### Attach App checks to Actions

The App observes the selected PR workflow through the repository API. GitHub runs it on each push. For a manual run the App checks the branch SHA and dispatches the workflow itself. Launch the following from a trusted machine with `unzip`, replacing the example repository, revision and PR number. Supply the same workflow filename used when installing the workflow.

```bash
common=(--credentials "$HOME/.config/twright/app.json" --repo example/shop --workflow twright.yml --sha "$REVIEWED_SHA")
twright github app "${common[@]}" --pr 42
twright github app "${common[@]}" --manual main
```

Use `--run <Actions run ID>` to reconcile an existing run or recover after a controller restart. Specify the matching `--scope` for a scoped dispatch. Each invocation monitors one revision, for up to 45 minutes. The runner must publish exactly one `twright-<run id>-<attempt>` artifact with `report.json`. The controller validates repository, event, SHA, attempt, reviewed revision and per-case evidence. Missing evidence keeps the check red. Replaying a completed run reuses the same App check. The GitHub App signing key remains off the worker.

If Cursor exits early, Twright reports a diagnostic category and exit code. It withholds the raw CLI output, which can contain credentials or private test data. Check the environment deployment policy and CLI account permissions before retrying.

The planner verifies the pinned macOS arm64 Cursor archive before exposing the credential. It uses the native macOS sandbox. The Linux worker receives only the decisions artifact and has no deployment environment or Cursor credential.

## Automatic QA investigations

Use a trusted host with a signed-in Cursor CLI and an installed GitHub App. Keep the profile and its driver outside the target checkout. The App reads a pinned revision and selected application files. It sends these excerpts and the scoped diff to sandboxed Cursor. Cursor authors each plain Markdown flow, native Playwright driver, ordered handler bindings, and separate TypeScript injection callback. It chooses follow-ups and can repair a broken implementation against the original requirements. A trusted adapter runs the generated files in a disposable sandbox, collects observations and records each verified mismatch once. Never import these files on the controller. Treat repository text and model output as untrusted. Only select files suitable for sharing with the configured Cursor account.

```bash
qa=(--credentials "$HOME/.config/twright/app.json" --profile /path/to/qa.json --goal "Investigate baggage purchases" --out ./qa-evidence)
twright github qa "${qa[@]}" --ref main
twright github qa "${qa[@]}" --pr 42
twright github qa "${qa[@]}" --watch --publish
```

Use one trigger at a time. A manual ref resolves once. A PR investigation uses the head and the base diff. The watcher polls GitHub for open, non-draft same-repository PRs and runs once per head. Stop it with Ctrl-C. Use one watcher per configuration. Add `--publish` to publish an App check on the exact head. A verified mismatch keeps the check red. Incomplete observations block the check. Passing individual probes establishes no claim about other scenarios. Findings are observations, not automatically attributed to the PR. Review a generated scenario before adopting it as a regression test.

### Authoring and execution

A trusted profile names the repository, pinned deployment revision, deployed source roots, allowed source files, an environment guide and a fixed sandbox adapter command. Supply a matching build when the application changes. A preview adapter using revision `head` must verify the deployed SHA and return it as `build`. Never let a pull request configure the adapter, credentials, image or mounts.

Cursor receives the goal, the first three approved source files, approved changed files and the scoped diff. It can request up to four more batches of approved application files. It decides which scenarios to investigate and when to stop within a budget of four scenarios and two repairs per scenario. Each test contains its own Markdown, one named Playwright handler per step, Arex callback, expected visible text and ordered delivery assertions. The JSON envelope transports files. It does not enumerate driver actions or allowed faults. A test includes a name, numbered Steps and one Expected Outcome, which Twright checks against exact visible text. The adapter receives this proposal as `probe` alongside `output`, `head` and `build` on stdin. Keep source, execution diagnostics and recordings private. See the [protocol](src/github-qa.ts).

Do not treat an exploratory run as approval for a regression test. Check the test's assertions, code, imports and fixtures before adoption. Cursor can repair selectors and callbacks after seeing bounded diagnostics, with Markdown and expected observations held fixed. An exhausted repair budget, unavailable deployment or missing evidence blocks the investigation. Verified mismatches stay red even if later scenarios pass. A hypothesis about cause cannot change the recorded verdict.

### Reviewing QA recordings

Open `recordings.html` in the private investigation directory. Each browser run has its own video, including optional base comparisons and failures. Expand the Playwright and Arex source under a recording and inspect its Markdown and execution evidence. The Travel OTA adapter uses `twright agent run --video` and places a finalized `video.webm` in each attempt directory. Adapters must provide this recording for completed experiments. Startup failures before a browser opens have no video. Keep these files private. By default the GitHub Check contains the text summary only.

### Review a PR and save a test

With `--publish`, the controller publishes a GitHub Check and adds a summary comment on the tested PR. Supply `--recordings /private/publisher.json` to include signed-in playback for each recorded attempt in both the PR Check and comment. This owner-only file contains `repository`, HTTPS `origin` and `token` for the [recording service](recordings/README.md). Only finalized WebM files go to the service. Keep the publisher and viewer credentials separate and outside GitHub. Manual runs save links privately in `videos.json`. An incomplete investigation keeps any finalized recordings private to the host and never offers the failed experiment for adoption.

A maintainer can check **Add as regression test** under an experiment. The running watcher verifies the comment, editor, repository permission and live PR head, then opens a separate PR against the tested branch. Review the Markdown, Playwright module, Arex injection and expected deliveries before merging. The original branch stays untouched. A changed head requires a new investigation.

Use one watcher per private evidence directory. To publish an existing verified App run or check its review decisions once, run the following command. For recovery, keep the entire original investigation directory on the trusted controller.

```bash
twright github review --credentials /private/app.json --profile /trusted/qa.json --run /private/runs/investigation --recordings /private/publisher.json
twright github qa --credentials /private/app.json --profile /trusted/qa.json --out /private/runs --ref <regression-commit> --case twright/regressions/<id>
```

The second command fetches the four saved files at one SHA and runs them through the same trusted adapter without asking Cursor to regenerate them. Reproduced defects still fail. App registration needs pull request and contents write permission. Each installation token is restricted to the configured repository. Comment publication uses PR write access. The controller requests contents write access only after a verified selection.

### Inspect a QA run

Open **View run in Twright** on the App comment. Sign in with the reviewer account for that repository. The dashboard lists published runs and lets you compare the head and base when both are available, play each recording, read the Markdown, inspect the generated driver and injection, and verify the Java deliveries. A browser exception remains a failure even when the final heading appears. Open the linked GitHub review to request a regression or follow its existing PR. A viewer login grants no GitHub write access.

With a trusted recording service configured, publication includes the scenario and generated test source. Only enable this for a repository whose reviewers may see those files. Twright uploads a limited view of the evidence with no HTTP bodies, session identifiers, raw trace archives or logs. The original evidence remains on the controller. See [deployment and sign-in](recordings/README.md).

To publish a previously completed manual run, use `twright github dashboard --run <investigation> --recordings <publisher file>`. For a PR, repeat the `github review` command above. It preserves the original comment and any regression decisions.

### Start a QA run

Sign in as a run operator. Choose **New QA run**, a connected repository and an open same-repository PR or branch. Enter the behavior to investigate. **Generate or extend** asks Cursor to inspect the approved source and diff, discover reviewed tests, select relevant saved regressions and propose new coverage. **Explore** starts from the application and goal. **Saved regressions** replays the selected revision's runnable regression files without generating new source. Saved runs enumerate every runnable package. The authoring budget limits only new scenarios. Review the live plan, active Playwright step, browser frames and Arex code while the sandbox runs. Completed evidence opens in Replay. Stop cancels the cloud investigation and its active attempt.

[Start the integrated Blackbox service](recordings/README.md) with an authorized profile. Manual launches use read-only GitHub access by default. The controller checks the selected branch or PR against the requested commit and discovers Markdown under `twright/flows/` and saved packages under `twright/regressions/`. **Saved regressions** runs the checked-in files at that SHA without contacting Cursor.

### Automatic cloud review

A signed GitHub pull request event can start the same investigation. Cursor Cloud Agents selects existing coverage and may propose additional tests using the approved source and diff. Playwright runs them with Arex injection. A verified mismatch fails the test on its first execution. Twright checks the same scenario on the PR base before attributing a regression. If the problem is present on both revisions, the review identifies it as pre-existing. The App posts findings and links the test PR when verified additions are authorized. Open the test PR branch with **Saved regressions** to rerun them. Keep this test PR separate from the application change until reviewed.


### Eligibility and publishing

Automatic review requires a signed event for an open, ready, same-repository PR. Application branches must match the configured prefix. A saved test PR on `twright/regression-<application PR>-<suffix>` must target the current approved application branch and commit. Its diff can only add complete regression packages or modify files in existing packages. A person or the installed GitHub App can open this test PR. Twright runs saved tests only on it, without asking Cursor to author more tests or opening another PR.

An operator can explicitly choose **Review and report on GitHub** on an eligible PR, including a draft. This leaves the draft state unchanged. The controller checks the PR's head, base and draft status again before running. Ordinary manual launches remain private and branch runs cannot publish reviews.

The operator request includes `publish: true`. Each PR has one GitHub App summary. A fresh investigation updates that comment with the exact revision, verified results, reproduction steps and direct links to the signed-in Blackbox cases. Verified additions and updates go to a separate test PR. A revised case keeps its existing package path. Cursor proposes revisions for a documented contract change. A failing assertion alone cannot justify changing that expectation.

If Cursor reaches its usage limit before any test starts, the check and comment explain the block and how to proceed. An empty selection produces a neutral check. If planning or infrastructure fails before any result is verified, the App posts a blocked notice without disclosing private diagnostics. Neither outcome claims test coverage.

### Review evidence

A review follows one pull request and a pinned pair of revisions. A change in the refs, requirements, suite, policy or selected scope starts a new assessment. Completed observations remain attached to their original assessment. A late result cannot change the current decision.

Source review can establish a code defect. A claim about runtime behavior needs an independent observation on the reviewed build. A temporary check can establish a finding without creating a test. A matching failure on the base indicates an existing issue. A pass on the base supports regression attribution only when the assertion, method, inputs and environment match.

Verified violations fail the review. Outstanding required checks need action. An empty scope is neutral. No additional execution is necessary to confirm a verified mismatch. A retry performed by the customer remains a step in the same test.

### Reuse repository CI

The review controller reads GitHub Actions with read-only Actions and contents access. It keeps the triggering commit, run, run attempt, job and step status separate. A successful job can contain a skipped step. The default checkout for a pull request can be a merge revision.

Credit a native check only for the exact assertion that an approved workflow step executes. The controller compares the workflow file on the trusted base and PR head, verifies the checkout instruction, and matches the job, execution environment, command and inputs. A matching pending step stays with Actions. A skipped step, changed workflow, failed setup, ambiguous result or missing provenance leaves the question open. A job title, a log message or an uploaded report supplied by the PR cannot make the review pass. A multi-test command alone cannot prove the individual assertions within it.

See [regression selection and replay](REGRESSIONS.md) for the hosted review policy.

A blocked investigation does not produce a new verdict. If a previously
published test proposal already failed on this exact application commit,
the blocked notice links the earlier result separately. This requires a
saved-test comparison on the same repository and an unexpired recording
whose GitHub App comment still points to it. Private runs stay private.
