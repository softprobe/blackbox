# Open Twright runs inside Blackbox

For a single trusted [QA profile](recordings/README.md), use the Explorer
session to view test runs. In the private controller configuration, replace
both `viewerHashes` and `operatorHashes` with this field.

```json
{
  "blackbox": {
    "origin": "https://blackbox.example.org",
    "workspaceId": "5da1cd4f-3cbe-4dde-92ee-fc31a2fe436b"
  }
}
```

Use the workspace ID approved by the owner of the repository and its
recordings. Back up the private volume before switching. The first start
binds the entire volume to this Blackbox origin, workspace and repository.
Later starts reject a different binding or a switch to password access.
Keep separate volumes for separate workspaces and repositories.

Route `/qa/workspace` on the Explorer origin to the controller and preserve
the request host. Keep the existing Twright origin for signed callbacks.
Opening that hostname or a saved `/runs/<id>` link takes the browser to
Explorer. The dashboard uses Blackbox sign-in and sign-out. There is no
additional password, pairing code or Twright session cookie.

Explorer sends the current user bearer and `X-Workspace-Id` on each private
request. The controller checks the selected workspace and membership at
Blackbox `/api/workspaces`. Active members, admins and owners can inspect
reports, source and linked media. Only admins and owners may start, monitor
or stop a live run. Viewers cannot read this private dashboard. Check
`GET /qa/workspace/available` for the public availability signal. A 204
with `X-Twright: available` confirms routing only.

# Connect a GitHub repository to Blackbox

Serve the PR review UI at `/qa` on the **same HTTPS origin** as Blackbox
Explorer and its gateway. Keep the existing Twright hostname for worker
callbacks. Redirect human navigation from that hostname to Blackbox and
forward the exact webhook and worker paths to the controller. Disable
caching, access logs containing query strings, and direct access to
recording storage. Preserve the original host. Use one controller per
private volume.

The chart checks readiness and liveness directly on the pod IP. Only
`GET /healthz` accepts any Host and returns the static body `ok`. Use the
Blackbox origin and `GET /qa/available` to check the public browser route.

In the GitHub App, configure the callback
`https://<blackbox-host>/qa/auth/github/callback`, the signed webhook
`https://<twright-host>/api/github/webhook`, and pull request and issue
comment events. Select repositories explicitly. Require read access to
source and Actions, write access to PRs and Checks, and separate contents
write approval for test proposals. Install on the trusted workflow
repository with Actions write. Keep credentials and the OAuth client
secret in the private controller configuration. Never send them to a worker.

The owner-only server configuration uses `origin` (Twright), `data`,
`dispatchRepository`, `credentials`, `cursorApiKey`, `webhookSecret` and
a `hosted` object with `blackboxOrigin`, `clientId`, `clientSecret`, `slug`
and `funded`. A trusted absolute `profile` path can enable Arex execution. Set funded only for a managed account with a provider
spending cap. A missing entitlement disables spending. The hosted service
does not serve the password dashboard, CLI approvals or direct media URLs.
Do not mix its settings with the standalone profile. Existing private
reports stay on the volume. Back it up before applying the additive
SQLite changes. Stop the service before restoring an earlier backup.

## Owner setup

Visit `/qa/connect`. Continue with GitHub. Confirm the named GitHub account
in your Blackbox session. An existing account can sign in with Google or
email. The controller binds immutable IDs after both sign-ins. It never
matches by email. OAuth tokens and Blackbox access tokens live only in
controller memory. Sign in again after expiry or restart.

Choose a repository you administer and a workspace you own, or create a
private workspace. Approve a per-revision time budget. Automatic review
covers eligible new pushes. Full regression and automatic test PRs are
separate, opt-in choices. Connecting performs no paid work. Disconnect
revokes access to the binding and signals the runner to stop it.

A link carries the original review and evidence selection through OAuth
using a short-lived single-use bookmark bound to that browser. Reads
require current workspace membership and repository access. A link
never grants access. Reauthorize every private request and live frame
against the resource's stored binding and repository. Never trust a
repository name from a request as the resource owner.

In a Supabase-backed gateway the owner enables report access through
`POST /api/workspaces/{id}/review-access` at connection time. This adds
an idempotent workspace marker. Unconnected workspaces keep their roles.
Within that workspace, the viewer becomes a report reader. The restriction
survives disconnect so earlier recordings remain protected.
It can see the reviewed findings but cannot retrieve raw data from
Explorer, SQL, ingestion keys or MCP. Members can inspect evidence and
traces. Administrative actions additionally require repository write
access and a workspace administrator. Local Blackbox remains unchanged.
