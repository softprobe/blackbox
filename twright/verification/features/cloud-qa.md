# Cloud PR investigations

Run `npx vitest run tests/qa-cloud.test.ts tests/qa-launch.test.ts tests/qa-dashboard.test.ts tests/github-qa.test.ts tests/github-review.test.ts`, then `npm run build && node tests/qa-dashboard-ui.mjs`. These offline checks use controlled service responses. They establish no claim about provider access or live deployment.

For a live check use a disposable same-repository PR and an approved account with a spending cap. Record the SHA, delivery, job and cloud run IDs. Check duplicate delivery, a newer head, Stop, failed execution, timeout and service restart. Require one active investigation, terminal cleanup, no pending agent leases and no unbounded external worker. Never include credentials or raw payloads in public proof.

Watch Playwright before terminal publication, then verify the signed-in Replay against the same attempt. Check independent sessions, trace hashes, video digests, source and selected-versus-delivered Java receipts. Reproduce a failure twice on the head and run the identical test against the base. Confirm an existing fault is distinguished from a new regression. Follow the App comment to the review and test PR. Require at least two independent new scenarios and rerun the test PR using **Saved regressions** with no Cursor request. Keep intentional defects off protected branches.

Exercise a browser request that triggers several Java calls, such as purchasing baggage. Verify that Replay shows each distinct receipt in the same root trace. Reject duplicate calls and any root trace reused by a different attempt.

Interrupt the controller after GitHub creates the App check. Restart with the same data volume. Verify the interrupted check ends as cancelled and completed or unrelated checks stay unchanged. Redeliver the event and confirm that no second investigation starts.
