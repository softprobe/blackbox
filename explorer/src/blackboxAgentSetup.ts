import type { SpanDetail } from "./api";

export const BLACKBOX_FRAMEWORKS = [
  "web",
  "langchain",
  "vercel-ai",
  "opencode",
  "pi",
  "mobile-e2e",
  "mobile-otel",
] as const;
export type BlackboxFramework = (typeof BLACKBOX_FRAMEWORKS)[number];

export const BLACKBOX_MOBILE_SETUP_PATHS = ["host_agent", "otel_sdk"] as const;
export type BlackboxMobileSetupPath = (typeof BLACKBOX_MOBILE_SETUP_PATHS)[number];

export function normalizeBlackboxFramework(value: string | null | undefined): BlackboxFramework {
  const normalized = (value ?? "").trim().toLowerCase().replace(/[ _]/g, "-");
  if (normalized === "langchain" || normalized === "langgraph") return "langchain";
  if (normalized === "vercel-ai" || normalized === "vercel-ai-sdk") return "vercel-ai";
  if (normalized === "opencode" || normalized === "open-code") return "opencode";
  if (
    normalized === "pi" ||
    normalized === "pi-coding-agent" ||
    normalized === "@softprobe/pi" ||
    normalized === "@earendil-works/pi-coding-agent"
  ) {
    return "pi";
  }
  if (
    normalized === "mobile-e2e" ||
    normalized === "e2e-mobile" ||
    normalized === "mobile-agent" ||
    normalized === "host-agent" ||
    normalized === "mobile"
  ) {
    return "mobile-e2e";
  }
  if (
    normalized === "mobile-otel" ||
    normalized === "otel-mobile" ||
    normalized === "react-native" ||
    normalized === "expo" ||
    normalized === "android" ||
    normalized === "ios" ||
    normalized === "swift"
  ) {
    return "mobile-otel";
  }
  return "web";
}

export function blackboxFrameworkLabel(framework: BlackboxFramework): string {
  return {
    web: "Traditional web app",
    langchain: "LangChain",
    "vercel-ai": "Vercel AI",
    opencode: "OpenCode",
    pi: "Pi",
    "mobile-e2e": "Mobile app (Zero-SDK agent.act)",
    "mobile-otel": "Mobile app (OpenTelemetry SDK)",
  }[framework];
}

export const DEFAULT_EXPLORER_ORIGIN = "https://blackbox.softprobe.ai";
export const STAGING_EXPLORER_ORIGIN = "https://blackbox-staging.softprobe.ai";
const DEFAULT_INGEST_ORIGIN = "https://blackbox-ingest.softprobe.ai";
const STAGING_INGEST_ORIGIN = "https://blackbox-ingest-staging.softprobe.ai";
export const BLACKBOX_MCP_URL = `${DEFAULT_EXPLORER_ORIGIN}/mcp`;
export const STAGING_BLACKBOX_MCP_URL = `${STAGING_EXPLORER_ORIGIN}/mcp`;

export type BlackboxMcpEnvironment = "production" | "staging";

export function blackboxMcpEnvironmentForOrigin(origin: string): BlackboxMcpEnvironment {
  try {
    return new URL(origin).hostname === new URL(STAGING_EXPLORER_ORIGIN).hostname
      ? "staging"
      : "production";
  } catch {
    return "production";
  }
}

export function isSelfHostedExplorerOrigin(originOrUrl: string): boolean {
  try {
    const host = new URL(originOrUrl).hostname.toLowerCase();
    return (
      host !== new URL(DEFAULT_EXPLORER_ORIGIN).hostname.toLowerCase() &&
      host !== new URL(STAGING_EXPLORER_ORIGIN).hostname.toLowerCase()
    );
  } catch {
    return false;
  }
}

export function currentExplorerOrigin(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    const origin = window.location.origin.replace(/\/+$/, "");
    if (blackboxMcpEnvironmentForOrigin(origin) === "staging") return STAGING_EXPLORER_ORIGIN;
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === new URL(DEFAULT_EXPLORER_ORIGIN).hostname) return DEFAULT_EXPLORER_ORIGIN;
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return origin;
      }
    } catch {}
  }
  return DEFAULT_EXPLORER_ORIGIN;
}

export function currentBlackboxMcpEnvironment(): BlackboxMcpEnvironment {
  return blackboxMcpEnvironmentForOrigin(currentExplorerOrigin());
}

export const BLACKBOX_MCP_SERVER_NAME = "blackbox";
export const STAGING_BLACKBOX_MCP_SERVER_NAME = "blackbox-staging";

export function mcpServerNameForUrl(mcpUrl: string): string {
  return mcpUrl.startsWith(STAGING_EXPLORER_ORIGIN)
    ? STAGING_BLACKBOX_MCP_SERVER_NAME
    : BLACKBOX_MCP_SERVER_NAME;
}

export const BLACKBOX_MCP_AGENTS = [
  "claude-code",
  "cursor",
  "codex",
  "vscode",
  "gemini-cli",
  "opencode",
  "antigravity",
  "windsurf",
] as const;
export type BlackboxMcpAgent = (typeof BLACKBOX_MCP_AGENTS)[number];

export type BlackboxMcpAgentInstruction = {
  id: BlackboxMcpAgent;
  label: string;
  setupTitle: string;
  setup: string;
  setupDescription: string;
  signInTitle: string;
  signInCommand: string;
  signInDescription: string;
};

type AgentInstructionBuilder = (ctx: {
  serverName: string;
  mcpUrl: string;
  isStaging: boolean;
  isSelfHosted: boolean;
}) => Omit<BlackboxMcpAgentInstruction, "id">;

