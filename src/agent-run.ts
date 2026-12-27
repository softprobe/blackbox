import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type CoreFixtures, launch } from '@e2e-dev/core';
import { surfaceOf, web } from '@e2e-dev/web/engine';
import { chromium, firefox, type Page, webkit } from 'playwright';
import { type MaestroOptions, runMaestro } from './agent-maestro.js';
import { type AgentPlan, digest, localFile, redactor, relative, validatePlan } from './agent-plan.js';
import { ensureBrowserInstalled } from './browser-install.js';
import { type FlowLifecycle, withCleanup, withLifecycle } from './lifecycle.js';
import { FlowError, type Workspace } from './model.js';
import type { Watch } from './watch.js';
import { loadWorkspace } from './workspace.js';

export type ItemResult = AgentPlan['items'][number] & {
  use: string;
  status: 'passed' | 'failed' | 'skipped';
  evidence?: string;
  error?: string;
};

async function browserSession(
  ws: Workspace,
  driver: AgentPlan['driver'],
  execute: (page: Page, session?: CoreFixtures) => Promise<void>,
) {
  const { target, execution } = ws.config;
  const { browser, viewport, headless, baseUrl } = target;
  await ensureBrowserInstalled(browser);
  if (driver === 'e2e') {
    const engine = web({ browser, viewport });
    const host = await launch(engine, {
      app: { url: baseUrl },
      cwd: ws.root,
      headed: !headless,
      timeout: execution.defaultTimeoutMs,
    });
    return withCleanup(
      async () => {
        const session = await host.newSession();
        const surface = surfaceOf(engine);
        if (!surface) throw new Error('Missing e2e browser surface');
        await session.browser.goto('about:blank');
        await execute(surface.page(), session);
      },
      () => host.close(),
    );
  }
  const instance = await { chromium, firefox, webkit }[browser].launch({ headless });
  return withCleanup(
    async () => {
      const context = await instance.newContext({ baseURL: baseUrl, viewport });
      context.setDefaultTimeout(execution.defaultTimeoutMs);
      await execute(await context.newPage());
    },
    () => instance.close(),
  );
}

export async function runMaestroPlan(options: MaestroOptions & { root?: string; planFile: string }) {
  const ws = await loadWorkspace(path.resolve(options.root ?? '.'));
  const plan = await validatePlan(ws, options.planFile);
  if (plan.driver !== 'maestro') throw new FlowError('INVALID_PLAN', 'Expected a Maestro plan.');
  return runPlan(ws, plan, undefined, '', options);
}

export async function runPlan(
  ws: Workspace,
  plan: AgentPlan,
  watch?: Watch,
  revision = '',
  mobile: MaestroOptions & { planFile?: string } = {},
) {
  const { root, config } = ws;
  const redact = redactor(ws);
  const { flow, driver } = plan;
  const baseURL = config.target.baseUrl;
  const runDir = path.resolve(root, config.artifactsDir, 'agent', randomUUID());
  const file = path.join(root, plan.module);
  const evidenceFile = relative(root, path.join(runDir, 'evidence.json'));
  const items: ItemResult[] = plan.items.map((item) => ({
    ...item,
    use: 'use' in item.binding ? item.binding.use : 'maestro',
    status: 'skipped',
  }));
  const result = {
    flow,
    driver,
    baseURL,
    planHash: digest(JSON.stringify(plan)),
    passed: false,
    evidenceFile,
    traceFile: undefined as string | undefined,
    error: undefined as string | undefined,
    items,
  };
  await mkdir(runDir, { recursive: true });
  await localFile(root, runDir);
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const doc = ws.flows.find((d) => d.path === path.resolve(root, flow))!;
  try {
    for (const key of doc.frontmatter.secrets)
      if (!process.env[key]) throw new FlowError('MISSING_SECRET', `Missing ${key}`);
    if (driver === 'maestro')
      await runMaestro(root, plan, runDir, items, doc.frontmatter.timeout_sec * 1000, mobile, watch);
    else {
      const handlers = await import(pathToFileURL(file).href + revision);
      for (const { id, use } of items)
        if (typeof handlers[use] !== 'function')
          throw new FlowError('INVALID_BINDING', `${id}: ${use} must be a function`);
      const state = {};
      await browserSession(ws, driver, async (page, session) => {
        const context = page.context();
        await watch?.attach(page);
        const start =
          handlers.start === undefined
            ? undefined
            : () => handlers.start({ root, flow, baseURL, context, state, runDir });
        async function execute(hooks: FlowLifecycle | undefined, teardown: boolean) {
          for (const item of items) {
            const { id, line, kind, text, section, index, binding } = item;
            if ((section === 'teardown') !== teardown) continue;
            const step = Object.freeze({ page, flow, source: flow, id, line, kind, text, section, index });
            if (!teardown || !watch?.signal.aborted) await watch?.boundary(text, id, undefined, kind, section);
            try {
              watch?.action(item.use + '()', id);
              await hooks?.beforeStep?.(step);
              const evidence = await handlers[item.use](
                { ...step, state, runDir, baseURL, session },
                'args' in binding ? structuredClone(binding.args) : undefined,
              );
              if (typeof evidence !== 'string' || !evidence.trim())
                throw new Error(`${id}: missing observation from ${item.use}`);
              if (!teardown && watch?.signal.aborted) throw new Error('Run stopped');
              item.evidence = evidence;
              item.status = 'passed';
              watch?.add({ text, status: 'passed', detail: evidence }, id);
              watch?.log(`${id} · ${evidence}`);
            } catch (error) {
              item.status = 'failed';
              item.error = message(error);
              watch?.add({ text, status: 'failed', detail: item.error }, id);
              throw error;
            }
          }
        }
        await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
        await withCleanup(
          () =>
            withLifecycle(
              start,
              { root, flow, baseURL, context },
              () => page,
              (hooks) =>
                withCleanup(
                  () => execute(hooks, false),
                  () => execute(hooks, true),
                ),
            ),
          async () => {
            const trace = path.join(runDir, 'trace.zip');
            await context.tracing.stop({ path: trace });
            result.traceFile = relative(root, trace);
          },
        );
      });
    }
    if (items.some((item) => item.status !== 'passed')) throw new Error('Incomplete step evidence');
    result.passed = true;
  } catch (e) {
    result.error = message(e);
  }
  const clean = JSON.stringify(result, (_, value) => (typeof value === 'string' ? redact(value) : value), 2);
  await writeFile(path.join(root, evidenceFile), clean + '\n', { flag: 'wx' });
  return JSON.parse(clean) as typeof result;
}
