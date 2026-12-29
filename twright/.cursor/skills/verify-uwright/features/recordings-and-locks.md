# Recordings and locks

Uwright stores accepted browser actions and bindings in reviewable lock files so a flow can replay them and report when its source or UI has changed.

## Sub-features

- `lock-record` publishes a flow's actions and bindings.
- `lock-strict` replays accepted actions without model-selected navigation.
- `lock-heal` proposes replacements for stale actions and republishes after success.
- `lock-status` reports missing, stale, and complete state.
- `lock-diff` shows changes to recordings and plans.
- `lock-recovery` recovers interrupted publication and migration state.

## How to get to it (user POV)

- Run `npx uwright run --mode record` to create or refresh a recording.
- Run `npx uwright run --mode strict` to replay it.
- Run `npx uwright lock status` and `npx uwright lock diff` to inspect it.
- Run `npx uwright lock recover` if publication recovery is required.
- Run `npx uwright lock migrate` to migrate legacy locks.

## Driving it with Vitest and the CLI

Preconditions:

- Dependencies are installed and Chromium is available.
- Use the isolated workspaces created by the tests. Do not point lock commands at customer data.

- **Legacy locks.** Run `npx vitest run tests/locks.test.ts`. The tests verify portable writes, stale writers, failed publication, and recovery.
- **E2E recordings.** Run `npx vitest run tests/e2e-lock.test.ts`. The tests cover fingerprints, atomic publication, stale recordings, and conflict handling.
- **Lock differences.** Run `npx vitest run tests/e2e-diff.test.ts`. The output includes plan and action changes.
- **Navigation records.** Run `npx vitest run tests/navigation-action.test.ts`. Same-origin navigation replays, while cross-origin and secret-bearing targets are refused.
- **Installed CLI.** Run `node tests/package-smoke.mjs`. The packaged CLI initializes a fresh workspace, validates it, and reports strict replay failure for a missing lock.

## Gotchas

- Strict mode requires complete, fresh recordings before it opens the app.
- A failed assertion must not publish an updated lock.
- Recovery refuses to overwrite edits made outside the interrupted transaction.
- Full traces and screenshots can contain credentials and page data. Keep them out of Git.
