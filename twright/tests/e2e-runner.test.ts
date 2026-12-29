import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  act: vi.fn(),
  waitFor: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  createAgent: vi.fn(),
  page: vi.fn(),
}));
vi.mock('ai', () => ({ generateText: mocks.generateText, Output: { object: vi.fn((x) => x) } }));
vi.mock('@ai-sdk/openai', () => ({ openai: vi.fn(() => ({})) }));
vi.mock('@e2e-dev/web/engine', () => ({
  web: vi.fn(() => ({})),
  surfaceOf: vi.fn(() => ({ context: () => ({ tracing: { start: vi.fn(), stop: vi.fn() } }), page: mocks.page })),
}));
vi.mock('@e2e-dev/core', () => ({
  launch: vi.fn(async () => ({
    newSession: async () => ({ app: { open: mocks.open } }),
    secret: (name: string) => ({ name }),
    close: mocks.close,
  })),
}));
vi.mock('@e2e-dev/core/agent', () => ({ createAgent: mocks.createAgent }));

import { invocationSuffix, newE2EPlan } from '../src/e2e-lock.js';
import { preflightE2E } from '../src/e2e-preflight.js';
import { flowPlan, runE2E } from '../src/e2e-runner.js';
import { configSchema } from '../src/model.js';
import { loadWorkspace } from '../src/workspace.js';

const dirs: string[] = [];

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-e2e-adapter-'));
  dirs.push(root);
  await mkdir(path.join(root, 'flows', 'skills'), { recursive: true });
  await writeFile(
    path.join(root, 'uwright.config.yaml'),
    'version: "2"\ntarget:\n  baseUrl: https://example.test\nexecution:\n  runtime: e2e\n',
  );
  await writeFile(
    path.join(root, 'flows', 'report.flow.md'),
    '---\nname: Finance report\n---\n## Steps\n1. Open Reports.\n2. Prepare the regular finance report.\n## Expected Outcome\n- The finance report is available.\n',
  );
  await writeFile(
    path.join(root, 'flows', 'skills', 'daily-report.skill.md'),
    '---\nname: daily-report\ndescription: Prepare a daily report for a department.\ninputs:\n  - name: department\n    description: Department name\n    required: true\n---\n## Steps\n1. Open the report for `department`.\n## Postconditions\n- The report page is ready.\n',
  );
  return loadWorkspace(root);
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.page.mockReset();
  mocks.act.mockResolvedValue({ modelCalls: 1, cache: { mode: 'missed' } });
  mocks.waitFor.mockResolvedValue(undefined);
  mocks.open.mockResolvedValue(undefined);
  mocks.close.mockResolvedValue(undefined);
  mocks.createAgent.mockReturnValue({ act: mocks.act, waitFor: mocks.waitFor });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