const AGENT_INSTRUCTION_BUILDERS: Record<BlackboxMcpAgent, AgentInstructionBuilder> = {
  "claude-code": ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "Claude Code",
      setupTitle: direct ? "Claude Code MCP setup" : "Claude Code plugin setup",
      setup: direct
        ? `claude mcp remove ${serverName} 2>/dev/null; claude mcp add --transport http ${serverName} ${mcpUrl}`
        : "claude plugin marketplace add softprobe/softprobe-plugin && claude plugin install softprobe-blackbox@softprobe",
      setupDescription: isSelfHosted
        ? "Run this command in your terminal to connect Claude Code directly to your intranet Blackbox MCP server (no internet or plugin marketplace needed)."
        : isStaging
          ? "Run this command in your terminal to register the staging Blackbox MCP server in Claude Code."
          : "Install the Softprobe Blackbox plugin from the softprobe/softprobe-plugin marketplace (or run /plugin install softprobe-blackbox@softprobe inside Claude Code).",
      signInTitle: "Claude Code MCP sign-in",
      signInCommand: "/mcp",
      signInDescription: isSelfHosted
        ? "No OAuth sign-in required with local authentication — run /mcp in Claude Code to verify the connection."
        : "Run /mcp in Claude Code and authorize Blackbox with your Explorer account in the browser.",
    };
  },
  cursor: ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "Cursor",
      setupTitle: direct ? "Cursor MCP setup" : "Cursor plugin setup",
      setup: direct
        ? `{"mcpServers":{"${serverName}":{"url":"${mcpUrl}"}}}`
        : "/add-plugin softprobe-blackbox@softprobe",
      setupDescription: direct
        ? "Save this JSON configuration in .cursor/mcp.json (workspace) or ~/.cursor/mcp.json (global)."
        : "Run /add-plugin in Cursor Chat (or open Cursor Settings → Plugins) and install softprobe-blackbox@softprobe from softprobe/softprobe-plugin.",
      signInTitle: "Cursor MCP sign-in",
      signInCommand: isSelfHosted ? `agent mcp enable ${serverName}` : `agent mcp enable ${serverName} && agent mcp login ${serverName}`,
      signInDescription: isSelfHosted
        ? `No OAuth sign-in required with local authentication — enable ${serverName} in Cursor MCP settings.`
        : `Run agent mcp enable ${serverName} && agent mcp login ${serverName} (or open Cursor MCP settings) and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
  codex: ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "Codex",
      setupTitle: direct ? "Codex MCP setup" : "Codex plugin setup",
      setup: direct
        ? `codex mcp add ${serverName} --url ${mcpUrl}`
        : "codex marketplace add softprobe/softprobe-plugin && codex plugin install softprobe-blackbox@softprobe",
      setupDescription: isSelfHosted
        ? "Run this command in your terminal to connect Codex directly to your intranet Blackbox MCP server (no internet needed)."
        : isStaging
          ? "Run this command in your terminal to register the staging Blackbox MCP server in Codex."
          : "Add the softprobe/softprobe-plugin marketplace and install softprobe-blackbox@softprobe in Codex (or use /plugins in the Codex TUI).",
      signInTitle: "Codex MCP sign-in",
      signInCommand: isSelfHosted ? "codex mcp list" : `codex mcp login ${serverName}`,
      signInDescription: isSelfHosted
        ? "No OAuth sign-in required with local authentication — run codex mcp list to verify the server."
        : `Run codex mcp login ${serverName} and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
  vscode: ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "VS Code",
      setupTitle: direct ? "VS Code MCP setup" : "VS Code plugin setup",
      setup: direct
        ? `{"servers":{"${serverName}":{"type":"http","url":"${mcpUrl}"}}}`
        : "Chat: Install Plugin from Source → https://github.com/softprobe/softprobe-plugin",
      setupDescription: direct
        ? "Save this JSON configuration in .vscode/mcp.json (workspace) or run MCP: Add Server in the VS Code Command Palette."
        : "Open the VS Code Command Palette, run Chat: Install Plugin from Source, and enter https://github.com/softprobe/softprobe-plugin.",
      signInTitle: "VS Code MCP sign-in",
      signInCommand: "MCP: List Servers",
      signInDescription: isSelfHosted
        ? `No OAuth sign-in required with local authentication — open MCP: List Servers and start ${serverName}.`
        : `Open the VS Code Command Palette, run MCP: List Servers, select ${serverName}, and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
  "gemini-cli": ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "Gemini CLI",
      setupTitle: direct ? "Gemini CLI MCP setup" : "Gemini CLI extension setup",
      setup: direct
        ? `gemini mcp add --transport http ${serverName} ${mcpUrl}`
        : "gemini extensions install https://github.com/softprobe/softprobe-plugin",
      setupDescription: isSelfHosted
        ? "Run this command in your terminal to connect Gemini CLI directly to your intranet Blackbox MCP server."
        : isStaging
          ? "Run this command in your terminal to register the staging Blackbox MCP server in Gemini CLI."
          : "Run this command in your terminal to install the Softprobe Blackbox extension in Gemini CLI.",
      signInTitle: "Gemini CLI MCP sign-in",
      signInCommand: isSelfHosted ? "/mcp" : `/mcp auth ${serverName}`,
      signInDescription: isSelfHosted
        ? "No OAuth sign-in required with local authentication — run /mcp in Gemini CLI to verify."
        : `Run /mcp auth ${serverName} in Gemini CLI and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
  opencode: ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "OpenCode",
      setupTitle: direct ? "OpenCode MCP setup" : "OpenCode plugin setup",
      setup: direct
        ? `opencode mcp add ${serverName} --url ${mcpUrl}`
        : "opencode plugin add @softprobe/opencode-blackbox",
      setupDescription: isSelfHosted
        ? "Run this command from your project directory to connect OpenCode directly to your intranet Blackbox MCP server (no npm/internet needed)."
        : isStaging
          ? "Run this command from the project directory where you want to use the staging Blackbox MCP server."
          : "Run this command in your terminal to install the @softprobe/opencode-blackbox plugin globally in OpenCode. It registers the hosted Blackbox MCP server.",
      signInTitle: "OpenCode MCP sign-in",
      signInCommand: isSelfHosted ? "opencode mcp list" : `opencode mcp auth ${serverName}`,
      signInDescription: isSelfHosted
        ? "No OAuth sign-in required with local authentication — run opencode mcp list to verify."
        : `Run opencode mcp auth ${serverName} and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
  antigravity: ({ serverName, mcpUrl, isSelfHosted }) => ({
    label: "Antigravity",
    setupTitle: "Antigravity MCP setup",
    setup: `{"mcpServers":{"${serverName}":{"url":"${mcpUrl}"}}}`,
    setupDescription:
      "Save this JSON configuration in ~/.gemini/config/mcp_config.json (global) or .agents/mcp_config.json (workspace).",
    signInTitle: "Antigravity MCP sign-in",
    signInCommand: "/mcp",
    signInDescription: isSelfHosted
      ? "No OAuth sign-in required with local authentication — run /mcp in Antigravity to verify."
      : `Run /mcp in Antigravity (agy), select ${serverName}, and choose Authenticate to authorize Blackbox with your Explorer account in the browser.`,
  }),
  windsurf: ({ serverName, mcpUrl, isStaging, isSelfHosted }) => {
    const direct = isStaging || isSelfHosted;
    return {
      label: "Windsurf",
      setupTitle: direct ? "Windsurf MCP setup" : "Windsurf plugin setup",
      setup: direct
        ? `{"mcpServers":{"${serverName}":{"serverUrl":"${mcpUrl}"}}}`
        : "softprobe/softprobe-plugin",
      setupDescription: direct
        ? "Save this JSON configuration in ~/.codeium/windsurf/mcp_config.json (or open Windsurf MCP settings)."
        : "Open the Windsurf Plugin Store and install softprobe-blackbox@softprobe from softprobe/softprobe-plugin.",
      signInTitle: "Windsurf MCP sign-in",
      signInCommand: "Windsurf Settings → Cascade → Plugins / MCP",
      signInDescription: isSelfHosted
        ? `No OAuth sign-in required with local authentication — verify ${serverName} is connected in Windsurf MCP settings.`
        : `Open Windsurf MCP settings, select ${serverName}, and authorize Blackbox with your Explorer account in the browser.`,
    };
  },
};

export function getBlackboxMcpAgentInstruction(
  agent: BlackboxMcpAgent,
  mcpUrl: string = `${currentExplorerOrigin()}/mcp`,
): BlackboxMcpAgentInstruction {
  const serverName = mcpServerNameForUrl(mcpUrl);
  const isStaging = mcpUrl.startsWith(STAGING_EXPLORER_ORIGIN);
  const isSelfHosted = isSelfHostedExplorerOrigin(mcpUrl);
  return {
    id: agent,
    ...AGENT_INSTRUCTION_BUILDERS[agent]({ serverName, mcpUrl, isStaging, isSelfHosted }),
  };
}

export function listBlackboxMcpAgentInstructions(
  mcpUrl: string = `${currentExplorerOrigin()}/mcp`,
): BlackboxMcpAgentInstruction[] {
  return BLACKBOX_MCP_AGENTS.map((agent) => getBlackboxMcpAgentInstruction(agent, mcpUrl));
}

export function buildBlackboxMcpSetup(
  mcpUrl: string = `${currentExplorerOrigin()}/mcp`,
  agent?: BlackboxMcpAgent,
): string {
  if (agent) {
    return getBlackboxMcpAgentInstruction(agent, mcpUrl).setup;
  }
  return listBlackboxMcpAgentInstructions(mcpUrl)
    .map((item) => `# ${item.setupTitle} (${item.setupDescription})\n${item.setup}`)
    .join("\n\n");
}

export const BLACKBOX_MCP_SETUP = buildBlackboxMcpSetup(BLACKBOX_MCP_URL);

export type BlackboxSetupPromptOptions = {
  agentName: string;
  framework: BlackboxFramework;
  environment: string;
  ingestionKey?: string;
  apiKey?: string;
  explorerOrigin?: string;
  mobilePlatform?: "android" | "ios";
  workspaceId?: string;
};

export type BlackboxMobileSetupPromptOptions = {
  agentName: string;
  path: BlackboxMobileSetupPath;
  environment: string;
  ingestionKey?: string;
  apiKey?: string;
  explorerOrigin?: string;
  mobilePlatform?: "android" | "ios";
  workspaceId?: string;
};

function resolveExplorerOrigin(explorerOrigin?: string): string {
  const trimmed = (explorerOrigin ?? "").trim().replace(/\/+$/, "");
  return trimmed || currentExplorerOrigin();
}

function resolveIngestOrigin(explorerOrigin: string): string {
  if (explorerOrigin === STAGING_EXPLORER_ORIGIN) return STAGING_INGEST_ORIGIN;
  if (explorerOrigin === DEFAULT_EXPLORER_ORIGIN) return DEFAULT_INGEST_ORIGIN;
  return explorerOrigin;
}

