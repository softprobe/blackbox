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
