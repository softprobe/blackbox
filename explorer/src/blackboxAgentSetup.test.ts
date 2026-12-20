import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectAgentStep } from "./ConnectAgentStep";
import { CreateAgentStep } from "./CreateAgentStep";
import { McpSetupCard } from "./McpSetupCard";
import {
  BLACKBOX_FRAMEWORKS,
  BLACKBOX_MCP_AGENTS,
  BLACKBOX_MCP_SETUP,
  BLACKBOX_MCP_URL,
  DEFAULT_EXPLORER_ORIGIN,
  STAGING_BLACKBOX_MCP_URL,
  STAGING_EXPLORER_ORIGIN,
  auditBlackboxSetupRepo,
  blackboxMcpEnvironmentForOrigin,
  buildBlackboxMcpSetup,
  buildBlackboxMobileSetupPrompt,
  buildBlackboxSetupPrompt,
  currentExplorerOrigin,
  formatBlackboxVerifyFallback,
  getBlackboxMcpAgentInstruction,
  hasBlackboxSessionEvidence,
  listBlackboxMcpAgentInstructions,
  mcpServerNameForUrl,
  normalizeBlackboxFramework,
  probeBlackboxAgentVerification,
  resolveBlackboxVerificationAgentNames,
} from "./blackboxAgentSetup";

