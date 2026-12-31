# Review a pull request

Open the Twright link on a pull request or visit `/qa/reviews` after connecting GitHub. Choose a pull request to see what needs fixing, the tested commit and what the review covered. Run history keeps the original assessment for each revision. Opening a review never starts work.

* **Findings** groups observations by bug. Open a finding to see impact, expected and observed behavior, the requirement, how to reproduce it and the next action. Twright calls a failure a regression only when a matching comparison passed on the base commit.
* **Verifications** lists the questions QA investigated and any gaps. Open a record for the source, browser or API observation behind a conclusion. A one-off interaction does not create a permanent test.
* **CI checks** shows GitHub jobs and their steps. A green build can contain a skipped check. Check which revision the workflow used before relying on the result.
* **Test cases** explains the decision to keep, change or defer coverage. Filter the saved suite by status or change. The suite count includes unselected cases and excludes exploratory steps and CI jobs. Follow the separate test pull request when one exists.

A report can be shared with someone who lacks access to source or recordings. Twright checks repository and workspace access on each request. A private or missing record stays unavailable.

## Hosted service

The Twright service uses one private SQLite database for repository connections,
reviews and saved test versions. Deploy its browser routes under the Blackbox
origin at `/qa/`. Send signed GitHub events to `/api/github/webhook` on the
separate callback origin. Worker callbacks and the investigation tools share
that origin. They require their own credentials. Browser sessions grant no
access there. The Twright binary contains the reports and Watch assets.

Open [the investigation guide](INVESTIGATIONS.md) for review policy and
commands. Use [the GitHub guide](GITHUB.md) for a standalone runner.
