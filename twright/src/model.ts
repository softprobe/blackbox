import { z } from 'zod';

export const secretKey = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const aiConfigSchema = z
  .object({
    provider: z.enum(['openai', 'gemini']).default('openai'),
    geminiAuth: z.enum(['api-key', 'adc']).default('api-key'),
    defaultModel: z.string().optional(),
    compilerModel: z.string().optional(),
    explorerModel: z.string().optional(),
    judgeModel: z.string().optional(),
    maxStepsPerExplore: z.number().int().positive().default(8),
    maxModelCallsPerFlow: z.number().int().positive().default(30),
  })
  .default({ provider: 'openai', geminiAuth: 'api-key', maxStepsPerExplore: 8, maxModelCallsPerFlow: 30 })
  .transform((ai) => {
    const defaultModel = ai.defaultModel ?? (ai.provider === 'gemini' ? 'gemini-4-hydrogen' : 'gpt-6-luna');
    return {
      ...ai,
      defaultModel,
      compilerModel: ai.compilerModel ?? defaultModel,
      explorerModel: ai.explorerModel ?? defaultModel,
      judgeModel: ai.judgeModel ?? defaultModel,
    };
  });

export const configSchema = z.object({
  version: z.coerce.string().default('2'),
  flowsDir: z.string().default('./flows'),
  lockDir: z.string().default('./.twright/lock'),
  artifactsDir: z.string().default('./.twright/artifacts'),
  target: z.object({
    platform: z.literal('web').default('web'),
    baseUrl: z.string().url(),
    browser: z.enum(['chromium', 'firefox', 'webkit']).default('chromium'),
    headless: z.boolean().default(true),
    viewport: z.object({ width: z.number(), height: z.number() }).default({ width: 1280, height: 800 }),
  }),
  ai: aiConfigSchema,
  execution: z
    .object({
      runtime: z.enum(['legacy', 'e2e']).default('e2e'),
      mode: z.enum(['strict', 'heal', 'record', 'off']).default('heal'),
      defaultTimeoutMs: z.number().positive().default(5000),
    })
    .default({ runtime: 'e2e', mode: 'heal', defaultTimeoutMs: 5000 }),
});
export type Config = z.infer<typeof configSchema>;
export const frontmatterSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  secrets: z.array(secretKey).default([]),
  inputs: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        required: z.boolean().default(false),
        default: z.string().optional(),
      }),
    )
    .default([]),
  tags: z.array(z.string()).default([]),
  timeout_sec: z.number().positive().default(120),
});
export type Frontmatter = z.infer<typeof frontmatterSchema>;
export type Item = { text: string; line: number };
export type Document = { path: string; source: string; frontmatter: Frontmatter; sections: Record<string, Item[]> };
export type RunOutcome = {
  verdict: 'failed' | 'inconclusive';
  cause: 'compilation' | 'check' | 'execution' | 'value_mismatch' | 'cleanup';
  summary: string;
  guidance: string;
};
export type RunArtifacts = {
  outcome?: RunOutcome;
  logFile?: string;
  reportFile?: string;
  traceFile?: string;
  stats?: { modelCalls?: number; compilerCalls?: number; navigationModelCalls?: number; judgments?: number };
};
export const projectDirs = ['twright', 'uwright'] as const;
export type Workspace = {
  projectDir: (typeof projectDirs)[number];
  root: string;
  config: Config;
  flows: Document[];
  skills: Document[];
  contexts: Document[];
};
export class FlowError extends Error {
  artifacts?: RunArtifacts;
  constructor(
    public code: string,
    message: string,
    public exitCode = 2,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const locatorSchema = z.object({
  role: z.string(),
  name: z.string(),
  testId: z.string().optional(),
  parentContext: z.string().optional(),
  nth: z.number().int().nonnegative().optional(),
});
export const valueSchema = z.union([
  z.object({ type: z.literal('literal'), value: z.string() }),
  z.object({ type: z.literal('secret'), envKey: secretKey }),
  z.object({
    type: z.literal('generator'),
    fn: z.enum(['unique_email', 'unique_uuid', 'unique_string', 'unique_phone', 'today_yyyy_mm_dd', 'timestamp_iso']),
  }),
  z.object({ type: z.literal('skill_input'), inputName: z.string() }),
  z.object({ type: z.literal('asset_path'), filename: z.string() }),
]);
export const actionSchema = z.union([
  z.object({ kind: z.literal('open'), url: z.string() }),
  z.object({ kind: z.literal('click'), locator: locatorSchema }),
  z.object({ kind: z.literal('fill'), locator: locatorSchema, valueSource: valueSchema }),
  z.object({ kind: z.literal('select'), locator: locatorSchema, valueSource: valueSchema }),
  z.object({ kind: z.literal('upload_file'), locator: locatorSchema, valueSource: valueSchema }),
  z.object({ kind: z.literal('press'), key: z.string() }),
  z.object({ kind: z.literal('scroll'), direction: z.enum(['up', 'down']), amount: z.number() }),
]);
export const assertionSchema = z.union([
  z.object({ kind: z.literal('url_contains'), value: z.string() }),
  z.object({ kind: z.literal('visible_text'), value: z.string() }),
  z.object({ kind: z.literal('not_visible_text'), value: z.string() }),
  z.object({
    kind: z.literal('locator_state'),
    locator: locatorSchema,
    state: z.enum(['visible', 'hidden', 'enabled', 'disabled', 'checked', 'visible_and_enabled']),
  }),
  z.object({ kind: z.literal('visual_judge_fallback'), claim: z.string() }),
]);
export type Action = z.infer<typeof actionSchema>;
export type Assertion = z.infer<typeof assertionSchema>;
export type Locator = z.infer<typeof locatorSchema>;
export type ValueSource = z.infer<typeof valueSchema>;
export const stepSchema = z.union([
  z.object({ kind: z.literal('actions'), text: z.string(), actions: z.array(actionSchema) }),
  z.object({ kind: z.literal('skill'), text: z.string(), name: z.string(), inputs: z.record(z.string(), valueSchema) }),
  z.object({ kind: z.literal('visual'), text: z.string(), claim: z.string() }),
]);
export type LockedStep = z.infer<typeof stepSchema>;
export const lockSchema = z.object({
  version: z.literal(1),
  source: z.string(),
  sourceHash: z.string(),
  contextHash: z.string(),
  steps: z.array(stepSchema),
  setup: z.array(stepSchema),
  teardown: z.array(stepSchema),
  outcomes: z.array(assertionSchema),
});
export type Lock = z.infer<typeof lockSchema>;