function buildObiSetupSection(traceEndpoint: string): string[] {
  const obiInstallBlock = [
        "Install the official OpenTelemetry OBI v1.0.0 Linux binary in the backend container or host:",
        "```bash",
        'ARCH="$(uname -m)"',
        'case "$ARCH" in',
        '  x86_64|amd64) ARCH="amd64" ;;',
        '  aarch64|arm64) ARCH="arm64" ;;',
        "esac",
        'curl -fsSL -O "https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/releases/download/v1.0.0/obi-v1.0.0-linux-${ARCH}.tar.gz"',
        'curl -fsSL -O "https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/releases/download/v1.0.0/SHA256SUMS"',
        'grep "obi-v1.0.0-linux-${ARCH}.tar.gz" SHA256SUMS | sha256sum -c -',
        'sudo tar -xzf "obi-v1.0.0-linux-${ARCH}.tar.gz" -C /usr/local/bin obi',
        "sudo chmod 0755 /usr/local/bin/obi",
        "```",
      ];
  return [
    "### Step 4: Configure Official OpenTelemetry OBI v1.0.0 (`obi.yaml`)",
    "Inspect the existing Docker, Kubernetes, VM, or process deployment configuration. Add the official OpenTelemetry OBI v1.0.0 binary/configuration to that deployment, exporting to the OTLP trace endpoint above with the same Ingestion Key. Store the key in the deployment's secret store (`${INGESTION_KEY}`) and never commit the literal key into `obi.yaml` or server config files. Do not create a parallel deployment or build a Softprobe OBI fork.",
    "",
    ...obiInstallBlock,
    "",
    "Create `obi.yaml` tailored to the backend's actual `open_ports`, runtime (`nodejs`, `go`, or `java`), allowlisted HTTP routes, and sensitive JSON paths:",
    "```yaml",
    'file_format: "1.0"',
    "",
    "tracer_provider:",
    "  processors:",
    "    - batch:",
    "        exporter:",
    "          otlp_http:",
    `            endpoint: "${traceEndpoint}"`,
    "            headers:",
    "              - name: Authorization",
    '                value: "Bearer ${INGESTION_KEY}"',
    "        schedule_delay: 5000",
    "",
    "extensions:",
    "  obi:",
    '    version: "2.0"',
    "    capture:",
    "      policy:",
    "        default_action: exclude",
    "      rules:",
    "        - action: include",
    "          match:",
    "            process:",
    '              open_ports: "8080" # replace with the backend listener port(s)',
    "      instrumentation:",
    "        http:",
    "          enabled:",
    "            traces: true",
    "            metrics: false",
    "          buffer_size: 65536",
    "          payload_extraction:",
    "            enabled: [enrichment]",
    "            enrichment:",
    "              policy:",
    "                default_action:",
    "                  headers: exclude",
    "                  body: exclude",
    '                obfuscation_string: "[REDACTED]"',
    "              rules:",
    "                - action: include",
    "                  type: headers",
    "                  scope: request",
    "                  match:",
    "                    patterns:",
    "                      - baggage",
    "                      - traceparent",
    "                - action: obfuscate",
    "                  type: body",
    "                  scope: request",
    "                  match:",
    "                    url_path_patterns: [/api/**]",
    "                    methods: [POST, PUT, PATCH]",
    "                    obfuscation_json_paths:",
    "                      - $.cardNumber",
    "                      - $.cvv",
    "                      - $.cvc",
    "                      - $.password",
    "                      - $.secret",
    "                - action: include",
    "                  type: body",
    "                  scope: all",
    "                  match:",
    "                    url_path_patterns:",
    "                      - /api/**",
    "                    methods: [POST, PUT, PATCH]",
    "        sql:",
    "          postgres:",
    "            buffer_size: 0",
    "          mysql:",
    "            buffer_size: 0",
    "      runtimes:",
    "        nodejs:",
    "          enabled: true",
    "        go:",
    "          enabled: true",
    "        java:",
    "          enabled: true",
    "      engine:",
    "        propagation:",
    "          context_propagation: headers",
    "```",
    "",
    "Validate with `obi config validate ./obi.yaml` and run with `sudo obi --config=./obi.yaml` alongside the backend process (in Docker/Kubernetes, share the backend network/PID namespace and grant eBPF capabilities).",
  ];
}

function buildMobileHostAgentPrompt(options: BlackboxSetupPromptOptions): string {
  const framework = blackboxFrameworkLabel(options.framework);
  const explorerOrigin = resolveExplorerOrigin(options.explorerOrigin);
  const exporterBase = resolveIngestOrigin(explorerOrigin);
  const traceEndpoint = `${exporterBase}/v1/traces`;
  const mcpUrl = `${explorerOrigin}/mcp`;
  const mobilePlatform = options.mobilePlatform ?? "android";

  return [
    `Set up Softprobe Blackbox zero-SDK mobile UI session capture (Path 1: \`@softprobe/e2e/mobile\` \`agent.act\`) for "${options.agentName}" (${framework}, environment: \`${options.environment}\`).`,
    "",
    "## How Softprobe Mobile Path 1 Works",
    `Softprobe Mobile Path 1 records unmodified Android and iOS builds into correlated **Sessions** in Softprobe Explorer (\`${explorerOrigin}\`) without installing an in-app SDK:`,
    "1. **Host Mobile Engine (`@softprobe/e2e/mobile`)**: Drives Android (ADB + UIAutomator2) or iOS (Xcode `simctl` + WebDriverAgent) via `agent.act(...)`, exports `softprobe.ui.action` (`sp-ui-action-1`, `captureSource: \"host_agent\"`) spans, and replaces sensitive inputs with named secret slots (`PASSWORD`, `OTP`, `CARD`, `TOKEN`, `SECRET`).",
    "2. **Host Correlation Proxy (`correlation: { mode: \"proxy\", upstreamOrigin }`)**: Runs on the test host (`http://10.0.2.2:<port>` for Android emulators, `http://127.0.0.1:<port>` for iOS simulators, or `adb reverse` for physical Android devices), mints fresh W3C `traceparent` + `baggage` (`sp.session.id`) headers per mobile HTTP request, and links `causedTraces` directly onto the active `softprobe.ui.action` span.",
    "3. **Official OpenTelemetry OBI v1.0.0 (`obi`)**: Runs alongside the Linux backend process using eBPF (`context_propagation: headers`) so inbound server spans and outbound upstream HTTP calls join the same trace and session automatically.",
    "",
    "## Ingestion Key Scope (Ingest-Only)",
    `- **Agent Name**: \`${options.agentName}\``,
    `- **Environment**: \`${options.environment}\``,
    `- **App Integration**: ${framework}`,
    `- **Ingestion Key**: \`${options.ingestionKey ?? options.apiKey ?? ""}\``,
    `- **OTLP HTTP Base URL**: \`${exporterBase}\``,
    `- **OTLP HTTP Trace Endpoint**: \`${traceEndpoint}\``,
    "",
    "**Ingestion Key rules**:",
    `- The Ingestion Key (\`${options.ingestionKey ?? options.apiKey ?? ""}\`) is **strictly ingest-only** (\`capabilities: ["ingest"]\`). Store it in \`INGESTION_KEY\` via your secret store; never commit server secrets.`,
    `- Calling Explorer session search or trace read endpoints with this \`spk_...\` key returns \`403 Forbidden\`. Use \`SOFTPROBE_API_KEY\` for \`trace.outboundHttp\` queries or verify captured Sessions via the Blackbox MCP server (\`${mcpUrl}\`) authenticated with your Explorer OAuth account.`,
    "",
    "## Setup Instructions",
    "### Step 1: Inspect the Mobile Repository and Backend First",
    "- Identify the Android `applicationId` or iOS `PRODUCT_BUNDLE_IDENTIFIER`, how the mobile app configures its API base URL at launch, and the backend listener port(s).",
    "",
    "### Step 2: Configure Zero-SDK Mobile `agent.act` (`@softprobe/e2e/mobile`)",
    ...(["Install `@softprobe/e2e` and `e2e` as devDependencies, then create `e2e.config.ts`:"]),
    "",
    "```ts",
    ...(['import type { E2EConfig } from "e2e";']),
    "import {",
    "  mobileTools,",
    "  softprobeCachedAgent,",
    "  softprobeMobile,",
    "  softprobeReporter,",
    '} from "@softprobe/e2e/mobile";',
    "",
    "const mobileEngine = softprobeMobile({",
    `  platform: "${mobilePlatform}",`,
    "  sink: {",
    '    kind: "blackbox",',
    `    endpoint: "${exporterBase}",`,
    "    softprobeApiKey: process.env.SOFTPROBE_API_KEY,",
    "  },",
    "  correlation: {",
    '    mode: "proxy",',
    '    upstreamOrigin: process.env.API_UPSTREAM_ORIGIN ?? "http://127.0.0.1:8080",',
    "  },",
    "});",
    "",
    "export const tools = mobileTools(mobileEngine);",
    "",
    "export default {",
    `  projectId: "${options.agentName}-mobile-e2e",`,
    "  workers: 1,",
    '  tests: "tests/**/*.e2e.ts",',
    '  cache: { dir: ".e2e/cache", mode: "auto" },',
    "  agents: {",
    "    default: softprobeCachedAgent(),",
    "  },",
    "  targets: [",
    "    {",
    `      name: "${mobilePlatform}",`,
    "      engine: mobileEngine,",
    "      app: {",
    `        bundleId: process.env.APP_BUNDLE_ID ?? "com.example.${options.agentName.replace(/[^A-Za-z0-9]/g, "") || "app"}",`,
    "      },",
    "    },",
    "  ],",
    "  reporters: [softprobeReporter()],",
    "} satisfies E2EConfig;",
    "```",
    "",
    "### Step 3: Write a Mobile `agent.act` Flow with Backend Trace Assertions",
    "```ts",
    'import { describe, expect, secrets, test } from "@softprobe/e2e/mobile";',
    "",
    'describe("Mobile journey", () => {',
    '  test("completes checkout and verifies upstream call", async ({ app, agent, screen, trace }) => {',
    "    await app.open();",
    '    await agent.act("Sign in and submit order", {',
    '      params: { password: secrets.get("PASSWORD") },',
    "    });",
    '    await expect(screen.getByText("Order confirmed")).toBeVisible();',
    "    const outbound = await trace.outboundHttp({",
    '      triggeredBy: { method: "POST", path: "/api/orders" },',
    '      method: "POST",',
    "      url: /\\/v1\\/charges$/,",
    "      status: 200,",
    "    });",
    "    expect(outbound.status).toBe(200);",
    "  });",
    "});",
    "```",
    "",
    ...buildObiSetupSection(traceEndpoint),
    "",
    "### Step 5: Run a Mobile Journey and Verify via Blackbox MCP",
    "1. Export `INGESTION_KEY` (set to your Ingestion Key for OTLP export) and `SOFTPROBE_API_KEY` (for `trace.outboundHttp` queries), then run `npx e2e run` against an Android emulator/device or iOS simulator. Do not send real customer data.",
    `2. Use Blackbox MCP's Session inspection tools (\`${mcpUrl}\`, OAuth user access) to search Sessions for "${options.agentName}", call \`get_session_spans\` and \`get_session_semantic_actions\`, verify that mobile \`ui_action\` (\`Android\` / \`iOS\`, \`Host Agent\`) and backend HTTP spans appear in the same Session, and call \`get_trace\` on caused \`trace_id\`s to inspect full HTTP payloads when writing deterministic \`@softprobe/e2e/mobile\` (\`{ app, screen, device, trace }\`) or Maestro (\`.yaml\`) tests.`,
    "3. Do not claim verification from configuration alone.",
  ].join("\n");
}

