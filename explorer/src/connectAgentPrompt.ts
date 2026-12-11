export const AGENT_QA_OPENCODE_DOCS_URL =
  "https://docs.softprobe.ai/en/blackbox/opencode";

export const AGENT_QA_LANGCHAIN_DOCS_URL =
  "https://docs.softprobe.ai/en/blackbox/langchain";

/** Official OpenCode docs for config + npm plugins. */
export const OPENCODE_CONFIG_DOCS_URL = "https://opencode.ai/docs/config/";
export const OPENCODE_PLUGINS_DOCS_URL = "https://opencode.ai/docs/plugins/";

/** Public ingest base — Explorer Worker gateway (not thelake directly). */
export const EXPLORER_THELAKE_BASE_URL = "https://explorer.softprobe.ai/api/thelake";

export type AgentFramework = "opencode" | "langchain";

export type OpenCodeInstallPromptOpts = {
  environment: string;
  /** Ingestion Key (`spk_…`). Required for a working prompt. Agent identity is bound to this key. */
  ingestionKey: string;
  /** Defaults to production Explorer thelake proxy. */
  baseUrl?: string;
};

export type LangChainInstallPromptOpts = OpenCodeInstallPromptOpts & {
  /** Default python — TypeScript uses @softprobe/langchain. */
  language?: "python" | "typescript";
};

/** Normalize UI / free-text environment labels to Softprobe credential casing. */
export function normalizeSoftprobeEnvironment(value: string): string {
  const raw = value.trim();
  if (!raw) return "production";
  const lower = raw.toLowerCase();
  if (lower === "production" || lower === "staging" || lower === "development") {
    return lower;
  }
  return lower;
}

