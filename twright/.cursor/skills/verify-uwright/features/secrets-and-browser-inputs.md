# Secrets and browser inputs

Flows can use environment-backed secrets and browser actions can be captured or replayed through semantic targets, taps, and same-origin navigation.

## Sub-features

- `secret-declare` loads only declared environment variables.
- `secret-redact` removes secret values from model prompts, reports, and locks.
- `secret-fill` records and replays sensitive field entry without storing the value.
- `tap-capture` maps a real click to one observed semantic target.
- `navigation-record` captures safe same-origin destinations.
- `browser-upload` resolves only workspace asset paths.

## How to get to it (user POV)

- Declare secret variable names in flow or skill frontmatter and set their values in the environment.
- Enter a sensitive value through a flow step and inspect the resulting report and lock.
- Run a flow that clicks, navigates, or uploads a workspace fixture.

## Driving it with Vitest

Preconditions:

- Dependencies and Chromium are installed.
- Use synthetic values and the isolated workspaces created by tests.

- **Secret actions.** Run `npx vitest run tests/secret-action.test.ts`. Recorded state must not contain the secret value.
- **Tap capture and replay.** Run `npx vitest run tests/tap-action.test.ts`. Only a unique control that matches the actual click can be recorded.
- **Model prompt and lock redaction.** Run `npx vitest run tests/runtime.test.ts tests/e2e-runner.test.ts`. The user-visible run and lock must not expose the synthetic secret.
- **Navigation boundaries.** Run `npx vitest run tests/navigation-action.test.ts`. A same-origin path can replay; cross-origin and secret-bearing paths cannot.

## Gotchas

- Use fake values in verification. Never print ADC tokens or production secrets into logs.
- Declare the environment variable name, not its value, in Markdown.
- Full browser traces may contain form contents even when Uwright redacts its own model prompts and locks.
- A click coordinate alone is not a safe semantic recording.
