# Blackbox capture status

Set `INGESTION_KEY` in the process environment to enable the Vercel AI SDK integration in the CLI. It exports to the Explorer OTLP HTTP proxy as service `Uwright` in environment `production`. Keep the key in the deployment's secret store. The SDK may export model prompts, responses, and tool inputs and outputs. Flow text, page content, and other sensitive data can appear in those values. Existing application redaction does not guarantee that all captured content is safe.

This checkout is a local CLI and stdio MCP server, not a deployed web application. Its optional Watch server binds a random loopback port and uses a secret token in URLs; command bodies can contain source code and typed text. Browser capture has not been configured. There is no container, Linux host deployment, or fixed listener on which to configure OBI. The AI exporter has not been correlated with the existing e2e run ID, and end-to-end capture remains unverified.