function buildMobileOtelSdkPrompt(options: BlackboxSetupPromptOptions): string {
  const framework = blackboxFrameworkLabel(options.framework);
  const explorerOrigin = resolveExplorerOrigin(options.explorerOrigin);
  const exporterBase = resolveIngestOrigin(explorerOrigin);
  const traceEndpoint = `${exporterBase}/v1/traces`;
  const mcpUrl = `${explorerOrigin}/mcp`;

  const ingestionKey = options.ingestionKey ?? options.apiKey ?? "";
  return [
    `Set up Softprobe Blackbox OpenTelemetry Mobile SDK session capture (Path 2: \`otel_sdk\`) for "${options.agentName}" (${framework}, environment: \`${options.environment}\`).`,
    "",
    "## How Softprobe Mobile Path 2 Works",
    `Softprobe Mobile Path 2 ships thin OpenTelemetry SpanProcessor & Instrumentation extensions for React Native, Android, and iOS so real device QA and production sessions stream into Softprobe Explorer (\`${explorerOrigin}\`):`,
    "1. **OpenTelemetry Mobile SDK Extension (`@softprobe/react-native`, `ai.softprobe:softprobe-otel-android`, or `SoftprobeOtelSwift`)**: Plugs into standard OpenTelemetry `TracerProvider`s, stamps `session.id` and `sp.session.id` (honoring `-spSessionId` / `sp_session_id` launch args), propagates W3C `traceparent` + `baggage` (`sp.session.id`) on outgoing HTTP requests, captures allowlisted JSON bodies (`softprobe.http.body.capture`), and emits semantic `softprobe.ui.action` (`sp-ui-action-1`, `captureSource: \"otel_sdk\"`) spans with `secrets-only` redaction (`PASSWORD`, `OTP`, `CARD`, `TOKEN`, `SECRET`).",
    "2. **Official OpenTelemetry OBI v1.0.0 (`obi`)**: Runs alongside the Linux backend process using eBPF (`context_propagation: headers`) to correlate inbound HTTP server spans and outbound upstream calls with zero backend code changes.",
    "3. **AI-Authored Regression Suites via Blackbox MCP**: Coding agents inspect recorded mobile Sessions with `get_session_semantic_actions` (platform, capture source, app bundle ID, `testId` / `accessibilityId` locators, secret slots, and caused `trace_id`s) and `get_trace` to author deterministic `@softprobe/e2e/mobile` (`{ app, screen, device, trace }`, `correlation: { mode: \"session\" }`) or Maestro (`.yaml`) tests.",
    "",
    "## Ingestion Key Scope (Ingest-Only)",
    `- **Agent Name**: \`${options.agentName}\``,
    `- **Environment**: \`${options.environment}\``,
    `- **App Integration**: ${framework}`,
    `- **Ingestion Key**: \`${ingestionKey}\``,
    `- **OTLP HTTP Base URL**: \`${exporterBase}\``,
    `- **OTLP HTTP Trace Endpoint**: \`${traceEndpoint}\``,
    "",
    "**Ingestion Key rules**:",
    `- The Ingestion Key (\`${ingestionKey}\`) is **strictly ingest-only** (\`capabilities: ["ingest"]\`). It is safe to pass to the mobile OTLP HTTP exporter for \`POST ${traceEndpoint}\`; never commit backend secrets.`,
    `- Calling Explorer read or search endpoints with this \`spk_...\` key returns \`403 Forbidden\`. Always verify Sessions via the Blackbox MCP server (\`${mcpUrl}\`) authenticated with your Explorer OAuth account.`,
    "",
    "## Setup Instructions",
    "### Step 1: Inspect the Mobile App Ecosystem First",
    "Detect whether this mobile app uses **React Native / Expo**, **Native Android (Kotlin/Java + OkHttp)**, or **Native iOS (Swift + URLSession)**, and inspect its concrete HTTP API routes and sensitive JSON paths.",
    "",
    "### Step 2: Install the Matching OpenTelemetry Mobile Extension",
    "",
    "#### Option A — React Native / Expo (`@softprobe/react-native` on `@opentelemetry/sdk-trace-base`)",
    ...([]),
    "Call `initSoftprobeReactNative` at startup (or call `installSoftprobeReactNative({ tracerProvider, platform, ... })` on an existing `BasicTracerProvider` from `@opentelemetry/sdk-trace-base`) to enable semantic UI action capture (`captureSemanticActions`) with `secrets-only` input redaction:",
    "```ts",
    'import { Platform } from "react-native";',
    'import { initSoftprobeReactNative, installSoftprobeReactNative } from "@softprobe/react-native";',
    "",
    "initSoftprobeReactNative({",
    '  platform: Platform.OS === "ios" ? "ios" : "android",',
    `  ingestionKey: "${options.ingestionKey ?? options.apiKey ?? ""}",`,
    `  tracesEndpoint: "${traceEndpoint}",`,
    `  serviceName: "${options.agentName}-mobile",`,
    `  resourceAttributes: { "deployment.environment.name": "${options.environment}" },`,
    '  inputCapture: "secrets-only",',
    "  httpBodyCapture: {",
    "    routes: [",
    '      { method: "POST", path: "/api/checkout", redactJsonPaths: ["$.payment.billingPostcode"] },',
    "    ],",
    "  },",
    "});",
    "```",
    "",
    "#### Option B — Native Android (`ai.softprobe:softprobe-otel-android`)",
    "Register `SoftprobeAndroidSpanProcessor` on `SdkTracerProvider` alongside `OtlpHttpSpanExporter` (`POST` to the trace endpoint above with `Authorization: Bearer` + Ingestion Key), attach `SoftprobeUiActionRecorder` (`captureSemanticActions` with `SECRETS_ONLY` / `secrets-only` redaction), and add `SoftprobeOkHttpInterceptor` to `OkHttpClient`:",
    "```kotlin",
    "import ai.softprobe.otel.android.SoftprobeAndroidSpanProcessor",
    "import ai.softprobe.otel.android.SoftprobeHttpPropagator",
    "import ai.softprobe.otel.android.SoftprobeOkHttpInterceptor",
    "import ai.softprobe.otel.android.SoftprobeUiActionRecorder",
    "",
    "val spProcessor = SoftprobeAndroidSpanProcessor.builder()",
    `  .setServiceName("${options.agentName}-android")`,
    "  .setIntent(intent)",
    "  .build()",
    "val uiRecorder = SoftprobeUiActionRecorder.builder(tracer)",
    "  .setInputCaptureMode(SoftprobeUiActionRecorder.InputCaptureMode.SECRETS_ONLY)",
    "  .build()",
    "val httpPropagator = SoftprobeHttpPropagator.builder(tracer, spProcessor::getSessionId)",
    "  .setActionRecorder(uiRecorder)",
    '  .addRedactJsonPath("$.payment.billingPostcode")',
    "  .build()",
    "val okHttpClient = OkHttpClient.Builder()",
    "  .addInterceptor(SoftprobeOkHttpInterceptor(httpPropagator))",
    "  .build()",
    "```",
    "",
    "#### Option C — Native iOS (`SoftprobeOtelSwift`)",
    "Register `SoftprobeSwiftSpanProcessor` on `TracerProviderBuilder` alongside your OTLP HTTP trace exporter (`Authorization: Bearer` + Ingestion Key), initialize `SoftprobeUiActionRecorder` (`captureSemanticActions` with `.secretsOnly` / `secrets-only` redaction), and install `SoftprobeURLSessionInstrumentation`:",
    "```swift",
    "import SoftprobeOtelSwift",
    "",
    "let sessionProcessor = SoftprobeSwiftSpanProcessor(",
    `  serviceName: "${options.agentName}-ios",`,
    "  arguments: ProcessInfo.processInfo.arguments",
    ")",
    "let uiRecorder = SoftprobeUiActionRecorder(",
    "  tracer: { tracer },",
    "  inputCapture: .secretsOnly",
    ")",
    "let urlInstrumentation = SoftprobeURLSessionInstrumentation.install(",
    "  sessionIdProvider: { sessionProcessor.getSessionId() },",
    "  actionRecorder: uiRecorder",
    ")",
    "```",
    "",
    "### Step 3: Optional Replay Pairing (`@softprobe/e2e/mobile` Session Mode)",
    "Because the app's OpenTelemetry SDK already propagates `traceparent` + `baggage` (`sp.session.id`), configure `softprobeMobile({ platform: \"android\" | \"ios\", correlation: { mode: \"session\" } })` when running deterministic `@softprobe/e2e/mobile` (`{ app, screen, device, trace }`) tests against the instrumented build.",
    "",
    ...buildObiSetupSection(traceEndpoint),
    "",
    "### Step 5: Run a Synthetic Mobile Journey and Verify via Blackbox MCP",
    "1. Launch the instrumented mobile app on a simulator, emulator, or device and complete a synthetic flow that triggers an allowlisted HTTP call. Do not send real customer data.",
    `2. Use Blackbox MCP's Session inspection tools (\`${mcpUrl}\`, OAuth user access) to search Sessions for "${options.agentName}", call \`get_session_spans\` and \`get_session_semantic_actions\`, verify that \`ui_action\` (\`Android\` / \`iOS\`, \`OTel SDK\`) and HTTP spans appear in Graph, and use \`get_trace\` on caused \`trace_id\`s when authoring \`@softprobe/e2e/mobile\` (\`{ app, screen, device, trace }\`) or Maestro (\`.yaml\`) regression tests.`,
    "3. Do not claim verification from configuration alone.",
  ].join("\n");
}

