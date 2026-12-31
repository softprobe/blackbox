import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { execute, type Probe, profile } from './github-qa.js';
import type { InvestigationObservation } from './investigation.js';
import type { ReviewObservation } from './qa-assessment.js';
import { dashboardData } from './qa-dashboard.js';
import { digest } from './qa-hosting.js';
import type { Execution } from './qa-suite.js';
import { nativeFile, type Plan, prefix } from './regression-manifest.js';
import type { StoredCase } from './regression-store.js';
import { evaluate } from './review-evidence.js';

export type Invoke = (
  tool: 'http' | 'browser' | 'command' | 'twright',
  input: Record<string, unknown>,
) => Promise<InvestigationObservation>;
export type Target = { head: string; repository: string };
type Result = Exclude<ReviewObservation, { method: 'source' }>;

export async function observeCheck(item: StoredCase, plan: Plan, head: string, question: string, invoke: Invoke) {
  let native: InvestigationObservation | undefined;
  if (plan.native) {
    const file = nativeFile(plan.native);
    const path = prefix(item.id) + file;
    const source = item.files[path]!;
    const command = (plan.native === 'node' ? 'node --test --test-reporter=tap ' : 'python -m unittest ') + path;
    // Only the isolated worker receives untrusted source. The path is validated by prefix.
    const request = {
      runtime: plan.native,
      revision: 'head',
      command:
        'mkdir -p ' +
        prefix(item.id) +
        ' && printf %s ' +
        Buffer.from(source).toString('base64') +
        ' | base64 -d > ' +
        path +
        ' && ' +
        command,
    };
    native = await invoke('command', request);
    if (
      !native.runId ||
      native.method !== 'command' ||
      native.sha !== head ||
      !isDeepStrictEqual(native.input, request)
    )
      throw Error('No native execution');
    const output = String(native.output.text);
    item.logs = ['Native process exited ' + native.output.exit, output];
    const passed = native.output.exit === 0;
    if (plan.native === 'node') {
      if (
        !/^# tests [1-9]\d*$/m.test(output) ||
        !/^# skipped 0$/m.test(output) ||
        !/^# cancelled 0$/m.test(output) ||
        !(passed ? /^# pass [1-9]\d*$/m.test(output) : output.includes('ERR_ASSERTION'))
      )
        throw Error('Unconfirmed test execution');
    } else if (
      !/^Ran [1-9]\d* tests? in /m.test(output) ||
      !(passed ? /^OK$/m.test(output) : /^AssertionError/m.test(output))
    )
      throw Error('Unconfirmed test execution');
  }
  const input = { ...plan.input, revision: 'head' };
  const record = await invoke(plan.method, input);
  if (record.sha !== head || record.method !== plan.method || !isDeepStrictEqual(record.input, input))
    throw Error('Unverified observation');
  const observation = evaluate(
    record,
    {
      title: plan.title,
      impact: plan.title,
      next: plan.rule,
      source: 'reviewed',
      rule: plan.rule,
      severity: 'medium',
      check: { ...plan.check, evidence: record.id },
    },
    question,
  );
  if (observation.method === 'source') throw Error('Unverified method');
  if (native) {
    // A failing test process alone is not sufficient to claim a product defect.
    if (native.output.exit !== (observation.verdict === 'passed' ? 0 : 1)) throw Error('Native result did not agree');
    observation.method = 'native';
    observation.executor = 'Actions ' + native.runId + ' with observation ' + record.runId;
  } else item.logs = ['Observed ' + observation.actual];
  return observation;
}

export async function observeArex(
  target: Target,
  root: string,
  profilePath: string,
  item: StoredCase,
  probe: Probe,
  question: string,
  execution: Execution,
) {
  const config = profile.parse(JSON.parse(await readFile(profilePath, 'utf8')));
  if (config.repository !== target.repository || config.revision !== 'head' || !execution.cloud)
    throw Error('Unsupported target');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'regression-'));
  const output = join(directory, 'run-1');
  await writeFile(join(directory, 'probe-1.json'), JSON.stringify(probe), { mode: 0o600 });
  const first = await execute(config, dirname(profilePath), output, target.head, probe, execution);
  const mediaPath = join(output, 'video.webm');
  const video = digest(await readFile(mediaPath));
  const data = await dashboardData(
    directory,
    target.repository,
    { repository: target.repository, head: target.head, build: target.head, entries: [{ probe, first }] },
    [{ run: 1, url: '/watch/' + video }],
  );
  const run = data.cases[0]!.runs[0]!;
  // dashboardData checked the session owner and every delivery against Java receipts.
  // first.trace is a ZIP digest. Only the delivery trace IDs refer to backend requests.
  const traces = new Set(first.deliveries.map((d) => d.traceId));
  if (traces.size === 1) item.capture = { session: first.session, trace: first.deliveries[0]!.traceId };
  item.mediaPath = mediaPath;
  item.video = video;
  item.steps = run.steps;
  item.logs = [...run.calls.map((call) => JSON.stringify(call)), run.exception ?? first.facts.modal];
  const observation: Result = {
    id: 'suite-' + question,
    question,
    revision: target.head,
    evidence: first.trace,
    actual: run.exception
      ? 'Browser exception'
      : run.matched
        ? 'Expected outcome observed'
        : 'Expected outcome missing',
    verdict: run.matched ? 'passed' : 'failed',
    method: 'test',
    environment: 'Playwright with Arex',
    executor: 'GitHub Actions',
    actions: probe.steps,
    inputs: digest(JSON.stringify(probe.deliveries)),
    assertion: digest(probe.visible),
  };
  return observation;
}
