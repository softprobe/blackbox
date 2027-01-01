# Review changes and run saved tests in Blackbox

Sign in to Blackbox once and select the workspace that owns your repositories.
Open **Twright** in Explorer. The active repository limits the reviews, test
files and executions shown there. A session in Explorer can still span services
from several repositories.

## Review a pull request

Choose a repository and open a pull request. The list shows open changes.
Opening a specific number reads the current base and head from GitHub and
requests CI checks for that exact head. GitHub comments provide discussion,
not an execution verdict. Use the linked Twright run for test evidence. A
green result on another commit or a baseline does not clear the change.
When a team has no saved flows, it can still review the change and native CI.

## Use Git folders as suites

Choose a repository and revision under **Test flows**. Each Markdown file
ending in `.flow.md` under its configured root defines a case. A folder includes
all cases under its subfolders. Context, plans and driver sources do not add to
the count. A path only identifies a case together with its repository and commit.

Read a file before running it. Use a draft for a change to the steps or outcome.
A move changes the path and a fork creates a separate file. Review the proposed
changes before requesting a test PR. Existing runs keep their original revision.
Changing a file never carries over a passing result.

Select a file, a folder or the repository's full regression. A search narrows
the visible list only. Review the application, runner, commit and selected files
before starting. A workspace needs a trusted runner and reviewed plans to
execute tests. An unavailable runner or a missing plan is a gap in coverage.

## Check a dependency failure

In an Explorer session, select an outbound HTTP client span. An authorized
operator can choose **Verify a variation**, review the request method and
route template, choose a temporary fault, and describe the expected user
behavior. Confirm the connected sandbox revision before starting a paid
investigation. Only the reviewed instruction goes to the QA agent. Headers,
payloads, query strings and recorded credentials stay out of the instruction.
This requests a fresh investigation, with no writes to the original session.
Inspect the run in Watch for actual delivery and the user-visible
outcome before proposing a saved test. A timeout tests exception handling,
not elapsed time. If the target cannot reproduce the operation, leave the
question unverified.