export function buildBlackboxMobileSetupPrompt(options: BlackboxMobileSetupPromptOptions): string {
  return buildBlackboxSetupPrompt({
    agentName: options.agentName,
    framework: options.path === "host_agent" ? "mobile-e2e" : "mobile-otel",
    environment: options.environment,
    ingestionKey: options.ingestionKey ?? options.apiKey ?? "",
    ...(options.explorerOrigin ? { explorerOrigin: options.explorerOrigin } : {}),
    ...(options.mobilePlatform ? { mobilePlatform: options.mobilePlatform } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
}

function buildPiSetupPrompt(options: BlackboxSetupPromptOptions): string {
  const framework = blackboxFrameworkLabel(options.framework);
  const explorerOrigin = resolveExplorerOrigin(options.explorerOrigin);
  const exporterBase = resolveIngestOrigin(explorerOrigin);
  const traceEndpoint = `${exporterBase}/v1/traces`;
  const mcpUrl = `${explorerOrigin}/mcp`;
  const ingestionKey = options.ingestionKey ?? options.apiKey ?? "";

  const cliInstallLines = [
        "Install the published Softprobe Pi extension:",
        "```bash",
        "pi install npm:@softprobe/pi",
        "```",
      ];

  const embeddedInstallLine = "Install `@softprobe/pi` and `@earendil-works/pi-coding-agent` in your application, export the OTLP environment variables from Option A above in the host process before calling `createAgentSession` / `bindExtensions`, add `softprobePi` to `DefaultResourceLoader`, and emit `session_shutdown` before `dispose()` so buffered spans flush cleanly:";

  return [
    `Set up Softprobe Blackbox session capture for "${options.agentName}" (${framework}, environment: \`${options.environment}\`).`,
    "",
    "## How Softprobe Pi Works",
    `The \`@softprobe/pi\` extension for \`@earendil-works/pi-coding-agent\` (\`^1.8.0\`, Node.js \`>= 22.19\`) exports Pi coding-agent sessions over OTLP HTTP/JSON into Softprobe Explorer (\`${explorerOrigin}\`):`,
    "1. **Session grouping**: Uses Pi's existing session ID (`sp.session.id`) so every turn in a Pi conversation lands in one correlated Session.",
    "2. **Agent, LLM, and tool spans**: Records `pi.turn` (`agent`), `pi.generation` (`generation`, including prompts, completions, usage, cost, response model/ID, and thinking blocks when supplied), and tool call spans (`tool`, including arguments, results, and `error` status on failures). Note: current `@softprobe/pi` releases always emit `service.name=\"pi\"` and `agent.name=\"pi\"` (not overridable via environment variables).",
    "3. **Privacy & redaction**: Captures prompts, assistant messages, and tool inputs/outputs. Structured sensitive keys are redacted by `@softprobe/tracing`, but secrets embedded in free text are not reliably removed — only enable it where session content may be sent to your Blackbox workspace.",
    "",
    "## Ingestion Key Scope (Ingest-Only)",
    `- **Agent Name**: \`${options.agentName}\``,
    `- **Environment**: \`${options.environment}\``,
    `- **App Integration**: ${framework}`,
    `- **Ingestion Key**: \`${ingestionKey}\``,
    `- **OTLP HTTP Base URL**: \`${exporterBase}\``,
    `- **OTLP HTTP Trace Endpoint**: \`${traceEndpoint}\``,
    "",
    "**Ingestion Key rules**:",
    `- The Ingestion Key (\`${ingestionKey}\`) is **strictly ingest-only** (\`capabilities: ["ingest"]\`). Store it in \`INGESTION_KEY\` via your secret mechanism; never commit keys to git.`,
    `- Calling any Explorer read, session search, or agent management endpoint with this \`spk_...\` key returns \`403 Forbidden\`. To search or verify captured Sessions, always use the Blackbox MCP server (\`${mcpUrl}\`) authenticated via your Explorer OAuth account.`,
    "- Send telemetry to the OTLP ingest endpoint above.",
    "",
    "## Setup Instructions",
    "### Step 1: Verify Prerequisites",
    "- Confirm Pi `1.8.0` (`@earendil-works/pi-coding-agent@^1.8.0`) and Node.js `22.19` or later are available, and configure your model provider.",
    "",
    "### Step 2: Install `@softprobe/pi` and Configure OTLP Environment",
    "",
    "#### Option A — Pi CLI",
    ...cliInstallLines,
    "",
    "Export the OTLP trace configuration in the shell that starts Pi (replace the placeholder with your Ingestion Key above and restart Pi after changing environment variables):",
    "```bash",
    'export INGESTION_KEY="<Ingestion Key>"',
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${traceEndpoint}"`,
    'export OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer ${INGESTION_KEY}"',
    'export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="http/json"',
    `export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=${options.environment}"`,
    "```",
    "",
    "#### Option B — Embedded Pi SDK",
    embeddedInstallLine,
    "```ts",
    'import { createAgentSession, DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";',
    'import softprobePi from "@softprobe/pi";',
    "",
    "const resourceLoader = new DefaultResourceLoader({",
    "  cwd: process.cwd(),",
    "  agentDir: getAgentDir(),",
    "  extensionFactories: [softprobePi],",
    "});",
    "await resourceLoader.reload();",
    "const { session } = await createAgentSession({ resourceLoader });",
    "",
    "try {",
    "  await session.bindExtensions({});",
    '  await session.prompt("Use the shell to print hello world.");',
    "} finally {",
    "  try {",
    '    await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });',
    "  } finally {",
    "    session.dispose();",
    "  }",
    "}",
    "```",
    "",
    "### Step 3: Run a Synthetic Pi Session and Verify via Blackbox MCP",
    "1. Start Pi (or run your embedded Pi host) and send a synthetic prompt that exercises a tool, such as `Use the shell to print hello world, then tell me what it printed.`. Do not send real customer data or raw secrets.",
    `2. Use Blackbox MCP's Session inspection tools (\`${mcpUrl}\`, OAuth user access — never the Ingestion Key) to search Sessions (note: current \`@softprobe/pi\` releases always emit \`service.name="pi"\` and \`agent.name="pi"\`), call \`get_session_spans\`, and verify that \`pi.turn\` (\`agent\`), \`pi.generation\` (\`generation\`), and \`tool\` spans appear in Trajectory in one Session. Report the Session ID, span types, and any missing evidence.`,
    "3. Do not claim verification from configuration alone.",
  ].join("\n");
}

function frameworkInstructions(
  framework: Exclude<BlackboxFramework, "pi" | "mobile-e2e" | "mobile-otel">,
  options: BlackboxSetupPromptOptions,
): string[] {
  const explorerOrigin = resolveExplorerOrigin(options.explorerOrigin);
  const exporterBase = resolveIngestOrigin(explorerOrigin);
  const traceEndpoint = `${exporterBase}/v1/traces`;
  switch (framework) {
    case "web":
      return [
        "### Step 3: AI Framework Instrumentation",
        "This is a traditional web app. Do not install an AI framework SDK.",
      ];
    case "langchain":
      return [
        "### Step 3: AI Framework Instrumentation (LangChain / LangGraph)",
        `Configure the selected framework exporter to use the same Ingestion Key and OTLP endpoint above.`,
        `- **Python**: Install \`pip install "softprobe[langchain]"\`, set \`INGESTION_KEY\`, \`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${traceEndpoint}"\`, \`OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer \u0024{INGESTION_KEY}"\`, \`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="http/protobuf"\`, \`OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=${options.environment}"\`, and \`SOFTPROBE_AGENT_NAME="${options.agentName}"\` through the deployment's secret mechanism. Add \`import softprobe.langchain\` at startup before LangChain runs.`,
        "- **TypeScript**: Install `@softprobe/langchain`, set `INGESTION_KEY`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, and `OTEL_RESOURCE_ATTRIBUTES`, then import `@softprobe/langchain/register` at application startup.",
        "- Use the application's existing LangChain/LangGraph thread, session, or conversation ID in instrumentation metadata/configurable (`configurable.thread_id` or `metadata.session_id`); do not generate a Softprobe ID.",
        "For agentic apps, use the application's existing conversation/thread/session ID for browser and framework spans. Use `RecordSdk.setSessionId(existingId)` only when the app does not already pass the same ID through; never invent an ID. Official OBI joins HTTP spans with W3C trace IDs; do not require a literal `session.id` attribute on OBI spans or manually add custom application baggage headers for this purpose.",
        "Framework instrumentation can capture available prompt, completion, and tool input/output content. Summarize which content the selected SDK will emit and where it is configured.",
      ];
    case "vercel-ai":
      return [
        "### Step 3: AI Framework Instrumentation (Vercel AI SDK)",
        `Configure the selected framework exporter to use the same Ingestion Key and OTLP endpoint above.`,
        "- Add `@softprobe/vercel-ai-sdk` and `@softprobe/tracing` using the version-compatible integration for this repository's `ai` package.",
        `- Initialize \`initVercelAiTelemetry({ ingestionKey: process.env.INGESTION_KEY, otlp: { tracesEndpoint: "${traceEndpoint}", protocol: "http/protobuf" }, serviceName: "${options.agentName}", environment: "${options.environment}" })\` at server startup. It automatically enables telemetry on AI SDK calls (\`generateText\`, \`streamText\`, and tools), extracts incoming HTTP \`traceparent\` and session IDs, and propagates W3C \`traceparent\` to outgoing \`fetch\` and \`http\`/\`https\` requests while excluding OTLP trace uploads.`,
        "- If your server runs outside an incoming HTTP request, pass the existing chatId, threadId, conversationId, or sessionId in `runtimeContext` so spans inherit both `session.id` and `sp.session.id`.",
        "For agentic apps, use the application's existing conversation/thread/session ID for browser and framework spans. Use `RecordSdk.setSessionId(existingId)` only when the app does not already pass the same ID through; never invent an ID. Official OBI joins HTTP spans with W3C trace IDs; do not require a literal `session.id` attribute on OBI spans or manually add custom application baggage headers for this purpose.",
        "Framework instrumentation can capture available prompt, completion, and tool input/output content. Summarize which content the selected SDK will emit and where it is configured.",
      ];
    case "opencode":
      return [
        "### Step 3: AI Framework Instrumentation (OpenCode)",
        `Configure the selected framework exporter to use the same Ingestion Key and OTLP endpoint above.`,
        "- Add `@softprobe/opencode-plugin` to `opencode.json` (`\"plugin\": [\"@softprobe/opencode-plugin\"]` and `\"experimental\": { \"openTelemetry\": true }`).",
        `- Configure \`INGESTION_KEY\`, \`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${traceEndpoint}"\`, \`OTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer \u0024{INGESTION_KEY}"\`, \`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="http/protobuf"\`, \`OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=${options.environment}"\`, and \`SOFTPROBE_AGENT_NAME="${options.agentName}"\` through the existing deployment secret mechanism. The plugin uses the existing OpenCode session ID for its spans.`,
        "For agentic apps, use the application's existing conversation/thread/session ID for browser and framework spans. Use `RecordSdk.setSessionId(existingId)` only when the app does not already pass the same ID through; never invent an ID. Official OBI joins HTTP spans with W3C trace IDs; do not require a literal `session.id` attribute on OBI spans or manually add custom application baggage headers for this purpose.",
        "Framework instrumentation can capture available prompt, completion, and tool input/output content. Summarize which content the selected SDK will emit and where it is configured.",
      ];
  }
}

export function buildBlackboxSetupPrompt(options: BlackboxSetupPromptOptions): string {
  if (options.framework === "pi") {
    return buildPiSetupPrompt(options);
  }
  if (options.framework === "mobile-e2e") {
    return buildMobileHostAgentPrompt(options);
  }
  if (options.framework === "mobile-otel") {
    return buildMobileOtelSdkPrompt(options);
  }
  const framework = blackboxFrameworkLabel(options.framework);
  const explorerOrigin = resolveExplorerOrigin(options.explorerOrigin);
  const exporterBase = resolveIngestOrigin(explorerOrigin);
  const traceEndpoint = `${exporterBase}/v1/traces`;
  const mcpUrl = `${explorerOrigin}/mcp`;
  return [
    `Set up Softprobe Blackbox application session capture for "${options.agentName}" (${framework}, environment: \`${options.environment}\`).`,
    "",
    "## How Softprobe Blackbox Works",
    `Softprobe Blackbox records full-stack user and agent journeys into correlated **Sessions** in Softprobe Explorer (\`${explorerOrigin}\`). It combines two capture planes (plus optional AI framework telemetry):`,
    "1. **Browser SDK (`@softprobe/web-record`)**: Runs in the frontend browser entrypoint. Generates a browser session ID (`session.id` and `sp.session.id`), captures browser navigation/UI/HTTP spans, injects W3C `traceparent` headers onto requests to the deployed page origin and any origin declared in `httpBodyCapture.routes`, injects same-origin W3C `baggage` (`sp.session.id`) automatically, and records allowlisted JSON request/response bodies on a `softprobe.http.body.capture` child span.",
    "2. **Official OpenTelemetry OBI v1.0.0 (`obi`)**: Runs alongside the Linux backend process using eBPF (`context_propagation: headers`). Captures inbound HTTP server requests, outbound upstream HTTP calls, and database queries at the kernel/socket level without modifying backend route handlers.",
    `3. **Session correlation through Blackbox ingest**: Both the browser SDK and OBI export OTLP HTTP traces to \`${traceEndpoint}\` with the same Workspace Ingestion Key (no pre-registered Agent required; pass \`agent.name\` via resource attributes or \`SOFTPROBE_AGENT_NAME\`). The external OpenTelemetry Collector correlates spans sharing \`(workspace_id, trace_id)\` or extracts \`sp.session.id\` from W3C \`baggage\` request headers before forwarding to stateless TheLake. Every valid OTLP span is persisted even if browser telemetry is blocked or missing, and unassigned traces remain searchable in **Inspect -> Traces**. Never emit custom attributes like \`sp.capture.id\` or \`sp.capture.source\`.`,
    "",
    "## Ingestion Key Scope (Ingest-Only)",
    `- **Agent Name**: \`${options.agentName}\``,
    `- **Environment**: \`${options.environment}\``,
    `- **App Integration**: ${framework}`,
    `- **Ingestion Key**: \`${options.ingestionKey ?? options.apiKey ?? ""}\``,
    `- **OTLP HTTP Base URL**: \`${exporterBase}\``,
    `- **OTLP HTTP Trace Endpoint**: \`${traceEndpoint}\``,
    "",
    "**Ingestion Key rules**:",
    `- The Ingestion Key (\`${options.ingestionKey ?? options.apiKey ?? ""}\`) is **strictly ingest-only** (\`capabilities: ["ingest"]\`). It is ONLY valid to ingest OTLP telemetry at \`POST ${traceEndpoint}\`.`,
    "- Because the Ingestion Key can only send telemetry, it is safe and required to pass directly to `RecordSdk.init({ ingestionKey })` in browser code. Do not build a custom backend proxy for browser telemetry.",
    "- For OBI and any server-side SDK, inject the same Ingestion Key through the existing deployment secret/environment mechanism. Do not log the key or commit any server-side secret.",
    `- Calling any Explorer read, session search, or agent management endpoint with this \`spk_...\` key returns \`403 Forbidden\`. To search or verify captured Sessions, always use the Blackbox MCP server (\`${mcpUrl}\`) authenticated via your Explorer OAuth account.`,
    "- Send telemetry to the OTLP ingest endpoint above.",
    "",
    "## Setup Instructions",
    "Apply the code and deployment configuration changes in Steps 1-4 directly in this repository first, then run Step 5 to verify live capture.",
    "",
    "### Step 1: Inspect the Repository First",
    "Inspect the application entrypoints, its actual API calls, existing conversation/session identity, and its current deployment files before changing anything. Preserve the app architecture and deployment path.",
    "- Find the browser entrypoint (for example `src/main.tsx`, `src/index.tsx`, or `app/layout.tsx`) and how it makes HTTP requests.",
    "- Find the concrete HTTP routes (`method` and `path`, or full URL when calling a cross-origin API host) called by the browser, and any sensitive JSON fields that must be redacted.",
    "- Find the backend listener port(s), runtime (`nodejs`, `go`, or `java`), and existing Docker, Compose, Kubernetes, or VM deployment files.",
    "",
    "### Step 2: Configure Browser Capture (`@softprobe/web-record`)",
    `Configure browser capture with the published \`@softprobe/web-record\` SDK. Add \`@softprobe/web-record\` to the frontend package dependencies and initialize \`RecordSdk.init\` once in the browser entrypoint before API requests with the Workspace Ingestion Key, OTLP endpoint \`${traceEndpoint}\`, environment \`${options.environment}\`, semantic UI action capture (\`captureSemanticActions: true\`, \`inputCapture: "secrets-only"\`), and the allowlisted \`httpBodyCapture.routes\` found in this app's code. Do not add a second app ID.`,
    ...([]),
    "",
    "```ts",
    'import { RecordSdk } from "@softprobe/web-record";',
    "",
    "RecordSdk.init({",
    `  ingestionKey: "${options.ingestionKey ?? options.apiKey ?? ""}",`,
    "  otlp: {",
    `    tracesEndpoint: "${traceEndpoint}",`,
    '    protocol: "http/protobuf",',
    "  },",
    `  serviceName: "${options.agentName}-web",`,
    `  environment: "${options.environment}",`,
    "  captureSemanticActions: true,",
    '  inputCapture: "secrets-only",',
    "  httpBodyCapture: {",
    "    routes: [",
    '      { method: "POST", path: "/api/example" },',
    "      {",
    '        method: "POST",',
    '        path: "/api/checkout",',
    '        redactJsonPaths: ["$.payment.billingPostcode"],',
    "      },",
    "    ],",
    "  },",
    "});",
    "```",
    "",
    "**Browser SDK rules**:",
    "- Origin & `traceparent` propagation: `RecordSdk` automatically traces and injects W3C `traceparent` headers for same-origin requests (the deployed page origin) and any origin declared in `httpBodyCapture.routes`. Do not set `apiOrigins` for same-origin apps or routes already listed in `httpBodyCapture.routes`. When a route in `httpBodyCapture.routes` is cross-origin, pass a full URL in `path` (such as `\"https://api.example.com:8443/api/checkout\"` or `` `${API_BASE}/api/checkout` ``) or set `origin` on the route entry; use `apiOrigins` only if the browser calls additional cross-origin API hosts without HTTP body capture.",
    '- Semantic UI actions & secret-slot redaction: `captureSemanticActions: true` records user interactions as `softprobe.ui.action` (`sp-ui-action-1`) spans correlated to triggered HTTP traces. `inputCapture: "secrets-only"` records non-sensitive form inputs for replay and replaces sensitive fields with named secret slots (`PASSWORD`, `OTP`, `CARD`, `TOKEN`, `SECRET`) so raw credential values never leave the browser.',
    "- `httpBodyCapture.routes`: Keep HTTP bodies excluded by default. Find the application's real HTTP routes, configure an exact HTTP route allowlist (`method` and `path`, using a relative path for same-origin routes or a full URL / `origin` for cross-origin routes), and add `redactJsonPaths` for any app-specific sensitive JSON paths found in the code. Do not capture SQL or other non-HTTP payloads.",
    "- Built-in redaction: `RecordSdk` captures JSON bodies up to 64 KiB on a `softprobe.http.body.capture` child span (`http.request.body.content` and `http.response.body.content`) and automatically redacts `cardNumber`, `cvv`, `cvc`, `password`, and `secret` anywhere in JSON (including inside arrays) to `\"[REDACTED]\"`. Use `redactJsonPaths` for additional sensitive fields.",
    `- Cross-origin CORS & CSP: If a backend API origin is cross-origin from the browser page, ensure the backend CORS policy allows the \`traceparent\` request header (\`Access-Control-Allow-Headers: Content-Type, traceparent\`). If the frontend sets a \`Content-Security-Policy\`, allow \`${exporterBase}\` in \`connect-src\`.`,
    "",
    ...frameworkInstructions(options.framework, options),
    "",
    ...buildObiSetupSection(traceEndpoint),
    "",
    "### Step 5: Run a Synthetic Journey and Verify via Blackbox MCP",
    options.framework === "web"
      ? "1. Deploy or run the app using its existing deployment workflow, then complete a real synthetic journey that makes an HTTP request. Do not send real customer data."
      : "1. Deploy or run the app using its existing deployment workflow, then complete a real synthetic journey that makes an HTTP request and invokes a model and a tool. Do not send real customer data.",
    options.framework === "web"
      ? `2. Use Blackbox MCP's Session inspection tools (OAuth user access, never the Ingestion Key) to search Sessions for agent "${options.agentName}", call \`get_session_spans\` for the resulting Session, and verify that HTTP spans appear in Graph. Report the Session ID, span types, and any missing evidence.`
      : `2. Use Blackbox MCP's Session inspection tools (OAuth user access, never the Ingestion Key) to search Sessions for agent "${options.agentName}", call \`get_session_spans\` for the resulting Session, and verify that HTTP spans appear in Graph and framework generation and tool spans appear in Trajectory in that same Session. Report the Session ID, span types, and any missing evidence.`,
    "3. Do not claim verification from configuration alone.",
  ].join("\n");
}

function isHttpSpan(span: Pick<SpanDetail, "span_type" | "attributes">): boolean {
  return span.span_type.toLowerCase().includes("http") || Boolean(span.attributes["http.request.method"]);
}

function isUiActionSpan(span: Pick<SpanDetail, "span_type" | "attributes">): boolean {
  return (
    span.span_type === "ui_action" ||
    span.attributes["sp.observation.type"] === "ui_action"
  );
}

export function resolveBlackboxVerificationAgentNames(
  framework: BlackboxFramework,
  displayName: string,
): string[] {
  const names: string[] = [];
  const trimmed = displayName.trim();
  if (trimmed) names.push(trimmed);
  if (framework === "pi" && !names.includes("pi")) {
    names.push("pi");
  }
  return names;
}

export async function probeBlackboxAgentVerification(args: {
  framework: BlackboxFramework;
  displayName: string;
  searchSessions: (agentName: string) => Promise<Array<{ session_id?: string | null }>>;
  fetchSession: (
    sessionId: string,
  ) => Promise<{ spans: Array<Pick<SpanDetail, "span_type" | "attributes">> } | null>;
}): Promise<{ verified: true } | { verified: false; missing: string[] }> {
  const candidateNames = resolveBlackboxVerificationAgentNames(args.framework, args.displayName);
  const seenSessionIds = new Set<string>();
  let missing: string[] = ["Session"];
  for (const candidateName of candidateNames) {
    const items = await args.searchSessions(candidateName);
    for (const item of items) {
      if (!item.session_id || seenSessionIds.has(item.session_id)) continue;
      seenSessionIds.add(item.session_id);
      const session = await args.fetchSession(item.session_id);
      const evidence = hasBlackboxSessionEvidence(args.framework, session);
      if (evidence.verified) return { verified: true };
      missing = evidence.missing;
    }
  }
  return { verified: false, missing };
}

export function formatBlackboxVerifyFallback(
  framework: BlackboxFramework,
  agentName: string,
  unassignedTraceCount: number,
  webFallback: string | null,
): string | null {
  if (framework === "pi") {
    if (unassignedTraceCount > 0) {
      return `Pi traces are arriving for "${agentName}" (${unassignedTraceCount} unassigned trace${unassignedTraceCount === 1 ? "" : "s"}), without a Session ID yet. Open Inspect -> Traces to inspect them, and check that @softprobe/pi ran with session_start and flushed via session_shutdown.`;
    }
    return null;
  }
  return webFallback;
}

export function hasBlackboxSessionEvidence(
  framework: BlackboxFramework,
  session: { spans: Array<Pick<SpanDetail, "span_type" | "attributes">> } | null,
): { verified: true } | { verified: false; missing: string[] } {
  const spans = session?.spans ?? [];
  const missing: string[] = [];
  if (framework !== "pi" && !spans.some(isHttpSpan)) {
    missing.push("HTTP span");
  }
  if (framework === "mobile-e2e" || framework === "mobile-otel") {
    if (!spans.some(isUiActionSpan)) {
      missing.push("mobile UI action span");
    }
  } else if (framework !== "web") {
    if (!spans.some((span) => span.span_type === "generation" || span.attributes["sp.observation.type"] === "generation")) {
      missing.push("framework generation span");
    }
    if (!spans.some((span) => span.span_type === "tool" || span.attributes["sp.observation.type"] === "tool")) {
      missing.push("framework tool span");
    }
  }
  return missing.length ? { verified: false, missing } : { verified: true };
}

export type BlackboxRepoExpectations = {
  ingestionKey?: string;
  apiKey?: string;
  apiOrigin?: string;
  backendPort: string;
  routes: string[];
  customRedactField: string;
};

export type BlackboxRepoAuditResult = {
  passed: boolean;
  checks: Record<string, boolean>;
  failedChecks: string[];
};

export function auditBlackboxSetupRepo(
  files: Record<string, string>,
  expected: BlackboxRepoExpectations,
): BlackboxRepoAuditResult {
  const entries = Object.entries(files);
  const allText = entries.map(([, content]) => content).join("\n");
  const frontendFiles = entries
    .filter(([path]) => path.startsWith("frontend/"))
    .map(([, content]) => content)
    .join("\n");
  const backendFiles = entries
    .filter(([path]) => path.startsWith("backend/"))
    .map(([, content]) => content)
    .join("\n");
  const obiFileContent = entries
    .filter(([path]) => path.endsWith("obi.yaml") || path.endsWith("obi.yml"))
    .map(([, content]) => content)
    .join("\n");

  const checks: Record<string, boolean> = {
    webRecordImported:
      /import\s*\{\s*RecordSdk\s*\}\s*from\s*["']@softprobe\/web-record["']/.test(frontendFiles) &&
      frontendFiles.includes("@softprobe/web-record"),
    recordSdkInitializedWithIngestKey:
      frontendFiles.includes("RecordSdk.init(") &&
      frontendFiles.includes(expected.ingestionKey ?? expected.apiKey ?? "") &&
      (!expected.apiOrigin || frontendFiles.includes(expected.apiOrigin)),
    routeAllowlistAndRedactionConfigured:
      frontendFiles.includes("httpBodyCapture") &&
      expected.routes.every((route) => frontendFiles.includes(route)) &&
      frontendFiles.includes(expected.customRedactField),
    corsAllowsTraceparent:
      /traceparent/i.test(backendFiles),
    obiConfigValidStructure:
      obiFileContent.includes('file_format: "1.0"') &&
      (obiFileContent.includes(`${DEFAULT_INGEST_ORIGIN}/v1/traces`) ||
        obiFileContent.includes(`${STAGING_INGEST_ORIGIN}/v1/traces`)) &&
      obiFileContent.includes('version: "2.0"') &&
      obiFileContent.includes(expected.backendPort) &&
      obiFileContent.includes("enrichment") &&
      obiFileContent.includes("action: obfuscate") &&
      obiFileContent.includes("action: include") &&
      obiFileContent.includes("buffer_size: 0") &&
      obiFileContent.includes("context_propagation: headers"),
    obiUsesEnvSecretAndNoForbiddenCorrelation:
      obiFileContent.length > 0 &&
      !(expected.ingestionKey ?? expected.apiKey
        ? obiFileContent.includes((expected.ingestionKey ?? expected.apiKey)!)
        : false) &&
      !allText.includes("sp.capture.source") &&
      !allText.includes("sp.capture.id"),
  };

  const failedChecks = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  return {
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
  };
}