function credentialBlock(opts: {
  ingestionKey: string;
  baseUrl: string;
  environment: string;
}): { json: string; envExports: string } {
  const ingestionKey = opts.ingestionKey.trim();
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const environment = opts.environment;
  const json = JSON.stringify({
    ingestionKey: ingestionKey,
    otlp: {
      tracesEndpoint: `${baseUrl}/v1/traces`,
      protocol: "http/protobuf",
    },
    resourceAttributes: { "deployment.environment.name": environment },
    environment,
  });
  const envExports = [
    `export INGESTION_KEY='${ingestionKey}'`,
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='${baseUrl}/v1/traces'`,
    "export OTEL_EXPORTER_OTLP_TRACES_HEADERS='Authorization=Bearer ${INGESTION_KEY}'",
    "export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL='http/protobuf'",
    `export OTEL_RESOURCE_ATTRIBUTES='deployment.environment.name=${environment}'`,
    `export SOFTPROBE_ENVIRONMENT='${environment}'`,
  ].join("\n");
  return { json, envExports };
}

/** Short prompt users paste into an OpenCode chat to install Softprobe Blackbox. */
export function buildOpenCodeInstallPrompt(
  opts: OpenCodeInstallPromptOpts,
): string {
  const environment = normalizeSoftprobeEnvironment(opts.environment);
  const ingestionKey = opts.ingestionKey.trim();
  const baseUrl = (opts.baseUrl ?? EXPLORER_THELAKE_BASE_URL).replace(/\/$/, "");
  const { json: creds } = credentialBlock({ ingestionKey, baseUrl, environment });

  return [
    "Install Softprobe Blackbox for OpenCode (npm plugin; OpenCode installs it via Bun on restart).",
    "Do the numbered steps below directly. Fetch docs, unpack packages, or inspect binaries only when stuck.",
    `Reference if needed — OpenCode: ${OPENCODE_CONFIG_DOCS_URL} ${OPENCODE_PLUGINS_DOCS_URL}; Softprobe: ${AGENT_QA_OPENCODE_DOCS_URL}`,
    "",
    "1. Merge into the existing OpenCode config file (JSON or JSONC).",
    "   Prefer project ./opencode.json or ./opencode.jsonc if present;",
    "   otherwise ~/.config/opencode/opencode.json or opencode.jsonc.",
    "   If both .json and .jsonc exist, edit the one that already has your settings (usually .jsonc).",
    "   OpenCode merges configs; keep existing keys and append the plugin if plugin already exists:",
    "{",
    '  "experimental": { "openTelemetry": true },',
    '  "plugin": ["@softprobe/opencode-plugin@latest"]',
    "}",
    "",
    "2. Write Softprobe credentials (separate Softprobe file, not OpenCode schema) to",
    "~/.config/opencode/opencode-softprobe.json exactly as given (do not reverse-engineer the plugin):",
    creds,
    "",
    "3. Run a headless OpenCode quick chat so a session is traced:",
    '   opencode run "What is 1+2?"',
    "",
    "Only edit config files as above; do not change agent prompts or tool schemas.",
    "Do not restart OpenCode yourself — the user will restart after you finish.",
  ].join("\n");
}

/**
 * Prompt users paste into Cursor / Codex / Claude Code to wire Softprobe
 * LangChain capture into an existing agent (docs-faithful, minimal steps).
 */
export function buildLangChainInstallPrompt(
  opts: LangChainInstallPromptOpts,
): string {
  const environment = normalizeSoftprobeEnvironment(opts.environment);
  const ingestionKey = opts.ingestionKey.trim();
  const baseUrl = (opts.baseUrl ?? EXPLORER_THELAKE_BASE_URL).replace(/\/$/, "");
  const language = opts.language ?? "python";
  const { envExports } = credentialBlock({ ingestionKey, baseUrl, environment });

  if (language === "typescript") {
    return [
      "Add Softprobe Blackbox capture to this LangChain / LangGraph TypeScript agent.",
      "You are a coding agent (Cursor, Codex, or Claude Code). Do the numbered steps directly.",
      "Do not refactor agent architecture, prompts, or tools.",
      "Reuse the app's existing thread_id / chat id / user_id — do not invent Softprobe session UUIDs.",
      "Do not replace existing callbacks; Softprobe auto-instruments without editing callbacks.",
      `Docs: ${AGENT_QA_LANGCHAIN_DOCS_URL}`,
      "",
      "1. Install packages:",
      "   pnpm add @softprobe/langchain @softprobe/tracing",
      "",
      "2. Export Softprobe credentials in the shell (or .env loaded by the app):",
      envExports,
      "",
      "3. At process startup (before the agent runs), enable Softprobe once:",
      '   import "@softprobe/langchain";',
      "   // or: import { instrument } from \"@softprobe/langchain\"; instrument();",
      "   Keep the app's configurable.thread_id / user_id as-is. Do not add Softprobe to callbacks.",
      "",
      "4. Run one real agent turn that uses a tool so Softprobe receives generation + tool spans.",
      "",
      "Stop when Softprobe is wired and one turn has been run successfully.",
    ].join("\n");
  }

  return [
    "Add Softprobe Blackbox capture to this LangChain / LangGraph Python agent.",
    "You are a coding agent (Cursor, Codex, or Claude Code). Do the numbered steps directly.",
    "Do not refactor agent architecture, prompts, or tools.",
    "Reuse the app's existing thread_id / chat id / user_id — do not invent Softprobe session UUIDs.",
    "Do not replace existing callbacks; Softprobe auto-instruments without editing callbacks.",
    `Docs: ${AGENT_QA_LANGCHAIN_DOCS_URL}`,
    "",
    "1. Install:",
    "   pip install 'softprobe[langchain]'",
    "",
    "2. Export Softprobe credentials in the shell (or .env loaded by the app):",
    envExports,
    "",
    "3. At process startup (before the agent runs), enable Softprobe once:",
    "   import softprobe.langchain",
    "   # or: from softprobe.langchain import instrument; instrument()",
    "   Keep the app's configurable thread_id / user_id as-is. Do not add Softprobe to callbacks.",
    "",
    "4. Run one real agent turn that uses a tool so Softprobe receives generation + tool spans.",
    "",
    "Stop when Softprobe is wired and one turn has been run successfully.",
  ].join("\n");
}

export function buildInstallPrompt(
  framework: AgentFramework,
  opts: LangChainInstallPromptOpts,
): string {
  if (framework === "langchain") return buildLangChainInstallPrompt(opts);
  return buildOpenCodeInstallPrompt(opts);
}

export function frameworkLabel(framework: AgentFramework): string {
  return framework === "langchain" ? "LangChain" : "OpenCode";
}
