# Review a pull request

Open the Twright link on a pull request or visit `/qa/reviews` after connecting GitHub. Choose a pull request to see what needs fixing, the tested commit and what the review covered. Run history keeps the original assessment for each revision. Opening a review never starts work.

* **Findings** groups observations by bug. Open a finding to see impact, expected and observed behavior, the requirement, how to reproduce it and the next action. Twright calls a failure a regression only when a matching comparison passed on the base commit.
* **Verifications** lists the questions QA investigated and any gaps. Open a record for the source, browser or API observation behind a conclusion. A one-off interaction does not create a permanent test.
* **CI checks** shows GitHub jobs and their steps. A green build can contain a skipped check. Check which revision the workflow used before relying on the result.
* **Test cases** explains the decision to keep, change or defer coverage. Filter the saved suite by status or change. The suite count includes unselected cases and excludes exploratory steps and CI jobs. Follow the separate test pull request when one exists.

A report can be shared with someone who lacks access to source or recordings. Twright checks repository and workspace access on each request. A private or missing record stays unavailable.

## Inspect the exact run

Choose **Inspect test run** on a finding. Hosted Watch opens the saved case at its tested version and the failed step. If the actions succeeded and only the outcome failed, Watch selects that outcome. It does not identify a passing action as the failure. **Back to bug report** returns to the original assessment.

The case browser keeps the complete suite count when filtered. Live view shows frames while a test runs. Start a recording with the player controls when available. The plan, Markdown, generated driver, Arex injection, and run logs come from the same saved version. Native tests can have source without Markdown. Missing artifacts stay unavailable. Hosted Watch is read-only and does not connect to a local editor.

A Blackbox link requires trace access and a verified span in the same workspace, session and run. An uploaded browser trace digest alone cannot locate an Explorer span. For an Arex test with one verified request trace, Watch checks the trace in the selected Blackbox workspace. **Open span in Blackbox** opens Explorer in another tab and leaves Watch on the failed check. The link is omitted if the workspace differs, the capture is missing or incomplete, or several server spans could match.

## Hosted service

The Twright service uses one private SQLite database for repository connections,
reviews and saved test versions. Deploy its browser routes under the Blackbox
origin at `/qa/`. Send signed GitHub events to `/api/github/webhook` on the
separate callback origin. Worker callbacks and the investigation tools share
that origin. They require their own credentials. Browser sessions grant no
access there. The Twright binary contains the reports and Watch assets.

Open [the investigation guide](INVESTIGATIONS.md) for review policy and
commands. Use [the GitHub guide](GITHUB.md) for a standalone runner.
