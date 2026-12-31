import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';
import { validatePlan } from './agent-plan.js';
import type { ReviewObservation, ReviewQuestion } from './qa-assessment.js';
import { digest } from './qa-hosting.js';
import type { Invoke } from './regression-execution.js';
import type { StoredCase } from './regression-store.js';
import { safe } from './review-evidence.js';
import { loadWorkspace } from './workspace.js';

// Reuse Twright's compiler and review validation without importing any case
// modules in the controller. The only executable copy lives in the observer.
async function checked(item: StoredCase) {
  const root = await mkdtemp(join(tmpdir(), 'twright-approved-'));
  try {
    const { files } = item;
    for (const [name, data] of Object.entries(files)) {
      if (name.includes('\\') || name.split('/').some((s) => !s || ['.', '..', 'node_modules'].includes(s)))
        throw Error('Invalid test path');
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    }
    const stem = item.id.slice('flow:'.length);
    const flow = 'twright/flows/' + stem + '.flow.md';
    const planFile = 'twright/plans/' + stem + '/playwright.plan.json';
    if (!files['twright/reviews/' + stem + '.json']) throw Error('Missing review');
    const config = files['twright/config.yaml'] ?? files['twright.config.yaml'];
    if (!config || !['twright/flows', './twright/flows'].includes(parse(config).flowsDir ?? 'twright/flows'))
      throw Error('Unsupported workspace');
    const ws = await loadWorkspace(root);
    const plan = await validatePlan(ws, planFile);
    const { target, execution } = ws.config;
    const base = new URL(target.baseUrl);
    if (
      plan.flow !== flow ||
      plan.driver !== 'playwright' ||
      plan.injection ||
      plan.verifierHash ||
      target.browser !== 'chromium' ||
      !target.headless ||
      !['localhost', '127.0.0.1'].includes(base.hostname) ||
      base.protocol !== 'http:' ||
      !base.port ||
      base.username ||
      base.password ||
      plan.items.some((i) => i.kind === 'check' && (!i.assertion || !('visible' in i.assertion)))
    )
      throw Error('Unsupported plan');
    if (!JSON.parse(files['package.json'] ?? '{}').scripts?.start) throw Error('Missing app command');
    const bundle = JSON.stringify({
      files,
      planFile,
      version: item.version,
      viewport: target.viewport,
      timeout: execution.defaultTimeoutMs,
      basePath: base.pathname + base.search,
    });
    return { plan, input: { runtime: 'node', revision: 'head', start: 'npm start', port: Number(base.port), bundle } };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const itemResult = z.strictObject({
  id: z.string(),
  evidence: z.string().min(1).max(350),
  labels: z.array(z.string().max(2048)).max(64).optional(),
});
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

export async function observeFlow(
  item: StoredCase,
  q: ReviewQuestion,
  head: string,
  invoke: Invoke,
): Promise<Exclude<ReviewObservation, { method: 'source' }>> {
  const { plan, input } = await checked(item);
  const record = await invoke('twright', input);
  if (
    !record.runId ||
    record.method !== 'twright' ||
    record.sha !== head ||
    !isDeepStrictEqual(record.input, input) ||
    record.output.version !== item.version
  )
    throw Error('Unverified test identity');
  const results = z.array(itemResult).length(plan.items.length).parse(record.output.items);
  const checks: { expected: string; actual: string; failed: boolean; step?: number }[] = [];
  item.logs = [];
  for (const [index, action] of plan.items.entries()) {
    const result = results[index]!;
    if (result.id !== action.id) throw Error('Unexpected item');
    item.logs.push(action.id + ' · ' + result.evidence);
    if (action.kind !== 'check') continue;
    if (!result.labels || !action.assertion || !('visible' in action.assertion)) throw Error('Missing observation');
    const expected = normalize(action.assertion.visible);
    const labels = result.labels.map(normalize);
    const failed = !labels.includes(expected);
    const actual = failed ? labels.join(' | ') || 'No matching visible text' : expected;
    checks.push({ expected, actual, failed, step: action.proof?.afterStep });
    item.logs.push('Expected ' + expected + ' · Observed ' + actual);
  }
  const failed = checks.find((c) => c.failed);
  const check = failed ?? checks[0];
  if (!check) throw Error('No independent assertion');
  q.expected = 'Expected visible ' + safe(check.expected);
  const steps = plan.items.filter((i) => i.section === 'steps');
  item.steps = steps.map((i) => ({ line: i.line, status: i.index === failed?.step ? 'failed' : 'passed' }));
  return {
    id: q.id,
    question: q.id,
    revision: head,
    method: 'test',
    environment: 'Playwright / Chromium',
    inputs: digest(JSON.stringify([input.start, input.port, item.version])),
    assertion: digest(JSON.stringify(plan.items.map((i) => i.assertion))),
    executor: 'Actions ' + record.runId,
    actions: steps.map((i) => safe(i.text)),
    evidence: record.id,
    actual: safe(check.actual),
    verdict: failed ? 'failed' : 'passed',
  };
}
