# Twright in Blackbox Explorer

The **Twright** section in the Blackbox sidebar shares the current sign-in,
workspace and browser history. **Pull requests** links to the discussion on GitHub.
Watch, Markdown and Trace open the original QA run for the exact repository,
pull request and commit. Older revisions are listed separately. A test branch
opens in Test flows only when the workspace has approved that branch.

Operators can choose **Review on GitHub** for an eligible pull request.
Check the commit and strategy, then explicitly opt in to publish the report
and any proposed tests. A regular QA run stays private. Draft pull requests
require explicit publication. **Runs** collects saved test results
and Watch recordings. Open a recording for the original player, execution
steps, logs, Markdown and generated code. A shared run URL still opens that
specific recording. Switching workspaces requires access to the new workspace.

**Test flows** reads the selected repository at a Git revision. A folder
selects its entire subtree. Searching the list never changes the selection.
Open one Markdown file, run a folder or preview the full repository. Check
the exact files, commit, application build and driver before starting.
Only an authorized operator can start a run on a configured, trusted revision.
Changes to the branch invalidate an old preview. Runs retain their file selection
and commit after a new revision is pushed.

With repository write access, create, edit, move or fork a flow. Include
folders in the destination path to create a nested suite. Save to the test
branch, inspect **Proposed changes** and open a test PR for review. Switch
back to the default branch to see the current suite. Drafts cannot execute.

Under **Manage**, **Repositories** shows access, review policy, the suite
root and execution target per repository. **Connections** shows which
repositories Blackbox can access through the GitHub App. A GitHub installation
alone does not grant Blackbox access to a repository.

For server configuration, see [the Twright controller](../twright/recordings/README.md).

## Browser verification

Build the sibling Twright package with `cd twright && npm ci && npm run build`
from the repository root. In `explorer/`, run `pnpm install --frozen-lockfile`,
`pnpm exec playwright install chromium --only-shell`, then `node tests/twright-runs.mjs`.
The test runs both UIs with local account and recording fixtures. No staging credentials are needed.
