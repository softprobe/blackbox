# Twright in Blackbox Explorer

Open **Twright** in the Blackbox sidebar to browse the current workspace’s
test runs. A shared link opens the same run after normal Blackbox sign-in.
The workspace switcher and **Sign out** apply to Twright as well as Explorer.
A link gives no additional access. If the run belongs to another workspace,
select that workspace and open the link again.

The sidebar entry appears when the workspace dashboard is installed on
the Explorer origin. The page at `/explorer?twright=runs` hosts the existing
Watch dashboard under the Blackbox navigation. Explorer fetches run data
and recordings with its current user session and workspace selection.
The dashboard uses temporary media URLs and has no separate login.
Workspace owners and admins can start and stop runs. Members can review
the reports and replays. Other users cannot read them.

For server configuration, see [the Twright controller](../twright/recordings/README.md).

## Browser verification

Build the sibling Twright package with `cd twright && npm ci && npm run build`
from the repository root. In `explorer/`, run `pnpm install --frozen-lockfile`,
`pnpm exec playwright install chromium --only-shell`, then `node tests/twright-runs.mjs`.
The test runs both UIs with local account and recording fixtures. No staging credentials are needed.
