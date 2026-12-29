# CLI and MCP

The CLI creates and validates workspaces, runs flows, and manages locks. The MCP server exposes flow operations to compatible agent clients.

## Sub-features

- `cli-help` lists the supported commands.
- `cli-init` creates the starter workspace and ignore rules.
- `cli-validate` reports flow and skill validation.
- `cli-run` selects flows and modes and reports results.
- `mcp-tools` exposes the catalog, validation, run, lock diff, and screen inspection tools.
- `mcp-validate` validates a workspace over a real stdio MCP session.

## How to get to it (user POV)

- Run `npx twright --help` for commands.
- Run `npx twright init` to create a workspace.
- Run `npx twright validate` or `npx twright run` to work with flows.
- Start the agent connection with `npx twright mcp`.

## Driving it with the package smoke and MCP client

Preconditions:

- Build the package with `npm run build`.
- The smoke tests create and remove their own temporary package/workspace.

- **Installed package.** Run `node tests/package-smoke.mjs`. It packs Twright, installs the tarball in a temporary workspace, runs `init` and `validate`, and checks strict-run reporting.
- **MCP client.** Run `node tests/mcp-smoke.mjs`. A real stdio MCP client verifies the package name, version and `twright_*` tools and calls catalog, validation, lock diff, strict run, and screen inspection tools against isolated local state.
- **CLI flags.** Run `npx vitest run tests/cli-args.test.ts`. The checks verify flow selection, `--mode`, and `--headed` handling.
- **Full command surface.** Run `npm run verify`. The command includes package and MCP smoke checks.

## Gotchas

- Run the package smoke after building. It tests the packaged `dist` output, not source imports.
- The MCP smoke starts a child process. Let its cleanup finish before reusing its temporary workspace.
- The default target URL in a new workspace is DemoAir. Change it before running against a different app.
