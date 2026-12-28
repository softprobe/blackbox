# Coding agents in Watch

Start from a trusted project. Install and sign in to the local coding agents you want to use. Pass each agent explicitly.

~~~sh
npx uwright watch --driver playwright --author codex --author claude
~~~

Pick a saved case and a driver, then select Codex or Claude Code. For plain Markdown with visible web outcomes, choose **Propose checks** in Test plan. Inspect the exact visible text, selector and timing. If the proposed checks match the intent, choose **Approve checks**, then **Generate**. A proposal cannot approve itself. Changes to the case require a new review.

For server state, injections or other outcomes requiring trusted observations, ask a project-aware coding agent to [propose independent checks](AGENT.md) via CLI, MCP or the SDK. The built-in proposal prompt only supports visible labels. It receives the same approved context as plan generation. The project owns the actual server checks and their versions.

The same agents can author Playwright, e2e and Maestro. Selecting another agent leaves existing implementations available. Selecting a different driver opens that driver's plan. The built-in compiler remains independent.

Review the plan, generated source and any injection module before pressing Run. Execution uses your account permissions. A failed generation leaves the previous plan in place. Missing sign-in, unavailable clients and generation errors surface in Watch. Uwright never retries with another provider. You can always run a reviewed plan without an agent.

## Data and permissions

Generate only from material approved for sharing with the selected provider. The agent receives this case's Markdown and ordered item IDs, the applicable context files, workspace skills and the driver contract. Exclude credentials, sensitive data and raw session payloads. Use sanitized descriptions of screen controls, service calls and available injection APIs in context files. Declared secret values in Markdown or context block generation.

Watch runs the local CLI in a temporary directory with a limited environment, tools disabled and no persisted agent conversation requested. Use a Codex CLI with ephemeral execution, config isolation and schema output, or Claude Code with safe mode and JSON schema output. The CLI must be authenticated in that mode. The provider's own terms, retention and usage charges apply.

## What gets verified

The CLI integrations propose checks and generate source. Watch validates the driver, item bindings, source files and plan hashes. A valid draft needs a real execution to pass. For injection, describe the project's typed API in context and run Watch with the matching host. A paired plan cannot run without a host.

Use the [suite SDK](SUITES.md#authors-and-execution-hosts) to register custom agents or injection hosts. For live app exploration, access to approved Blackbox observations, test execution and repair during generation, supply a verified author and isolated verification tools as described in the [agent guide](AGENT.md). The default CLI agents have no access to those tools.
