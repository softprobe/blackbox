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

Register a private App under the organization with `twright github register --owner example --name "Example Twright" --credentials /private/location/app.json`. Follow the one-time localhost link. GitHub returns the installation signing key directly to the CLI. Install only on the suite repository. The App reads pull request metadata and revision contents, dispatches Actions jobs and writes checks. It uses outbound requests so there is no publicly exposed webhook. Keep the credentials outside any checkout, readable only by the account running the App.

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

Use a trusted host with a signed-in Cursor CLI and an installed GitHub App. Keep the profile and its driver outside the target checkout. The App reads a pinned revision and selected application files. It sends these excerpts and the scoped diff to sandboxed Cursor. A local adapter executes the proposed experiments with Twright, collects observations and independently repeats mismatches. Only the adapter can execute code. Treat repository text and model output as untrusted. Only select files suitable for sharing with the configured Cursor account.

```bash
qa=(--credentials "$HOME/.config/twright/app.json" --profile /path/to/qa.json --goal "Investigate baggage purchases" --out ./qa-evidence)
twright github qa "${qa[@]}" --ref main
twright github qa "${qa[@]}" --pr 42
twright github qa "${qa[@]}" --watch --publish
```

Use one trigger at a time. A manual ref resolves once. A PR investigation uses the head and the base diff. The watcher polls GitHub for open, non-draft same-repository PRs and runs once per head. Stop it with Ctrl-C. Use one watcher per configuration. Add `--publish` to publish an App check on the exact head. A reproduced mismatch keeps the check red. Incomplete observations block the check. Passing individual probes establishes no claim about other scenarios. Findings are observations, not automatically attributed to the PR. Review a generated scenario before adopting it as a regression test.

The trusted JSON profile names a repository, a pinned deployment revision, the application source trees covered by that deployment, a list of source files, supported actions and injection choices, and an executable argument array. Supply the matching build when the application changes. Twright rejects mismatched trees before testing. Adapter input and output are JSON. No agent-generated command, credential or target script is evaluated. The report and trace bundle live in a unique private directory per investigation. Keep local artifacts private.

### Connecting a preview environment

Supply `revision` as a full commit for a prebuilt deployment. For a trusted adapter that provisions a new preview for each PR, set `revision` to `head`. The adapter must inspect the actual deployed revision and return it as `build` in its observation file. Twright rejects missing or different preview revisions. Never run scripts from unreviewed PRs in the controller or pass controller credentials into a preview.

The profile includes `repository`, `revision`, `roots` (Git tree paths), `source` (reviewed files within those roots), `guide`, `operations` (allowed sequences of step names with an injection target and allowed effects) and `command` (fixed executable and arguments). The adapter runs in the profile directory. Its stdin receives a JSON object with `output`, `head`, `build` and `probe`. The probe contains a title, user steps, target, effect, expectation and expected text. Write `observation.json` under the supplied private output directory. See the strict [observation schema](src/github-qa.ts). Return only evidence that can be sent to Cursor and, when publishing, shown on the target repository.

The controller asks for up to three distinct experiments. Cursor chooses each subsequent experiment after seeing the previous results. It can retry an invalid selection once. The controller runs a mismatch again in a fresh session. The App compares browser trace hashes, Java trace IDs, receipts and the observed symptom. Exit code 1 indicates a reproduced mismatch. An incomplete run emits a blocked check and an error. Source diagnosis is optional and never overrides the observations.

### Reviewing QA recordings

Open `recordings.html` in the private investigation directory. Each browser run has its own video, including reproductions and failures. Inspect the matching Markdown and execution evidence in the run directory. The Travel OTA adapter uses `twright agent run --video` and places a finalized `video.webm` in each attempt directory. Adapters must provide this recording for completed experiments. Startup failures before a browser opens have no video. Keep these files private. The GitHub Check contains the text summary only.
