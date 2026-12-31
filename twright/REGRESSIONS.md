# Regression tests in a PR review

Twright publishes a finding as soon as there is evidence for it. The reviewer
records why a test is worth maintaining. Reuse existing coverage first. An
investigation may finish with no saved tests.

**Targeted** selects tests for the change and unresolved findings. **Full**
covers the complete pinned inventory plus accepted proposals. A test without a
runnable plan remains visible. A blocked execution leaves the review incomplete.
A customer retry belongs in the test steps. Run each selected version once.

A reviewed case has a stable identifier. Its version covers the exact source,
inputs, assertion and verifier. Keep the version it replaces when extending a
case. Reusing a title never replaces an existing test. Twright preserves a
private snapshot with each review so replay can use the same files even after
a test branch is deleted. Replay requires a fresh authorization and an
intact snapshot. It uses no AI credits.

Run proposals in isolation before publishing them. A repository owner can
opt in to automatic test PRs when connecting a repository. Otherwise a
maintainer authorizes publication separately. A test PR targets the exact
application branch that was checked. A declined proposal leaves the finding
and earlier results intact.

### Running reviewed Playwright flows

For a standard Twright workspace, commit the Markdown, approved review, Playwright
plan, driver and referenced sources. A Playwright plan with visible assertions
runs against the PR's offline application. Use a root npm start script that
listens on PORT. The browser uses the configured localhost URL, viewport and
timeout. Use relative imports or built-in modules in the driver. The observer
receives the exact reviewed files. It cannot import replacements from the PR.
A missing or stale approval, a custom verifier or an unsupported browser leaves
the test blocked. Arex packages use the separately configured injection host.

### Waiting for CI

When an approved test matches a running Actions step on this head, Twright
tracks that run, job, attempt and step. It completes other selected work,
releases the investigation worker and refreshes one Actions inventory for
all waiting cases. A confirmed result updates the existing Check. Twright
does not dispatch the test while CI owns it. A missing or conflicting result
or a wait that exceeds the review time limit leaves the case blocked.

### Linking a finding to a saved test

A failed verification and its saved regression share one report only when the
proposal cites that exact verification, the saved version ran on the same
build, and the inputs, assertion, environment and observed mismatch agree.
The report links to that run. Similar titles alone carry no weight. A
follow-up on the same PR revision keeps the original run identity. Watch
checks access and review scope again before it opens that snapshot.
