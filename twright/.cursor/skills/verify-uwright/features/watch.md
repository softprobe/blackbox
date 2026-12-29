# Watch

Watch opens a local browser view where you can follow a flow, control the page, pause execution, edit the Markdown, clarify checks, and rerun.

## Sub-features

- `watch-open` starts a protected local viewer for a selected flow.
- `watch-stream` shows the page and step progress.
- `watch-pause` and `watch-resume` control execution at step boundaries.
- `watch-manual-control` sends clicks, keys, text, and scrolling to the target page.
- `watch-edit` saves Markdown edits only when the source revision still matches.
- `watch-clarify` suggests revised assertion text through the configured model.
- `watch-rerun` starts a new run from saved Markdown.

## How to get to it (user POV)

- Run `npx uwright watch path/to/flow.flow.md`.
- Review the plan and choose **Start test** in the browser.
- Pause, control the page, save a clarification, and choose **Rerun**.

## Driving it with Playwright

Preconditions:

- Dependencies and Chromium are installed.
- The watch tests launch their own local page and viewer.

- **Viewer and plan.** Run `npx vitest run tests/watch.test.ts`. The browser displays the plan and status for parent steps and child actions.
- **Stream and pause.** The test observes the live page image, requests a pause, and confirms the viewer reaches the paused state.
- **Manual action and edit.** The test sends browser input and verifies that stale Markdown revisions are rejected.
- **Clarification and rerun behavior.** Inspect `tests/watch.test.ts` before extending the flow. Keep model requests behind the configured-provider boundary.

## Gotchas

- Watch requires `execution.runtime: e2e` and accepts `heal` or `strict` mode.
- Environment variables are read when Watch starts. Restart it after changing credentials.
- The local Watch URL grants control of the run. Keep it private.
- Save Markdown before choosing **Rerun**.
