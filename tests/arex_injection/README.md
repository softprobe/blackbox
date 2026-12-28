# Travel OTA Playwright injection cases

This checkout uses the [88 classic tests](https://github.com/softprobe/demo-ota/tree/20c9075595ecd31ce6a71ae40e94f28852625160/tests/arex-inject)
from the public demo repository. The tests call the injection driver directly.
The runner fetches only the test sources and TypeScript and Playwright
configuration. It verifies each file against `suite.sha256` before use.

Use Node.js 24.15 or later, npm and curl. From this directory, prepare and
inspect the tests without starting a backend.

```sh
node fetch-suite.mjs
npm ci --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund
npm run verify-sdk
npm run typecheck
npx --no-install playwright test --list
```

The lockfile pins the published `@softprobe/injection`, `@softprobe/e2e` and
`@softprobe/tracing` packages and their npm integrity hashes. When updating
them, install all three together with `npm install --save-dev --save-exact`.
Use the same release for the three packages. The tests require replay IDs
on delivery receipts and W3C replay context on the browser requests.

To update the suite, change the commit in `fetch-suite.mjs` and regenerate
`suite.sha256` from that revision's `tests/arex-inject` directory.

```sh
shasum -a 256 playwright.config.ts specs/*.ts src/*.ts tsconfig.json
```

`npm run verify-sdk` compares the installed packages with both npm lockfiles
and the pinned versions. It rejects duplicate SDKs and non-registry sources.
To save the verified versions, registry URLs and integrity hashes, pass an
output file with `npm run verify-sdk -- /tmp/sdk.json`.
