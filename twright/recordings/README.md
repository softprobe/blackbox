# Run Twright in Blackbox

The Blackbox image contains the dashboard, controller and GitHub publisher. Serve it behind a dedicated HTTPS origin. Run one replica with a private persistent directory. The service uses Node's SQLite for sessions, job state, delivery deduplication, reports and browser recordings. No desktop runner is required. A reviewer can watch a running browser as an operator, reload the page or come back for the replay.

Start `node /app/twright/dist/qa-server.js --config /private/server.json`. To run from source, use `npm ci && npm run build` in `twright/` and replace the executable path with `dist/qa-server.js`. The native equivalent is `twright github runner --config /private/server.json`. The adapter command and its own dependencies must be installed on that host. Point the load balancer to HTTP port 8787 and use `GET /healthz` for process health. Limit public ingress to HTTPS. Use a dedicated private database volume for each repository and access group.

## Configure one repository

Keep server.json and app.json private to the service account, mode 0600. The trusted [QA profile](../GITHUB.md#authoring-and-execution) uses revision `head` and an administrator-supplied cloud adapter. Never source this file or the command from the target branch. Example structure with placeholder values follows.

```json
{
  "origin": "https://twright.example.org",
  "data": "/data",
  "profile": "/private/travel.json",
  "dispatchRepository": "owner/runner",
  "credentials": "/private/app.json",
  "cursorApiKey": "private Cursor Cloud Agents API key",
  "webhookBranchPrefix": "feat/twright-",
  "webhookSecret": "independent random webhook signing secret",
  "viewerHashes": ["sha256-of-the-complete-reviewer-authorization-header"],
  "operatorHashes": ["an-authorized-subset-of-viewer-hashes"],
  "goal": "Investigate changed behavior and adjacent customer journeys."
}
```

Create a dedicated [Cursor Cloud Agents API](https://cursor.com/docs/cloud-agent/api/overview) account with no inherited cloud secrets or integrations. Each investigation uses a fresh no-repository cloud workspace. The controller sends approved source, scoped diff, goals, test context and bounded observations to Cursor. Cursor returns proposals. The trusted adapter runs these on isolated compute. Only the controller handles the GitHub App and Cursor keys. Install the App on the trusted `dispatchRepository` with Actions write access. The adapter receives a separate installation token limited to Actions on this repository. Keep it outside all application and test containers.

Use the [GitHub App](../GITHUB.md) installed on the target repository with checks, pull requests and contents write access. Configure an application or repository webhook with JSON, the signing secret above and **Pull requests** events at `/api/github/webhook`. Test service readiness and manual launch before enabling the webhook. Opening, updating, reopening or marking a same-repository application PR ready can start a review when its head matches webhookBranchPrefix. An eligible regression PR targeting that exact application branch and commit runs only its saved tests. The configured GitHub App may open these test PRs. Omit the prefix to disable automatic reviews. Webhooks skip drafts and forks. Twright rechecks live revisions, deduplicates automatic launches and cancels obsolete work. On verified evidence it posts an App check and a comment. New or revised tests from an application review go in a separate PR against the tested branch. See [eligibility and publishing](../GITHUB.md#eligibility-and-publishing). Inspect generated code before merging.

## Connect a cloud execution adapter

The profile command starts once per attempt in the profile directory. The controller sends JSON on stdin with `output`, `head`, `build`, `probe`, `live`, `attempt` (a new UUID), `origin` and `token`. The adapter starts its loopback receiver on an ephemeral port and writes one JSON line with `port` to stdout. It dispatches the protected workflow with the attempt ID alone. The controller only forwards POSTs to `/api/attempts/<uuid>/` for `claim`, `heartbeat`, `preview`, `artifact` and `finish`, capped at 1 MiB per request.

Require the receiver to verify the GitHub Actions OIDC signature, lifetime, audience, repository, workflow revision, dispatch run and attempt before issuing a one-use claim. Require a distinct run-scoped capability for subsequent callbacks. The job must stop on loss of heartbeat or cancellation. The controller sends SIGTERM at ten minutes and terminates an unresponsive adapter after another 15 seconds.

The adapter verifies the deployed SHA and writes `preview.json` atomically throughout the run. Preserve the exact [observation format](../src/github-qa.ts), Playwright source and trace, WebM, Java receipts and independent [delivery evidence](../src/qa-dashboard.ts) under the supplied output directory. Return success only after validating the received artifacts. Keep application code, generated driver and injection in disposable sandboxes with no host credentials.

## Access, retention and cancellation

Generate independent random 32-byte passwords. Use lowercase SHA-256 hex digests of the complete `Basic <base64(username:password)>` authorization header for viewerHashes. Only members of operatorHashes may launch, watch live or stop a run. Removing a hash revokes its sessions on restart. Viewers see private source and recordings. Sign in directly or choose **Sign in with Twright CLI** and approve only your own browser challenge with `twright github dashboard --viewer <private viewer file> --approve <request>`. The viewer file contains origin, username and password. The secure HTTP-only cookie lasts four hours.

The dashboard lists verified runs at `/runs`. Each WebM is capped at 24 MiB. Published data and local investigation files expire after seven days. Keep the volume private. The dashboard keeps the current browser frame in memory. The adapter’s private evidence directory can also contain the final preview. Closing a viewer leaves the independent job running. **Stop** cancels it. A lost execution connection, shutdown or deadline blocks further attempts and triggers cleanup. Recovery retries deletion of any outstanding Cursor agent before starting another investigation. Do not erase the data directory while a lease is outstanding.

The controller admits one active investigation, at most ten Cursor turns of up to five minutes each and a 30-minute deadline per investigation. A saved regression run uses no model. These limits bound attempts and elapsed time. Configure a spending limit in the provider account as well.

If a run is blocked by Cursor’s usage limit, check the account’s available credits and spending limit before starting another investigation. Saved regression tests can still run without Cursor. For authentication or access failures, check the controller’s API key and the account’s Cloud Agents permissions. The operator dashboard shows a fixed explanation and never copies Cursor’s error text into the run.

After a restart the controller reconciles pending GitHub checks before accepting more work. It cancels the interrupted investigation’s own unfinished check and preserves completed results. Replaying the webhook for that head does not start another paid investigation. Push a new commit to trigger a fresh automatic review.
