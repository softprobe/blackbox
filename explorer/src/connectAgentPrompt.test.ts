import { describe, expect, it } from "vitest";
import {
  AGENT_QA_OPENCODE_DOCS_URL,
  AGENT_QA_LANGCHAIN_DOCS_URL,
  EXPLORER_THELAKE_BASE_URL,
  OPENCODE_CONFIG_DOCS_URL,
  OPENCODE_PLUGINS_DOCS_URL,
  buildOpenCodeInstallPrompt,
  buildLangChainInstallPrompt,
} from "./connectAgentPrompt";

describe("buildOpenCodeInstallPrompt", () => {
  it("includes the Ingestion Key, gateway base URL, plugin JSON, and docs URLs", () => {
    const ingestionKey = "spk_testkey_abcdefghijklmnopqrstuv";
    const prompt = buildOpenCodeInstallPrompt({
      environment: "Production",
      ingestionKey,
    });

    expect(prompt).toContain(
      "Install Softprobe Blackbox for OpenCode (npm plugin; OpenCode installs it via Bun on restart).",
    );
    expect(prompt).toContain(
      "Do the numbered steps below directly. Fetch docs, unpack packages, or inspect binaries only when stuck.",
    );
    expect(prompt).toContain(OPENCODE_CONFIG_DOCS_URL);
    expect(prompt).toContain(OPENCODE_PLUGINS_DOCS_URL);
    expect(prompt).toContain(AGENT_QA_OPENCODE_DOCS_URL);
    expect(prompt).toContain("./opencode.json or ./opencode.jsonc");
    expect(prompt).toContain(
      "~/.config/opencode/opencode.json or opencode.jsonc",
    );
    expect(prompt).toContain(
      "If both .json and .jsonc exist, edit the one that already has your settings",
    );
    expect(prompt).toContain('"experimental": { "openTelemetry": true }');
    expect(prompt).toContain('"plugin": ["@softprobe/opencode-plugin@latest"]');
    expect(prompt).toContain(
      "Write Softprobe credentials (separate Softprobe file, not OpenCode schema)",
    );
    expect(prompt).toContain(
      "~/.config/opencode/opencode-softprobe.json exactly as given",
    );
    expect(prompt).toContain(ingestionKey);
    expect(prompt).toContain(EXPLORER_THELAKE_BASE_URL);
    expect(prompt).toContain(`${EXPLORER_THELAKE_BASE_URL}/v1/traces`);
    expect(prompt).toContain('"environment":"production"');
    expect(prompt).not.toContain("agentName");
    expect(prompt).not.toContain("sp.agent.name");
    expect(prompt).toContain(
      "Run a headless OpenCode quick chat so a session is traced:",
    );
    expect(prompt).toContain('opencode run "What is 1+2?"');
    expect(prompt).toContain(
      "Do not restart OpenCode yourself — the user will restart after you finish.",
    );
    expect(prompt).not.toContain("Restart OpenCode, then run one real chat turn");
    expect(prompt).toContain(
      "Only edit config files as above; do not change agent prompts or tool schemas.",
    );
  });

  it("defaults blank environment to production", () => {
    const prompt = buildOpenCodeInstallPrompt({
      environment: "  ",
      ingestionKey: "spk_testkey_abcdefghijklmnopqrstuv",
    });
    expect(prompt).toContain('"environment":"production"');
  });

  it("normalizes Production / Staging labels to lowercase", () => {
    const prompt = buildOpenCodeInstallPrompt({
      environment: "Production",
      ingestionKey: "spk_testkey_abcdefghijklmnopqrstuv",
    });
    expect(prompt).toContain('"environment":"production"');
    expect(prompt).not.toContain('"environment":"Production"');
  });
});

describe("buildLangChainInstallPrompt", () => {
  it("includes env exports, auto-instrument import, and app thread_id guidance", () => {
    const ingestionKey = "spk_testkey_abcdefghijklmnopqrstuv";
    const prompt = buildLangChainInstallPrompt({
      environment: "Staging",
      ingestionKey,
    });
    expect(prompt).toContain("Cursor");
    expect(prompt).toContain("Codex");
    expect(prompt).toContain("Claude Code");
    expect(prompt).toContain(AGENT_QA_LANGCHAIN_DOCS_URL);
    expect(prompt).toContain("pip install 'softprobe[langchain]'");
    expect(prompt).toContain(`export INGESTION_KEY='${ingestionKey}'`);
    expect(prompt).toContain(`export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='${EXPLORER_THELAKE_BASE_URL}/v1/traces'`);
    expect(prompt).toContain("export OTEL_EXPORTER_OTLP_TRACES_HEADERS='Authorization=Bearer ${INGESTION_KEY}'");
    expect(prompt).toContain("export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL='http/protobuf'");
    expect(prompt).toContain("export OTEL_RESOURCE_ATTRIBUTES='deployment.environment.name=staging'");
    expect(prompt).not.toContain("export SOFTPROBE_BASE_URL");
    expect(prompt).toContain("export SOFTPROBE_ENVIRONMENT='staging'");
    expect(prompt).toContain("import softprobe.langchain");
    expect(prompt).toContain("Do not add Softprobe to callbacks");
    expect(prompt).not.toContain("SoftprobeClient.from_env()");
    expect(prompt).not.toContain("crypto.randomUUID");
  });

  it("emits TypeScript steps when language is typescript", () => {
    const prompt = buildLangChainInstallPrompt({
      environment: "production",
      ingestionKey: "spk_ts",
      language: "typescript",
    });
    expect(prompt).toContain("pnpm add @softprobe/langchain @softprobe/tracing");
    expect(prompt).toContain('import "@softprobe/langchain"');
    expect(prompt).toContain("Do not add Softprobe to callbacks");
    expect(prompt).not.toContain("resolveSoftprobeConfigFromEnv");
    expect(prompt).not.toContain("crypto.randomUUID");
  });
});