describe("Blackbox Agent setup contract", () => {
  it("detects the deployment from the active Explorer origin", () => {
    expect(blackboxMcpEnvironmentForOrigin(STAGING_EXPLORER_ORIGIN)).toBe("staging");
    expect(blackboxMcpEnvironmentForOrigin(`${STAGING_EXPLORER_ORIGIN}:8787`)).toBe("staging");
    expect(blackboxMcpEnvironmentForOrigin(DEFAULT_EXPLORER_ORIGIN)).toBe("production");
    expect(blackboxMcpEnvironmentForOrigin("http://localhost:5173")).toBe("production");
  });

  it("normalizes web, AI framework, and legacy Agent integration values", () => {
    expect(normalizeBlackboxFramework("web")).toBe("web");
    expect(normalizeBlackboxFramework("LangChain")).toBe("langchain");
    expect(normalizeBlackboxFramework("OpenCode")).toBe("opencode");
    expect(normalizeBlackboxFramework("vercel-ai")).toBe("vercel-ai");
    expect(normalizeBlackboxFramework("pi")).toBe("pi");
    expect(normalizeBlackboxFramework("Pi")).toBe("pi");
    expect(normalizeBlackboxFramework("pi-coding-agent")).toBe("pi");
    expect(normalizeBlackboxFramework("@softprobe/pi")).toBe("pi");
    expect(normalizeBlackboxFramework("@earendil-works/pi-coding-agent")).toBe("pi");
    expect(normalizeBlackboxFramework("api-gateway")).toBe("web");
  });

  it("models each coding agent with separate, consistent plugin-first production setup and sign-in steps", () => {
    expect(BLACKBOX_MCP_URL).toBe("https://blackbox.softprobe.ai/mcp");
    const instructions = listBlackboxMcpAgentInstructions(BLACKBOX_MCP_URL);
    expect(instructions.map((item) => item.id)).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "vscode",
      "gemini-cli",
      "opencode",
      "antigravity",
      "windsurf",
    ]);
    for (const item of instructions) {
      expect(item.setupTitle.startsWith(item.label)).toBe(true);
      expect(item.signInTitle).toBe(`${item.label} MCP sign-in`);
      expect(item.setup).not.toContain("login");
      expect(item.setup).not.toContain("auth ");
      expect(item.setupDescription.length).toBeGreaterThan(0);
      expect(item.signInCommand.length).toBeGreaterThan(0);
      expect(item.signInDescription).toContain("Explorer account");
    }

    expect(getBlackboxMcpAgentInstruction("claude-code", BLACKBOX_MCP_URL).setup).toBe(
      "claude plugin marketplace add softprobe/softprobe-plugin && claude plugin install softprobe-blackbox@softprobe",
    );
    expect(getBlackboxMcpAgentInstruction("cursor", BLACKBOX_MCP_URL).setup).toBe(
      "/add-plugin softprobe-blackbox@softprobe",
    );
    expect(getBlackboxMcpAgentInstruction("cursor", BLACKBOX_MCP_URL).setupDescription).toContain(
      "softprobe/softprobe-plugin",
    );
    expect(getBlackboxMcpAgentInstruction("codex", BLACKBOX_MCP_URL).setup).toBe(
      "codex marketplace add softprobe/softprobe-plugin && codex plugin install softprobe-blackbox@softprobe",
    );
    expect(getBlackboxMcpAgentInstruction("vscode", BLACKBOX_MCP_URL).setup).toContain(
      "Chat: Install Plugin from Source",
    );
    expect(getBlackboxMcpAgentInstruction("vscode", BLACKBOX_MCP_URL).setupDescription).toContain(
      "https://github.com/softprobe/softprobe-plugin",
    );
    expect(getBlackboxMcpAgentInstruction("gemini-cli", BLACKBOX_MCP_URL).setup).toBe(
      "gemini extensions install https://github.com/softprobe/softprobe-plugin",
    );
    expect(getBlackboxMcpAgentInstruction("opencode", BLACKBOX_MCP_URL).setup).toBe(
      "opencode plugin add @softprobe/opencode-blackbox",
    );
    expect(getBlackboxMcpAgentInstruction("opencode", BLACKBOX_MCP_URL).signInCommand).toBe(
      "opencode mcp auth blackbox",
    );
    expect(getBlackboxMcpAgentInstruction("antigravity", BLACKBOX_MCP_URL).setup).toBe(
      `{"mcpServers":{"blackbox":{"url":"${BLACKBOX_MCP_URL}"}}}`,
    );
    expect(getBlackboxMcpAgentInstruction("antigravity", BLACKBOX_MCP_URL).setupDescription).toContain(
      "mcp_config.json",
    );
    expect(getBlackboxMcpAgentInstruction("windsurf", BLACKBOX_MCP_URL).setupDescription).toContain(
      "Windsurf Plugin Store",
    );
    expect(getBlackboxMcpAgentInstruction("windsurf", BLACKBOX_MCP_URL).setupDescription).toContain(
      "softprobe-blackbox@softprobe",
    );

    expect(getBlackboxMcpAgentInstruction("cursor", BLACKBOX_MCP_URL).signInCommand).toBe(
      "agent mcp enable blackbox && agent mcp login blackbox",
    );
    expect(getBlackboxMcpAgentInstruction("antigravity", BLACKBOX_MCP_URL).signInCommand).toBe(
      "/mcp",
    );
    expect(getBlackboxMcpAgentInstruction("gemini-cli", BLACKBOX_MCP_URL).signInCommand).toBe(
      "/mcp auth blackbox",
    );
    expect(getBlackboxMcpAgentInstruction("vscode", BLACKBOX_MCP_URL).signInCommand).toBe(
      "MCP: List Servers",
    );

    expect(BLACKBOX_MCP_SETUP).toContain("softprobe/softprobe-plugin");
    expect(BLACKBOX_MCP_SETUP).toContain("softprobe-blackbox@softprobe");
    expect(BLACKBOX_MCP_SETUP).toContain("codex marketplace add softprobe/softprobe-plugin");
    expect(BLACKBOX_MCP_SETUP).toContain("gemini extensions install https://github.com/softprobe/softprobe-plugin");
    expect(BLACKBOX_MCP_SETUP).toContain("opencode plugin add @softprobe/opencode-blackbox");
    expect(BLACKBOX_MCP_SETUP).not.toContain("agent mcp login");
  });

  it("builds a framework-aware prompt with the Ingestion Key scope, SDK/OBI config templates, and MCP verification", () => {
    const prompt = buildBlackboxSetupPrompt({
      agentName: "support-assistant",
      framework: "vercel-ai",
      environment: "production",
      ingestionKey: "spk_test_ingest_only",
    });
    expect(prompt).toContain("## How Softprobe Blackbox Works");
    expect(prompt).toContain("## Ingestion Key Scope (Ingest-Only)");
    expect(prompt).toContain("Workspace Ingestion Key");
    expect(prompt).toContain("- **Ingestion Key**: `spk_test_ingest_only`");
    expect(prompt).toContain("strictly ingest-only");
    expect(prompt).toContain("403 Forbidden");
    expect(prompt).not.toContain("You are running in");
    expect(prompt).toContain("@softprobe/web-record");
    expect(prompt).toContain("RecordSdk.init(");
    expect(prompt).toContain("captureSemanticActions: true,");
    expect(prompt).toContain('inputCapture: "secrets-only",');
    expect(prompt).toContain("softprobe.ui.action");
    expect(prompt).toContain("sp-ui-action-1");
    for (const slot of ["PASSWORD", "OTP", "CARD", "TOKEN", "SECRET"]) {
      expect(prompt).toContain(`\`${slot}\``);
    }
    expect(prompt).toContain("@softprobe/vercel-ai-sdk");
    expect(prompt).toContain("official OpenTelemetry OBI v1.0.0");
    expect(prompt).toContain('file_format: "1.0"');
    expect(prompt).toContain("context_propagation: headers");
    expect(prompt).not.toContain('apiOrigins: ["https://api.example.com"]');
    expect(prompt).toContain("Do not set `apiOrigins` for same-origin apps or routes already listed in `httpBodyCapture.routes`");
    expect(prompt.toLowerCase()).not.toContain("website origin");
    expect(prompt).not.toContain("window.location.origin");
    expect(prompt).toContain("https://blackbox-ingest.softprobe.ai/v1/traces");
    expect(prompt).not.toContain("/api/thelake");
    expect(prompt).toContain("HTTP route allowlist");
    expect(prompt).toContain("prompt, completion, and tool input/output content");
    expect(prompt).toContain("get_session_spans");
    expect(prompt).toContain("Graph");
    expect(prompt).toContain("Trajectory");
    expect(prompt).not.toContain("sp-obi");
    expect(prompt).not.toContain("session.id on OBI");
  });

  it("does not ask a traditional web app to configure framework telemetry", () => {
    const prompt = buildBlackboxSetupPrompt({
      agentName: "support-site",
      framework: "web",
      environment: "production",
      ingestionKey: "spk_test_ingest_only",
    });
    expect(prompt).toContain("Do not install an AI framework SDK");
    expect(prompt).not.toContain("Configure the selected framework exporter");
    expect(prompt).not.toContain("framework generation and tool spans");
    expect(prompt).toContain("verify that HTTP spans appear in Graph");
  });

  it("supports staging Explorer origin for staging test account setup prompts", () => {
    expect(STAGING_EXPLORER_ORIGIN).toBe("https://blackbox-staging.softprobe.ai");
    expect(STAGING_BLACKBOX_MCP_URL).toBe("https://blackbox-staging.softprobe.ai/mcp");
    expect(currentExplorerOrigin()).toBe(DEFAULT_EXPLORER_ORIGIN);
    expect(mcpServerNameForUrl(BLACKBOX_MCP_URL)).toBe("blackbox");
    expect(mcpServerNameForUrl(STAGING_BLACKBOX_MCP_URL)).toBe("blackbox-staging");
    const stagingInstructions = listBlackboxMcpAgentInstructions(STAGING_BLACKBOX_MCP_URL);
    expect(stagingInstructions).toHaveLength(BLACKBOX_MCP_AGENTS.length);
    for (const item of stagingInstructions) {
      expect(item.setupTitle).toBe(`${item.label} MCP setup`);
      expect(item.setup).toContain(STAGING_BLACKBOX_MCP_URL);
      expect(item.setup).toContain("blackbox-staging");
      expect(item.setup).not.toContain(BLACKBOX_MCP_URL);
    }
    const stagingMcpSetup = buildBlackboxMcpSetup(STAGING_BLACKBOX_MCP_URL);
    expect(stagingMcpSetup).toContain(STAGING_BLACKBOX_MCP_URL);
    expect(stagingMcpSetup).toContain(`claude mcp remove blackbox-staging 2>/dev/null; claude mcp add --transport http blackbox-staging ${STAGING_BLACKBOX_MCP_URL}`);
    expect(stagingMcpSetup).toContain(`{"mcpServers":{"blackbox-staging":{"url":"${STAGING_BLACKBOX_MCP_URL}"}}}`);
    expect(stagingMcpSetup).toContain(`{"servers":{"blackbox-staging":{"type":"http","url":"${STAGING_BLACKBOX_MCP_URL}"}}}`);
    expect(stagingMcpSetup).toContain(`gemini mcp add --transport http blackbox-staging ${STAGING_BLACKBOX_MCP_URL}`);
    expect(stagingMcpSetup).toContain(`opencode mcp add blackbox-staging --url ${STAGING_BLACKBOX_MCP_URL}`);
    expect(stagingMcpSetup).toContain(`{"mcpServers":{"blackbox-staging":{"serverUrl":"${STAGING_BLACKBOX_MCP_URL}"}}}`);
    expect(stagingMcpSetup).not.toContain(BLACKBOX_MCP_URL);
    const prompt = buildBlackboxSetupPrompt({
      agentName: "travel-ota-staging",
      framework: "langchain",
      environment: "staging",
      ingestionKey: "spk_j76nS0-UDxkpQoIoMxyW2sAcUqkdGfoq",
      explorerOrigin: STAGING_EXPLORER_ORIGIN,
    });
    expect(prompt).toContain(`- **OTLP HTTP Base URL**: \`https://blackbox-ingest-staging.softprobe.ai\``);
    expect(prompt).toContain("https://blackbox-ingest-staging.softprobe.ai/v1/traces");
    expect(prompt).toContain("https://blackbox-staging.softprobe.ai/mcp");
    expect(prompt).not.toContain("/api/thelake");
    expect(prompt).not.toContain("https://blackbox.softprobe.ai/");
  });

  it("derives canonical MCP and ingest URLs from the staging app origin", () => {
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { origin: STAGING_EXPLORER_ORIGIN },
    };
    try {
      expect(currentExplorerOrigin()).toBe(STAGING_EXPLORER_ORIGIN);
      expect(buildBlackboxMcpSetup()).toContain(STAGING_BLACKBOX_MCP_URL);
      expect(buildBlackboxMcpSetup()).not.toContain(BLACKBOX_MCP_URL);
      const prompt = buildBlackboxSetupPrompt({
        agentName: "staging-app",
        framework: "web",
        environment: "staging",
        ingestionKey: "spk_staging_key",
      });
      expect(prompt).toContain(`https://blackbox-ingest-staging.softprobe.ai/v1/traces`);
      expect(prompt).not.toContain("/api/thelake");
      expect(prompt).toContain(STAGING_BLACKBOX_MCP_URL);
      const mcpCardHtml = renderToStaticMarkup(
        createElement(McpSetupCard, { idPrefix: "settings" }),
      );
      expect(mcpCardHtml).toContain(STAGING_BLACKBOX_MCP_URL);
      expect(mcpCardHtml).toContain("blackbox-staging");
      expect(mcpCardHtml).not.toContain(BLACKBOX_MCP_URL);
      expect(mcpCardHtml).not.toContain("Production (blackbox)");
      expect(mcpCardHtml).not.toContain("Staging (blackbox-staging)");
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
    }
  });

  it.each([
    ["langchain", "@softprobe/langchain"],
    ["vercel-ai", "@softprobe/vercel-ai-sdk"],
    ["opencode", "@softprobe/opencode-plugin"],
  ] as const)("generates %s framework instrumentation and Trajectory checks", (framework, packageName) => {
    const prompt = buildBlackboxSetupPrompt({
      agentName: "support-assistant",
      framework,
      environment: "production",
      ingestionKey: "spk_test_ingest_only",
    });
    expect(prompt).toContain(packageName);
    expect(prompt).toContain("For agentic apps, use the application's existing conversation/thread/session ID");
    expect(prompt).toContain("Framework instrumentation can capture available prompt, completion, and tool input/output content");
    expect(prompt).toContain("framework generation and tool spans appear in Trajectory in that same Session");
  });

  it("verifies HTTP and framework span evidence from one Session", () => {
    const http = { span_type: "http.client", attributes: {} };
    const thelakeHttp = {
      span_type: "span",
      attributes: { "http.request.method": "POST" },
    };
    const generation = { span_type: "generation", attributes: { "sp.observation.type": "generation" } };
    const tool = { span_type: "tool", attributes: { "sp.observation.type": "tool" } };
    expect(hasBlackboxSessionEvidence("web", { spans: [http] })).toEqual({ verified: true });
    expect(hasBlackboxSessionEvidence("web", { spans: [thelakeHttp] })).toEqual({ verified: true });
    expect(hasBlackboxSessionEvidence("langchain", { spans: [http, generation, tool] })).toEqual({ verified: true });
    expect(hasBlackboxSessionEvidence("vercel-ai", { spans: [http] }).verified).toBe(false);
    expect(hasBlackboxSessionEvidence("web", { spans: [generation] }).verified).toBe(false);
  });

  it("audits repository changes against the Softprobe Blackbox setup contract", () => {
    const expected = {
      ingestionKey: "spk_live_checkout_9f8e7d6c",
      apiOrigin: "https://api.checkout.acme.example:8443",
      backendPort: "8443",
      routes: ["/api/cart/quote", "/api/orders/checkout"],
      customRedactField: "billingTaxId",
    };

    const passing = auditBlackboxSetupRepo(
      {
        "frontend/package.json": JSON.stringify({ dependencies: { "@softprobe/web-record": "^0.1.18" } }),
        "frontend/src/main.tsx": `
          import { RecordSdk } from "@softprobe/web-record";
          RecordSdk.init({
            ingestionKey: "spk_live_checkout_9f8e7d6c",
            otlp: { tracesEndpoint: "https://blackbox-ingest.softprobe.ai/v1/traces" },
            serviceName: "checkout-portal-web",
            environment: "production",
            httpBodyCapture: {
              routes: [
                { method: "POST", path: "https://api.checkout.acme.example:8443/api/cart/quote" },
                {
                  method: "POST",
                  path: "https://api.checkout.acme.example:8443/api/orders/checkout",
                  redactJsonPaths: ["$.payment.billingTaxId"],
                },
              ],
            },
          });
        `,
        "backend/server.js": `res.setHeader("Access-Control-Allow-Headers", "Content-Type, traceparent");`,
        "obi.yaml": `
file_format: "1.0"
tracer_provider:
  processors:
    - batch:
        exporter:
          otlp_http:
            endpoint: "https://blackbox-ingest.softprobe.ai/v1/traces"
            headers:
              - name: Authorization
                value: "Bearer \${INGESTION_KEY}"
extensions:
  obi:
    version: "2.0"
    capture:
      policy:
        default_action: exclude
      rules:
        - name: "Capture backend"
          match:
            process:
              open_ports: "8443"
    instrumentation:
      http:
        payload_extraction:
          enabled:
            - enrichment
          enrichment:
            policy:
              default_action:
                headers: exclude
                body: exclude
              obfuscation_string: "[REDACTED]"
              rules:
                - name: "Obfuscate"
                  action: obfuscate
                  match:
                    http:
                      direction: both
                  obfuscation_json_paths:
                    - "$.payment.billingTaxId"
                - name: "Include"
                  action: include
                  match:
                    http:
                      direction: both
      sql:
        postgres:
          buffer_size: 0
        mysql:
          buffer_size: 0
    engine:
      propagation:
        context_propagation: headers
        `,
      },
      expected,
    );
    expect(passing.passed).toBe(true);
    expect(passing.failedChecks).toEqual([]);

    const legacyPassing = auditBlackboxSetupRepo(
      {
        "frontend/package.json": JSON.stringify({ dependencies: { "@softprobe/web-record": "^0.1.18" } }),
        "frontend/src/main.tsx": `
          import { RecordSdk } from "@softprobe/web-record";
          RecordSdk.init({
            ingestionKey: "spk_live_checkout_9f8e7d6c",
            otlp: { tracesEndpoint: "https://blackbox-ingest.softprobe.ai/v1/traces" },
            httpBodyCapture: {
              routes: [
                { method: "POST", path: "https://api.checkout.acme.example:8443/api/cart/quote" },
                {
                  method: "POST",
                  path: "https://api.checkout.acme.example:8443/api/orders/checkout",
                  redactJsonPaths: ["$.payment.billingTaxId"],
                },
              ],
            },
          });
        `,
        "backend/server.js": `res.setHeader("Access-Control-Allow-Headers", "Content-Type, traceparent");`,
        "obi.yaml": `
file_format: "1.0"
tracer_provider:
  processors:
    - batch:
        exporter:
          otlp_http:
            endpoint: "https://blackbox-ingest-staging.softprobe.ai/v1/traces"
extensions:
  obi:
    version: "2.0"
    capture:
      rules:
        - match:
            process:
              open_ports: "8443"
    instrumentation:
      http:
        payload_extraction:
          enabled: [enrichment]
          enrichment:
            rules:
              - action: obfuscate
              - action: include
      sql:
        postgres:
          buffer_size: 0
    engine:
      propagation:
        context_propagation: headers
        `,
      },
      expected,
    );
    expect(legacyPassing.passed).toBe(true);

    const failing = auditBlackboxSetupRepo(
      {
        "frontend/src/main.tsx": `import Softprobe from "@softprobe/web-record";`,
        "backend/server.js": `res.setHeader("Access-Control-Allow-Headers", "Content-Type");`,
      },
      expected,
    );
    expect(failing.passed).toBe(false);
    expect(failing.failedChecks).toContain("webRecordImported");
    expect(failing.failedChecks).toContain("obiConfigValidStructure");
  });

  it("renders CreateAgentStep and ConnectAgentStep without a Coding client selector", () => {
    const createHtml = renderToStaticMarkup(
      createElement(CreateAgentStep, {
        idPrefix: "setup",
        agentName: "checkout-portal",
        environment: "production",
        framework: "web",
        onAgentNameChange: () => {},
        onEnvironmentChange: () => {},
        onFrameworkChange: () => {},
        nameReady: true,
        creating: false,
        createError: null,
        onCreate: () => {},
      }),
    );
    expect(createHtml).toContain("Step 1 of 2");
    expect(createHtml).not.toContain("Coding client");

    const prompt = buildBlackboxSetupPrompt({
      agentName: "checkout-portal",
      framework: "web",
      environment: "production",
      ingestionKey: "spk_test_ingest_only",
    });
    const connectHtml = renderToStaticMarkup(
      createElement(ConnectAgentStep, {
        idPrefix: "setup",
        displayName: "checkout-portal",
        environment: "production",
        framework: "web",
        hasIngestionKey: true,
        ingestionKey: "spk_test_ingest_only",
        prompt,
        verifyStatus: "ready",
        verifyError: null,
        ingestionKeyError: null,
        ingestionKeyLoading: false,
        copied: false,
        onCopy: () => {},
        onVerify: () => {},
      }),
    );
    expect(connectHtml).toContain("Step 2 of 2");
    expect(connectHtml).not.toContain("Coding client");
    expect(connectHtml).toContain("View Blackbox MCP instructions");
    expect(connectHtml).toContain("<details class=\"onboarding-mcp-instructions\">");
    expect(connectHtml).not.toContain("Settings → Blackbox MCP");
    expect(connectHtml).toContain("Send the Blackbox setup prompt");
    expect(connectHtml).toContain("Copy Ingestion Key");
    expect(connectHtml).toContain("spk_test_ingest_only");
    expect(connectHtml).toContain("your Ingestion Key");
    expect(connectHtml).toContain("## How Softprobe Blackbox Works");

    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { origin: DEFAULT_EXPLORER_ORIGIN },
    };
    try {
      for (const agent of BLACKBOX_MCP_AGENTS) {
        const active = getBlackboxMcpAgentInstruction(agent, BLACKBOX_MCP_URL);
        const tabHtml = renderToStaticMarkup(
          createElement(McpSetupCard, {
            idPrefix: "blackboxMcpPage",
            initialAgent: agent,
          }),
        );
        expect(tabHtml).toContain(active.setupTitle);
        expect(tabHtml).toContain(active.setupDescription);
        expect(tabHtml).toContain(active.signInTitle);
        expect(tabHtml).not.toContain(STAGING_BLACKBOX_MCP_URL);
        expect(tabHtml).not.toContain("Production (blackbox)");
        expect(tabHtml).not.toContain("Staging (blackbox-staging)");
        for (const other of BLACKBOX_MCP_AGENTS) {
          if (other === agent) continue;
          const otherInstruction = getBlackboxMcpAgentInstruction(other, BLACKBOX_MCP_URL);
          expect(tabHtml).not.toContain(otherInstruction.setupTitle);
          expect(tabHtml).not.toContain(otherInstruction.setupDescription);
          expect(tabHtml).not.toContain(otherInstruction.signInTitle);
        }
      }
    } finally {
      if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = previousWindow;
    }
  });

  it("builds Path 1 (@softprobe/e2e/mobile) and Path 2 (OpenTelemetry React Native, Android, Swift) mobile setup prompts and verifies mobile session evidence", () => {
    expect(normalizeBlackboxFramework("mobile-e2e")).toBe("mobile-e2e");
    expect(normalizeBlackboxFramework("mobile")).toBe("mobile-e2e");
    expect(normalizeBlackboxFramework("mobile-otel")).toBe("mobile-otel");
    expect(normalizeBlackboxFramework("react-native")).toBe("mobile-otel");
    expect(normalizeBlackboxFramework("android")).toBe("mobile-otel");
    expect(normalizeBlackboxFramework("ios")).toBe("mobile-otel");
    expect(normalizeBlackboxFramework("swift")).toBe("mobile-otel");

    const path1Prompt = buildBlackboxMobileSetupPrompt({
      agentName: "travel-mobile",
      path: "host_agent",
      environment: "staging",
      apiKey: "spk_mobile_ingest_1",
      explorerOrigin: STAGING_EXPLORER_ORIGIN,
      mobilePlatform: "ios",
      workspaceId: "ws-mobile-9",
    });
    expect(path1Prompt).toContain("@softprobe/e2e/mobile");
    expect(path1Prompt).toContain("softprobeMobile({");
    expect(path1Prompt).toContain('platform: "ios"');
    expect(path1Prompt).toContain('kind: "blackbox"');
    expect(path1Prompt).toContain(`endpoint: "https://blackbox-ingest-staging.softprobe.ai"`);
    expect(path1Prompt).toContain(`https://blackbox-ingest-staging.softprobe.ai/v1/traces`);
    expect(path1Prompt).not.toContain("/api/thelake");
    expect(path1Prompt).toContain("softprobeApiKey: process.env.SOFTPROBE_API_KEY");
    expect(path1Prompt).toContain("INGESTION_KEY");
    expect(path1Prompt).toContain('mode: "proxy"');
    expect(path1Prompt).toContain("upstreamOrigin");
    expect(path1Prompt).toContain("official OpenTelemetry OBI v1.0.0");
    expect(path1Prompt).toContain("get_session_semantic_actions");
    expect(path1Prompt).toContain("get_trace");
    expect(path1Prompt).toContain("{ app, screen, device, trace }");
    expect(path1Prompt).toContain("Maestro (`.yaml`)");
    expect(path1Prompt).not.toContain("compile_session_test");

    const path2Prompt = buildBlackboxSetupPrompt({
      agentName: "travel-mobile",
      framework: "mobile-otel",
      environment: "production",
      apiKey: "spk_mobile_ingest_2",
    });
    expect(path2Prompt).toContain("@softprobe/react-native");
    expect(path2Prompt).toContain("initSoftprobeReactNative");
    expect(path2Prompt).toContain("installSoftprobeReactNative");
    expect(path2Prompt).toContain("@opentelemetry/sdk-trace-base");
    expect(path2Prompt).toContain("ai.softprobe:softprobe-otel-android");
    expect(path2Prompt).toContain("SoftprobeAndroidSpanProcessor");
    expect(path2Prompt).toContain("SoftprobeOkHttpInterceptor");
    expect(path2Prompt).toContain("SoftprobeOtelSwift");
    expect(path2Prompt).toContain("SoftprobeSwiftSpanProcessor");
    expect(path2Prompt).toContain("SoftprobeURLSessionInstrumentation");
    expect(path2Prompt).toContain("captureSemanticActions");
    expect(path2Prompt).toContain("secrets-only");
    expect(path2Prompt).toContain('mode: "session"');
    expect(path2Prompt).toContain("get_session_semantic_actions");
    expect(path2Prompt).toContain("get_trace");
    expect(path2Prompt).toContain("{ app, screen, device, trace }");
    expect(path2Prompt).toContain("Maestro (`.yaml`)");
    expect(path2Prompt).not.toContain("compile_session_test");

    expect(
      hasBlackboxSessionEvidence("mobile-e2e", {
        spans: [{ span_type: "http.server", attributes: {} }],
      }),
    ).toEqual({
      verified: false,
      missing: ["mobile UI action span"],
    });
    expect(
      hasBlackboxSessionEvidence("mobile-otel", {
        spans: [
          { span_type: "ui_action", attributes: { "sp.observation.type": "ui_action" } },
          { span_type: "http.server", attributes: { "http.request.method": "POST" } },
        ],
      }),
    ).toEqual({ verified: true });

    const mobileConnectHtml = renderToStaticMarkup(
      createElement(ConnectAgentStep, {
        idPrefix: "mobileSetup",
        displayName: "travel-mobile",
        environment: "staging",
        framework: "mobile-otel",
        hasIngestionKey: true,
        ingestionKey: "spk_mobile_ingest_2",
        prompt: path2Prompt,
        verifyStatus: "ready",
        verifyError: null,
        ingestionKeyError: null,
        ingestionKeyLoading: false,
        copied: false,
        onCopy: () => {},
        onVerify: () => {},
      }),
    );
    expect(mobileConnectHtml).toContain("Mobile app (OpenTelemetry SDK) setup prompt");
    expect(mobileConnectHtml).toContain(
      "Looking for mobile UI action and HTTP spans in one Session",
    );
  });

  it("builds hosted and local Pi setup prompts, renders Pi UI steps, and verifies Pi session evidence without HTTP spans", () => {
    const cloudPrompt = buildBlackboxSetupPrompt({
      agentName: "pi-coding-agent",
      framework: "pi",
      environment: "production",
      ingestionKey: "spk_pi_cloud_1",
    });
    expect(cloudPrompt).toContain("@softprobe/pi");
    expect(cloudPrompt).toContain("@earendil-works/pi-coding-agent");
    expect(cloudPrompt).toContain("pi install npm:@softprobe/pi");
    expect(cloudPrompt).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="https://blackbox-ingest.softprobe.ai/v1/traces"');
    expect(cloudPrompt).toContain('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="http/json"');
    expect(cloudPrompt).toContain("extensionFactories: [softprobePi]");
    expect(cloudPrompt).toContain("session_shutdown");
    expect(cloudPrompt).toContain("finally {\n    session.dispose();");
    expect(cloudPrompt).toContain("pi.turn");
    expect(cloudPrompt).toContain("pi.generation");
    expect(cloudPrompt).toContain('always emit `service.name="pi"` and `agent.name="pi"`');
    expect(cloudPrompt).not.toContain("RecordSdk.init(");
    expect(cloudPrompt).not.toContain("obi.yaml");

    const localOrigin = "http://127.0.0.1:8090";
    const localPrompt = buildBlackboxSetupPrompt({
      agentName: "pi-local",
      framework: "pi",
      environment: "production",
      ingestionKey: "spk_pi_local",
      explorerOrigin: localOrigin,
    });
    expect(localPrompt).toContain("pi install npm:@softprobe/pi");
    expect(localPrompt).toContain(`${localOrigin}/v1/traces`);
    expect(localPrompt).toContain(`${localOrigin}/mcp`);

    expect(resolveBlackboxVerificationAgentNames("pi", "pi-coding-agent")).toEqual([
      "pi-coding-agent",
      "pi",
    ]);
    expect(resolveBlackboxVerificationAgentNames("pi", "pi")).toEqual(["pi"]);
    expect(resolveBlackboxVerificationAgentNames("pi", "Pi")).toEqual(["Pi", "pi"]);
    expect(resolveBlackboxVerificationAgentNames("pi", "PI")).toEqual(["PI", "pi"]);
    expect(resolveBlackboxVerificationAgentNames("langchain", "my-agent")).toEqual(["my-agent"]);

    const piFallback = formatBlackboxVerifyFallback(
      "pi",
      "pi",
      2,
      "Backend traces ... check browser Content-Security-Policy and RecordSdk.init.",
    );
    expect(piFallback).toContain("Pi traces are arriving");
    expect(piFallback).toContain("session_shutdown");
    expect(piFallback).not.toContain("RecordSdk.init");
    expect(formatBlackboxVerifyFallback("pi", "pi", 0, "web fallback")).toBeNull();
    expect(formatBlackboxVerifyFallback("web", "site", 1, "web fallback")).toBe("web fallback");

    const generation = { span_type: "generation", attributes: { "sp.observation.type": "generation" } };
    const tool = { span_type: "tool", attributes: { "sp.observation.type": "tool" } };
    expect(hasBlackboxSessionEvidence("pi", { spans: [generation, tool] })).toEqual({ verified: true });
    expect(hasBlackboxSessionEvidence("pi", { spans: [generation] })).toEqual({
      verified: false,
      missing: ["framework tool span"],
    });
    expect(hasBlackboxSessionEvidence("pi", { spans: [tool] })).toEqual({
      verified: false,
      missing: ["framework generation span"],
    });
    expect(hasBlackboxSessionEvidence("pi", { spans: [] })).toEqual({
      verified: false,
      missing: ["framework generation span", "framework tool span"],
    });

    const createHtml = renderToStaticMarkup(
      createElement(CreateAgentStep, {
        idPrefix: "piSetup",
        agentName: "pi-coding-agent",
        environment: "production",
        framework: "pi",
        onAgentNameChange: () => {},
        onEnvironmentChange: () => {},
        onFrameworkChange: () => {},
        nameReady: true,
        creating: false,
        createError: null,
        onCreate: () => {},
      }),
    );
    expect(createHtml).toContain("<b>Pi</b>");
    expect(createHtml).toContain("Pi CLI &amp; embedded coding agent");
    expect(createHtml).toContain("onboarding-framework full-span");

    const connectHtml = renderToStaticMarkup(
      createElement(ConnectAgentStep, {
        idPrefix: "piSetup",
        displayName: "pi-coding-agent",
        environment: "production",
        framework: "pi",
        hasIngestionKey: true,
        ingestionKey: "spk_pi_cloud_1",
        prompt: cloudPrompt,
        verifyStatus: "ready",
        verifyError: null,
        ingestionKeyError: null,
        ingestionKeyLoading: false,
        copied: false,
        onCopy: () => {},
        onVerify: () => {},
      }),
    );
    expect(connectHtml).toContain("Pi setup prompt");
    expect(connectHtml).not.toContain("SDK and OBI reference");
    expect(connectHtml).toContain(
      "Looking for Pi generation and tool spans in one Session for “pi-coding-agent” or “pi”",
    );

    const titleCasePiHtml = renderToStaticMarkup(
      createElement(ConnectAgentStep, {
        idPrefix: "piTitleCase",
        displayName: "Pi",
        environment: "production",
        framework: "pi",
        hasIngestionKey: true,
        ingestionKey: "spk_pi_cloud_1",
        prompt: cloudPrompt,
        verifyStatus: "ready",
        verifyError: null,
        ingestionKeyError: null,
        ingestionKeyLoading: false,
        copied: false,
        onCopy: () => {},
        onVerify: () => {},
      }),
    );
    expect(titleCasePiHtml).toContain(
      "Looking for Pi generation and tool spans in one Session for “Pi” or “pi”",
    );
  });

  it("probes both custom Pi agent name and lowercase 'pi' with session deduplication", async () => {
    const queriedNames: string[] = [];
    const fetchedSessionIds: string[] = [];
    const res = await probeBlackboxAgentVerification({
      framework: "pi",
      displayName: "Pi",
      searchSessions: async (name) => {
        queriedNames.push(name);
        if (name === "Pi") return [{ session_id: "sess-incomplete" }];
        return [{ session_id: "sess-incomplete" }, { session_id: "sess-valid-pi" }];
      },
      fetchSession: async (sessionId) => {
        fetchedSessionIds.push(sessionId);
        if (sessionId === "sess-valid-pi") {
          return {
            spans: [
              { span_type: "generation", attributes: { "sp.observation.type": "generation" } },
              { span_type: "tool", attributes: { "sp.observation.type": "tool" } },
            ],
          };
        }
        return { spans: [{ span_type: "generation", attributes: {} }] };
      },
    });
    expect(res).toEqual({ verified: true });
    expect(queriedNames).toEqual(["Pi", "pi"]);
    expect(fetchedSessionIds).toEqual(["sess-incomplete", "sess-valid-pi"]);
  });
});