describe('e2e runtime adapter', () => {
  it('reports a compiler error as inconclusive in the error and run report', async () => {
    const ws = await workspace();
    mocks.generateText.mockRejectedValueOnce(new Error('No schema-valid object'));
    let failure: unknown;
    try {
      await runE2E(ws, ws.flows[0]!, 'heal');
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'E2E_RUNTIME_ERROR',
      artifacts: { outcome: { verdict: 'inconclusive', cause: 'compilation' } },
    });
    expect(mocks.act).not.toHaveBeenCalled();
    expect(mocks.waitFor).not.toHaveBeenCalled();
    const runs = path.join(ws.root, '.uwright/artifacts/runs');
    const [run] = await readdir(runs);
    const viewer = await readFile(path.join(runs, run!, 'index.html'), 'utf8');
    expect(viewer).toContain('Uwright could not compile the test instructions.');
    expect(viewer).toContain('The requested checks were not completed.');
    expect(viewer).toContain('No schema-valid object');
    expect(viewer).toContain('rel="icon"');
    expect(viewer).toContain('data:image/svg+xml,');
    expect(viewer).toContain(encodeURIComponent('aria-label="Softprobe"'));
  });
  it('does not attribute a model check error to the app', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValueOnce({ output: { calls: [], checks: [] } });
    mocks.waitFor.mockRejectedValueOnce(new Error('Judge provider unavailable'));
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      artifacts: { outcome: { verdict: 'inconclusive', cause: 'check' } },
    });
  });
  it('preserves the cause when a follow-up check fails inside a step', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValueOnce({
      output: { calls: [], checks: [], afterActions: [{ step: 1, claim: 'The report is open.' }] },
    });
    mocks.waitFor.mockRejectedValueOnce(new Error('Judge provider unavailable'));
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({
      artifacts: { outcome: { verdict: 'inconclusive', cause: 'check' } },
    });
  });

  it('compares the current value after an action and leaves the saved plan intact on mismatch', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.sections.steps = [
      { text: 'Remember the heading as record.', line: 5 },
      { text: 'Switch view.', line: 6 },
      { text: 'Compare the heading with record.', line: 7 },
    ];
    flow.sections['expected outcome'] = [];
    let current = 'Record 27';
    let changeOnSwitch = false;
    const locator = { waitFor: vi.fn(), count: vi.fn().mockResolvedValue(1), textContent: vi.fn(() => current) };
    mocks.page.mockReturnValue({ getByRole: () => locator });
    mocks.generateText.mockResolvedValue({
      output: {
        calls: [],
        checks: [],
        afterActions: [],
        values: [
          { step: 1, operation: 'capture', key: 'record', source: { role: 'heading', value: 'text' } },
          { step: 3, operation: 'compare', key: 'record', source: { role: 'heading', value: 'text' } },
        ],
      },
    });
    mocks.act.mockImplementation(async () => {
      if (changeOnSwitch) current = 'Record 99';
      return { modelCalls: 1 };
    });
    expect((await runE2E(ws, flow, 'heal')).passed).toBe(true);
    const planPath = path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json');
    const plan = await readFile(planPath, 'utf8');
    expect(plan).not.toContain('Record 27');
    current = 'Record 27';
    changeOnSwitch = true;
    await expect(runE2E(ws, flow, 'heal')).rejects.toMatchObject({
      code: 'VALUE_MISMATCH',
      artifacts: { outcome: { verdict: 'failed', cause: 'value_mismatch' } },
    });
    expect(await readFile(planPath, 'utf8')).toBe(plan);
  });
  it('rejects a strict comparison before its capture', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.sections.steps = [{ text: 'Compare the heading with the saved value.', line: 5 }];
    const plan = newE2EPlan(ws, flow);
    plan.bindings['flows/report.flow.md:steps'] = {
      calls: [],
      checks: [],
      afterActions: [],
      values: [{ step: 1, operation: 'compare', key: 'record', source: { role: 'heading', value: 'text' } }],
    };
    await expect(preflightE2E(ws, flow, plan, ws.root, false)).rejects.toMatchObject({ code: 'LOCK_INVALID' });
  });
  it('does not let a nested skill read a caller capture', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.sections.steps = [
      { text: 'Remember the heading.', line: 5 },
      { text: 'Run the report skill.', line: 6 },
    ];
    const plan = newE2EPlan(ws, flow);
    plan.bindings['flows/report.flow.md:steps'] = {
      calls: [{ step: 2, skill: 'daily-report', inputs: [{ name: 'department', type: 'literal', value: 'finance' }] }],
      checks: [],
      afterActions: [],
      values: [{ step: 1, operation: 'capture', key: 'record', source: { role: 'heading', value: 'text' } }],
    };
    const suffix = invocationSuffix('flows/report.flow.md:6');
    plan.bindings[`flows/skills/daily-report.skill.md:steps${suffix}`] = {
      calls: [],
      checks: [],
      afterActions: [],
      values: [{ step: 1, operation: 'compare', key: 'record', source: { role: 'heading', value: 'text' } }],
    };
    await expect(preflightE2E(ws, flow, plan, ws.root, false)).rejects.toMatchObject({ code: 'LOCK_INVALID' });
  });
  it('keeps future steps out of action prompts while preserving guardrails', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.frontmatter.description = 'Review a daily report.';
    flow.sections.guardrails = [{ text: 'Keep the account read only.', line: 8 }];
    mocks.generateText.mockResolvedValue({ output: { calls: [], checks: [] } });
    await runE2E(ws, flow, 'heal');
    const firstPrompt = mocks.act.mock.calls[0]![0];
    expect(firstPrompt).toContain('Keep the account read only.');
    expect(firstPrompt).toContain('Review a daily report.');
    expect(firstPrompt).toContain('Open Reports.');
    expect(firstPrompt).not.toContain('Prepare the regular finance report.');
    expect(mocks.act.mock.calls[1]![0]).toContain('Open Reports.');
  });
  it('executes an action before judging its compiled follow-up assertion', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValueOnce({
      output: { calls: [], checks: [], afterActions: [{ step: 1, claim: 'The report is open.' }] },
    });
    const report = await runE2E(ws, ws.flows[0]!, 'heal');
    expect(mocks.act.mock.invocationCallOrder[0]).toBeLessThan(mocks.waitFor.mock.invocationCallOrder[0]!);
    expect(mocks.waitFor.mock.calls[0]![0]).toContain('Evaluate only this current check: The report is open.');
    expect(report.judgments).toBe(2);
    const viewer = await readFile(report.viewer, 'utf8');
    expect(viewer).toContain('Model-assisted check after action');
    expect(viewer).toContain('The report is open.');
    const plan = JSON.parse(
      await readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json'), 'utf8'),
    );
    expect(plan.assertions['flows/report.flow.md:steps:1:after']).toContain('The report is open.');
  });
  it('reports a failed follow-up check without publishing its plan', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValueOnce({
      output: { calls: [], checks: [], afterActions: [{ step: 1, claim: 'The report is open.' }] },
    });
    mocks.waitFor.mockRejectedValueOnce(new Error('Report is closed'));
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({
      code: 'STEP_FAILED',
      message: expect.stringContaining('Report is closed'),
    });
    const runs = path.join(ws.root, '.uwright/artifacts/runs');
    const [run] = await readdir(runs);
    const viewer = await readFile(path.join(runs, run!, 'index.html'), 'utf8');
    expect(viewer).toContain('The report is open.');
    expect(viewer).toContain('Report is closed');
    await expect(
      readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('requires the follow-up assertion during strict preflight', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.sections.steps = [{ text: 'Open the report and verify it is ready.', line: 5 }];
    const plan = newE2EPlan(ws, flow);
    plan.bindings['flows/report.flow.md:steps'] = {
      calls: [],
      checks: [],
      afterActions: [{ step: 1, claim: 'The report is ready.' }],
    };
    await expect(preflightE2E(ws, flow, plan, ws.root, false)).rejects.toMatchObject({
      code: 'LOCK_INCOMPLETE',
      message: expect.stringContaining('steps:1:after'),
    });
  });
  it('reuses a successful compiled skill binding and invalidates it when source changes', async () => {
    const ws = await workspace();
    mocks.generateText
      .mockResolvedValueOnce({
        output: {
          calls: [
            { step: 2, skill: 'daily-report', inputs: [{ name: 'department', type: 'literal', value: 'finance' }] },
          ],
        },
      })
      .mockResolvedValueOnce({ output: { calls: [] } });
    const first = await runE2E(ws, ws.flows[0]!, 'heal');
    expect(first.compilerCalls).toBe(2);
    const firstAction = mocks.act.mock.calls[0]![0];
    const firstCheck = mocks.waitFor.mock.calls[0]![0];
    mocks.act.mockClear();
    mocks.waitFor.mockClear();
    mocks.generateText.mockReset();
    mocks.generateText.mockRejectedValue(new Error('Compiler must not run'));
    const second = await runE2E(ws, ws.flows[0]!, 'heal');
    expect(second.compilerCalls).toBe(0);
    expect(second.skillCalls).toEqual(['daily-report']);
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.act.mock.calls[0]![0]).toBe(firstAction);
    expect(mocks.waitFor.mock.calls[0]![0]).toBe(firstCheck);
    const lock = JSON.parse(
      await readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json'), 'utf8'),
    );
    expect(lock.bindings['flows/report.flow.md:steps'].calls[0].skill).toBe('daily-report');
    await writeFile(ws.flows[0]!.path, ws.flows[0]!.source.replace('Open Reports.', 'Open the reports page.'));
    const changed = await loadWorkspace(ws.root);
    await expect(runE2E(changed, changed.flows[0]!, 'heal')).rejects.toThrow('Compiler must not run');
  });
  it('keeps repeated invocations of a skill in separate execution plans', async () => {
    const ws = await workspace();
    const flow = ws.flows[0]!;
    flow.sections.steps = [
      { text: 'Prepare the finance report.', line: 5 },
      { text: 'Prepare the sales report.', line: 6 },
    ];
    mocks.generateText
      .mockResolvedValueOnce({
        output: {
          calls: [
            { step: 1, skill: 'daily-report', inputs: [{ name: 'department', type: 'literal', value: 'finance' }] },
            { step: 2, skill: 'daily-report', inputs: [{ name: 'department', type: 'literal', value: 'sales' }] },
          ],
        },
      })
      .mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, flow, 'heal');
    const options = mocks.act.mock.calls.map((call) => call[1]);
    expect(options.map((option) => option.params.department)).toEqual(['finance', 'sales']);
    expect(options[0].cacheKey).not.toBe(options[1].cacheKey);
    const lock = JSON.parse(
      await readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json'), 'utf8'),
    );
    expect(
      Object.keys(lock.bindings).filter((key) => key.startsWith('flows/skills/daily-report.skill.md:steps@')),
    ).toHaveLength(2);
  });
  it('rejects a secret recording that no longer matches its skill input', async () => {
    const ws = await workspace(),
      flow = ws.flows[0]!;
    flow.frontmatter.secrets.push('FIRST_SECRET', 'SECOND_SECRET');
    flow.sections.steps = [{ text: 'Prepare the report.', line: 5 }];
    const plan = newE2EPlan(ws, flow),
      suffix = invocationSuffix('flows/report.flow.md:5');
    plan.bindings['flows/report.flow.md:steps'] = {
      calls: [
        { step: 1, skill: 'daily-report', inputs: [{ name: 'department', type: 'secret', value: 'FIRST_SECRET' }] },
      ],
      checks: [],
    };
    plan.bindings[`flows/skills/daily-report.skill.md:steps${suffix}`] = { calls: [], checks: [] };
    plan.actions[`flows/skills/daily-report.skill.md:steps:1${suffix}`] = {
      instruction: 'Fill the field.',
      observedActions: 1,
      recordings: [],
      secretFill: {
        kind: 'fill-secret',
        secret: 'SECOND_SECRET',
        parameter: 'department',
        target: { by: 'label', value: 'Department' },
      },
    };
    await expect(preflightE2E(ws, flow, plan, ws.root, false)).rejects.toMatchObject({
      code: 'LOCK_INVALID',
      message: expect.stringContaining('Secret parameter binding changed'),
    });
  });
  it('executes an LLM-selected skill with its inputs and postcondition', async () => {
    const ws = await workspace();
    ws.flows[0]!.sections.guardrails = [{ text: 'Do not modify the source report.', line: 9 }];
    expect(ws.config.ai.compilerModel).toBe('gpt-6-luna');
    expect(ws.config.ai.explorerModel).toBe('gpt-6-luna');
    expect(ws.config.ai.judgeModel).toBe('gpt-6-luna');
    mocks.generateText
      .mockResolvedValueOnce({
        output: {
          calls: [
            { step: 2, skill: 'daily-report', inputs: [{ name: 'department', type: 'literal', value: 'finance' }] },
          ],
        },
      })
      .mockResolvedValueOnce({ output: { calls: [] } });
    const report = await runE2E(ws, ws.flows[0]!, 'heal');
    expect(report.skillCalls).toEqual(['daily-report']);
    const skillPrompt = mocks.generateText.mock.calls[1]![0].prompt;
    expect(skillPrompt).toContain('Current skill source:');
    expect(skillPrompt).not.toContain(ws.flows[0]!.source);
    const lock = JSON.parse(
      await readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json'), 'utf8'),
    );
    const preview = flowPlan(ws, ws.flows[0]!, lock);
    expect(preview.some((item) => item.kind === 'skill' && item.text.includes('finance report'))).toBe(true);
    expect(preview.some((item) => item.parentId && item.text.includes('Open the report'))).toBe(true);
    expect(mocks.act).toHaveBeenCalledWith(
      expect.stringContaining('Perform only this current step: Open the report for {department}.'),
      expect.objectContaining({ params: { department: 'finance' } }),
    );
    expect(mocks.waitFor.mock.calls.map((call) => call[0])).toEqual([
      expect.stringContaining('Evaluate only this current check: The report page is ready.'),
      expect.stringContaining('Evaluate only this current check: The finance report is available.'),
    ]);
    expect(mocks.act.mock.calls[0]![0]).toContain('Finance report');
    expect(mocks.act.mock.calls[1]![0]).toContain('Do not modify the source report.');
    expect(report.judgments).toBe(2);
    expect(mocks.close).toHaveBeenCalledOnce();
    const page = await readFile(report.viewer, 'utf8');
    expect(page).toContain('The finance report is available.');
    expect(page).toContain('"status":"passed"');
  });
  it.each([
    { auth: 'api-key', provider: 'google.generative-ai' },
    { auth: 'adc', provider: 'google.vertex.chat' },
  ])('routes compiler, navigation, and judgment roles through Gemini $auth', async ({ auth, provider }) => {
    const ws = await workspace();
    vi.stubEnv('GOOGLE_VERTEX_PROJECT', 'test-project');
    vi.stubEnv('GOOGLE_VERTEX_LOCATION', 'global');
    ws.config.ai = configSchema.parse({ target: ws.config.target, ai: { provider: 'gemini', geminiAuth: auth } }).ai;
    mocks.generateText.mockResolvedValue({ output: { calls: [], checks: [] } });

    const report = await runE2E(ws, ws.flows[0]!, 'heal');
    const geminiModel = expect.objectContaining({ provider, modelId: 'gemini-4-hydrogen' });

    expect(report).toMatchObject({ passed: true, compilerCalls: 1, navigationModelCalls: 2, judgments: 1 });
    expect(mocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ model: geminiModel }));
    expect(mocks.createAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ model: geminiModel, judge: geminiModel }),
    );
  });
  it('runs teardown even after a failure and reports the original failure', async () => {
    const ws = await workspace();
    ws.flows[0]!.sections.teardown = [{ text: 'Clean up.', line: 9 }];
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    mocks.act.mockRejectedValueOnce(new Error('Page unavailable'));
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({
      code: 'STEP_FAILED',
      message: expect.stringContaining('Page unavailable'),
    });
    expect(mocks.act).toHaveBeenCalledWith(
      expect.stringContaining('Perform only this current step: Clean up.'),
      expect.anything(),
    );
    const runs = path.join(ws.root, '.uwright', 'artifacts', 'runs');
    const [run] = await readdir(runs);
    const page = await readFile(path.join(runs, run!, 'index.html'), 'utf8');
    expect(page).toContain('Page unavailable');
    expect(page).toContain('"status":"failed"');
  });
  it('rechecks locked outcomes and leaves the published plan unchanged on failure', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    const file = path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json');
    const before = await readFile(file, 'utf8');
    mocks.waitFor.mockRejectedValueOnce(new Error('Expected report is absent'));
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('Expected report is absent'),
    });
    expect(await readFile(file, 'utf8')).toBe(before);
  });
  it('reports a failed run when publication rejects a secret in the plan', async () => {
    const ws = await workspace(),
      flow = ws.flows[0]!;
    flow.frontmatter.secrets.push('UWRIGHT_TEST_SECRET');
    flow.sections.steps = [{ text: 'Open secret-value.', line: 5 }];
    flow.source += '\nOpen secret-value.\n';
    vi.stubEnv('UWRIGHT_TEST_SECRET', 'secret-value');
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    try {
      await expect(runE2E(ws, flow, 'heal')).rejects.toMatchObject({ code: 'SECRET_IN_LOCK' });
      const runs = path.join(ws.root, '.uwright/artifacts/runs');
      const [run] = await readdir(runs);
      const report = await readFile(path.join(runs, run!, 'index.html'), 'utf8');
      expect(report).toContain('Lock publication failed');
      expect(report).toContain('"status":"failed"');
      expect(report).not.toContain('secret-value');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('reports teardown failures without failing an otherwise successful flow', async () => {
    const ws = await workspace();
    ws.flows[0]!.sections.teardown = [{ text: 'Clean up.', line: 9 }];
    mocks.generateText.mockResolvedValue({ output: { calls: [], checks: [] } });
    mocks.act
      .mockResolvedValueOnce({ modelCalls: 1 })
      .mockResolvedValueOnce({ modelCalls: 1 })
      .mockRejectedValueOnce(new Error('cleanup unavailable'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await runE2E(ws, ws.flows[0]!, 'heal');
      expect(result).toMatchObject({ passed: true });
      expect(stderr).not.toHaveBeenCalled();
      const log = await readFile(result.logFile, 'utf8');
      expect(log).toContain('Teardown failed: flows/report.flow.md:9 Clean up.: cleanup unavailable');
    } finally {
      stderr.mockRestore();
    }
  });
  it('rejects strict replay without a compiled plan', async () => {
    const ws = await workspace();
    await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({ code: 'LOCK_MISSING_IN_STRICT_MODE' });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.act).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
  });
  it('rejects strict replay of an unrecorded step without exploring it', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    mocks.act.mockClear();
    mocks.generateText.mockClear();
    await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({ code: 'LOCK_INCOMPLETE' });
    expect(mocks.act).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
  });
  it('detects a missing later recording before opening the application', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    const directory = path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings');
    const file = path.join(directory, 'plan.json');
    const plan = JSON.parse(await readFile(file, 'utf8'));
    const key = 'flows/report.flow.md:steps:1',
      name = 'a'.repeat(64) + '.json';
    plan.actions[key].recordings = [name];
    await writeFile(file, JSON.stringify(plan));
    await writeFile(
      path.join(directory, name),
      JSON.stringify({
        schemaVersion: 'trace-1',
        createdAt: '2026-01-01T00:00:00Z',
        payload: {
          actions: [{ name: 'back', summary: 'Go back' }],
          executor: { name: 'test' },
          summary: 'Back',
          startPath: '/',
          recordedFor: { testId: `core:${key}`, targetId: 'web', instructionDigest: 'a'.repeat(64) },
        },
      }),
    );
    mocks.act.mockClear();
    mocks.open.mockClear();
    await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({ code: 'LOCK_INCOMPLETE' });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.act).not.toHaveBeenCalled();
  });
  it('rejects a model action before it can run during strict replay', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    const directory = path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings');
    const file = path.join(directory, 'plan.json');
    const plan = JSON.parse(await readFile(file, 'utf8'));
    for (const [index, key] of Object.keys(plan.actions).entries()) {
      const name = String(index + 1).repeat(64) + '.json';
      plan.actions[key].recordings = [name];
      await writeFile(
        path.join(directory, name),
        JSON.stringify({
          schemaVersion: 'trace-1',
          createdAt: '2026-01-01T00:00:00Z',
          payload: {
            actions: [{ name: 'back', summary: 'Go back' }],
            executor: { name: 'test' },
            summary: 'Back',
            startPath: '/',
            recordedFor: { testId: `core:${key}`, targetId: 'web', instructionDigest: 'a'.repeat(64) },
          },
        }),
      );
    }
    await writeFile(file, JSON.stringify(plan));
    let performed = false;
    mocks.act.mockImplementationOnce(async (_instruction, options) => {
      await options.onBeforeAction({ source: 'model', index: 1 });
      performed = true;
      return { modelCalls: 1, actions: 1 };
    });
    await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({ code: 'LOCK_REPLAY_MISS' });
    expect(performed).toBe(false);
  });
  it('rejects a truncated recording before opening the application', async () => {
    const ws = await workspace();
    mocks.generateText.mockResolvedValue({ output: { calls: [] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    const directory = path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings');
    const file = path.join(directory, 'plan.json');
    const plan = JSON.parse(await readFile(file, 'utf8'));
    const key = Object.keys(plan.actions)[0]!,
      name = 'a'.repeat(64) + '.json';
    plan.actions[key].recordings = [name];
    await writeFile(file, JSON.stringify(plan));
    await writeFile(
      path.join(directory, name),
      JSON.stringify({
        schemaVersion: 'trace-1',
        createdAt: '2026-01-01T00:00:00Z',
        payload: {
          actions: [{ name: 'back', summary: 'Go back' }],
          executor: { name: 'test' },
          summary: 'Back',
          startPath: '/',
          truncated: true,
          recordedFor: { testId: `core:${key}`, targetId: 'web', instructionDigest: 'a'.repeat(64) },
        },
      }),
    );
    mocks.open.mockClear();
    await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({ code: 'LOCK_INCOMPLETE' });
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it('passes available secret references and completed steps as context without exposing the secret value', async () => {
    const ws = await workspace();
    ws.flows[0]!.frontmatter.secrets.push('UWRIGHT_TEST_SECRET');
    vi.stubEnv('UWRIGHT_TEST_SECRET', 'test-secret-value');
    mocks.generateText.mockResolvedValue({ output: { calls: [], checks: [] } });
    try {
      await runE2E(ws, ws.flows[0]!, 'heal');
      const [instruction, options] = mocks.act.mock.calls[1]!;
      expect(instruction).toContain('Successfully completed steps so far:');
      expect(instruction).toContain('Open Reports.');
      expect(instruction).not.toContain('test-secret-value');
      expect(options.params.UWRIGHT_TEST_SECRET).toEqual({ name: 'UWRIGHT_TEST_SECRET' });
      expect(JSON.stringify(mocks.generateText.mock.calls)).not.toContain('test-secret-value');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('checks assertions between actions without requiring an unrelated skill secret', async () => {
    const ws = await workspace();
    ws.skills[0]!.frontmatter.secrets.push('UNRELATED_MISSING_SECRET');
    ws.flows[0]!.sections.steps = [
      { text: 'Open Reports.', line: 5 },
      { text: 'Verify that Reports is visible.', line: 6 },
      { text: 'Open details.', line: 7 },
    ];
    mocks.generateText.mockResolvedValue({ output: { calls: [], checks: [2] } });
    await runE2E(ws, ws.flows[0]!, 'heal');
    expect(mocks.waitFor.mock.calls[0]![0]).toContain(
      'Evaluate only this current check: Verify that Reports is visible.',
    );
    expect(mocks.act.mock.invocationCallOrder[0]).toBeLessThan(mocks.waitFor.mock.invocationCallOrder[0]!);
    expect(mocks.waitFor.mock.invocationCallOrder[0]).toBeLessThan(mocks.act.mock.invocationCallOrder[1]!);
  });
  it('rejects a model-selected call to the skill currently executing', async () => {
    const ws = await workspace();
    const binding = {
      step: 1,
      skill: 'daily-report',
      inputs: [{ name: 'department', type: 'literal', value: 'finance' }],
    };
    mocks.generateText
      .mockResolvedValue({ output: { calls: [binding] } })
      .mockResolvedValueOnce({ output: { calls: [{ ...binding, step: 2 }] } });
    await expect(runE2E(ws, ws.flows[0]!, 'heal')).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' });
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('corrects an out-of-range model check before saving the compiled section', async () => {
    const ws = await workspace();
    mocks.generateText
      .mockResolvedValueOnce({ output: { calls: [], checks: [9] } })
      .mockResolvedValueOnce({ output: { calls: [], checks: [] } });
    const result = await runE2E(ws, ws.flows[0]!, 'heal');
    expect(result.compilerCalls).toBe(2);
    expect(mocks.generateText.mock.calls[1]![0].prompt).toContain('this section has 2 steps');
    const plan = JSON.parse(
      await readFile(path.join(ws.root, '.uwright/lock/e2e/report.flow.md.recordings/plan.json'), 'utf8'),
    );
    expect(plan.bindings['flows/report.flow.md:steps'].checks).toEqual([]);
  });
});
