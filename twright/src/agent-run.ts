import { randomUUID } from 'node:crypto';
import { rename, stat, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type CoreFixtures, launch } from '@e2e-dev/core';
import { surfaceOf, web } from '@e2e-dev/web/engine';
import { chromium, firefox, type Page, webkit } from 'playwright';
import { type MaestroOptions, runMaestro } from './agent-maestro.js';
import { type AgentPlan, digest, implementationSnapshot, redactor, relative, validatePlan } from './agent-plan.js';
import { ensureBrowserInstalled } from './browser-install.js';
import { type FlowContext, type FlowLifecycle, withCleanup, withLifecycle } from './lifecycle.js';
import { FlowError, type Workspace } from './model.js';
import { assess, type OutcomeOptions, type OutcomeResult } from './outcomes.js';
import { ensureParent } from './suite-files.js';
import type { Watch } from './watch.js';
import { loadWorkspace } from './workspace.js';

export type WebHost = (
  input: FlowContext & {
    state: Record<string, unknown>;
    runDir: string;
    plan: AgentPlan;
    source: string;
    injection: string;
    signal: AbortSignal;
  },
) => FlowLifecycle | Promise<FlowLifecycle>;

type RunOptions = MaestroOptions & OutcomeOptions & { planFile?: string; withWeb?: WebHost; video?: boolean };

// Isolate transitive user modules as well as the entry point. A later case
// can reuse the very same implementation without sharing its module state.
export async function runFresh(ws: Workspace, plan: AgentPlan, watch: Watch | undefined, options: RunOptions) {
  const revision = '?twright=' + randomUUID();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (!context.parentURL?.endsWith(revision) || !specifier.startsWith('.')) return result;
      return { ...result, url: result.url + revision };
    },
  });
  try {
    return await runPlan(ws, plan, watch, revision, options);
  } finally {
    hooks.deregister();
  }
}

export type ItemResult = AgentPlan['items'][number] & {
  use: string;
  status: 'passed' | 'failed' | 'skipped';
  evidence?: string;
  outcome?: OutcomeResult;
  error?: string;
};

async function browserSession(
  ws: Workspace,
  driver: AgentPlan['driver'],
  recording: { dir: string; saved(file: string): void } | undefined,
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
      const context = await instance.newContext({
        baseURL: baseUrl,
        viewport,
        recordVideo: recording ? { dir: recording.dir, size: viewport } : undefined,
      });
      context.setDefaultTimeout(execution.defaultTimeoutMs);
      const page = await context.newPage();
      await withCleanup(
        () => execute(page),
        async () => {
          await context.close();
          if (!recording) return;
          const video = page.video();
          if (!video) throw Error('Playwright recording unavailable.');
          const file = path.join(recording.dir, 'video.webm');
          await rename(await video.path(), file);
          if (!(await stat(file)).size) throw Error('Empty Playwright recording.');
          recording.saved(file);
        },
      );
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

export async function runPlan(ws: Workspace, plan: AgentPlan, watch?: Watch, revision = '', options: RunOptions = {}) {
  const { root, config } = ws;
  const redact = redactor(ws);
  const { flow, driver } = plan;
  if (options.video && driver !== 'playwright')
    throw new FlowError('CONFIG_ERROR', 'Recording requires the Playwright driver.');
  const baseURL = config.target.baseUrl;
  const runDir = path.resolve(root, config.artifactsDir, 'agent', randomUUID());
  const file = path.join(root, plan.module);
  const evidenceFile = relative(root, path.join(runDir, 'evidence.json'));
  const items: ItemResult[] = plan.items.map((item) => ({
    ...item,
    ...(item.kind === 'check' && !item.assertion ? { outcome: { status: 'unreviewed' as const, expected: null } } : {}),
    use: 'use' in item.binding ? item.binding.use : 'maestro',
    status: 'skipped',
  }));
  const result = {
    flow,
    driver,
    baseURL,
    planHash: digest(JSON.stringify(plan)),
    passed: false,
    inconclusive: undefined as boolean | undefined,
    reviewRevision: plan.reviewRevision,
    evidenceFile,
    traceFile: undefined as string | undefined,
    videoFile: undefined as string | undefined,
    error: undefined as string | undefined,
    items,
  };
  await ensureParent(root, evidenceFile);
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const doc = ws.flows.find((d) => d.path === path.resolve(root, flow))!;
  try {
    if (plan.verifierHash && options.verifierHash !== plan.verifierHash) {
      result.inconclusive = true;
      throw new FlowError(
        'STALE_PLAN',
        'Missing or changed trusted outcome verifier. Supply the reviewed --checks module.',
      );
    }
    for (const key of doc.frontmatter.secrets)
      if (!process.env[key]) throw new FlowError('MISSING_SECRET', `Missing ${key}`);
    if (driver === 'maestro')
      await runMaestro(root, plan, runDir, items, doc.frontmatter.timeout_sec * 1000, options, watch);
    else {
      const { withWeb } = options;
      if (plan.injection && !withWeb)
        throw new FlowError('CONFIG_ERROR', 'A paired injection plan requires a withWeb host.');
      const input = await implementationSnapshot(root, plan, options.planFile);
      const signal =
        watch && options.signal
          ? AbortSignal.any([watch.signal, options.signal])
          : (watch?.signal ?? options.signal ?? new AbortController().signal);
      signal.throwIfAborted();
      const handlers = await import(pathToFileURL(file).href + revision);
      for (const { id, use } of items)
        if (typeof handlers[use] !== 'function')
          throw new FlowError('INVALID_BINDING', `${id}: ${use} must be a function`);
      const state = {};
      const recording = options.video
        ? {
            dir: runDir,
            saved(file: string) {
              result.videoFile = relative(root, file);
            },
          }
        : undefined;
      await browserSession(ws, driver, recording, async (page, session) => {
        const context = page.context();
        await watch?.attach(page);
        const observation = { page, context, root, baseURL, flow, source: flow, runDir, signal };
        const observations = items.some((item) => item.assertion)
          ? await options.observe?.({ ...observation })
          : undefined;
        const injection = input.injection;
        const start =
          injection !== undefined && withWeb
            ? () =>
                withWeb({
                  root,
                  flow,
                  baseURL,
                  context,
                  state,
                  runDir,
                  plan: structuredClone(plan),
                  source: input.source,
                  injection,
                  signal,
                })
            : handlers.start === undefined
              ? undefined
              : () => handlers.start({ root, flow, baseURL, context, state, runDir });
        async function execute(hooks: FlowLifecycle | undefined, teardown: boolean) {
          for (const item of items) {
            const { id, line, kind, text, section, index, binding } = item;
            if ((section === 'teardown') !== teardown) continue;
            const step = Object.freeze({ page, flow, source: flow, id, line, kind, text, section, index });
            if (!teardown) signal.throwIfAborted();
            if (!teardown || !signal.aborted) await watch?.boundary(text, id, undefined, kind, section);
            try {
              watch?.action(item.use + '()', id);
              await hooks?.beforeStep?.(step);
              const evidence = await handlers[item.use](
                { ...step, state, runDir, baseURL, session },
                'args' in binding ? structuredClone(binding.args) : undefined,
              );
              if (typeof evidence !== 'string' || !evidence.trim())
                throw new Error(`${id}: missing observation from ${item.use}`);
              if (!teardown && signal.aborted) throw new Error('Run stopped');
              if (section === 'steps') {
                if (plan.verifierHash) await options.afterStep?.({ ...observation, observations, step });
                for (const checkpoint of items) {
                  if (checkpoint.assertion && checkpoint.proof?.afterStep === index) {
                    // Record transient evidence before a retry or later navigation replaces it.
                    checkpoint.outcome = await assess(
                      checkpoint.assertion,
                      { ...observation, observations, id: checkpoint.id },
                      options.checks,
                    );
                  }
                }
              }
              item.evidence = evidence;
              item.status = 'passed';
              if (!item.assertion) watch?.add({ text, status: 'passed', detail: evidence, outcome: item.outcome }, id);
              watch?.log(`${id} · ${evidence}`);
            } catch (error) {
              item.status = 'failed';
              item.error = message(error);
              if (item.assertion) continue;
              watch?.add({ text, status: 'failed', detail: item.error, outcome: item.outcome }, id);
              throw error;
            }
          }
        }
        // A guard mismatch must never skip receipt verification or cleanup.
        // Visible checks see the final browser state before teardown. Trusted
        // host checks can also inspect artifacts produced by verify and stop.
        const failures: string[] = [];
        async function outcomes(phase: 'visible' | 'host') {
          for (const item of items) {
            const { id, text, assertion } = item;
            if (!assertion || item.status === 'skipped') continue;
            const stage = 'visible' in assertion ? 'visible' : 'host';
            if (stage !== phase) continue;
            const outcome: OutcomeResult = item.proof?.afterStep
              ? (item.outcome ?? { status: 'inconclusive', expected: assertion, error: 'Missing checkpoint evidence.' })
              : await assess(assertion, { ...observation, observations, id }, options.checks);
            item.outcome = outcome;
            if (outcome.status !== 'passed' || item.status !== 'passed') {
              item.status = 'failed';
              item.error = [item.error, outcome.error].filter(Boolean).join('. ') || 'Missing driver evidence';
              failures.push(id + ': ' + item.error);
            }
            watch?.add({ text, status: item.status, detail: item.error ?? outcome.observed, outcome }, id);
            watch?.log(id + ' · Independent outcome: ' + (item.error ?? outcome.observed));
          }
        }
        signal.throwIfAborted();
        await input.assertFresh();
        await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
        await withCleanup(
          () =>
            withCleanup(
              () =>
                withLifecycle(
                  start,
                  { root, flow, baseURL, context },
                  () => page,
                  (hooks) =>
                    withCleanup(
                      async () => {
                        await execute(hooks, false);
                        await outcomes('visible');
                      },
                      () => execute(hooks, true),
                    ),
                ),
              async () => {
                await outcomes('host');
                if (failures.length) throw new FlowError('CHECK_FAILED', failures.join('\n'));
              },
            ),
          async () => {
            const trace = path.join(runDir, 'trace.zip');
            await context.tracing.stop({ path: trace });
            result.traceFile = relative(root, trace);
          },
        );
      });
      signal.throwIfAborted();
      await input.assertFresh();
    }
    if (items.some((item) => item.status !== 'passed')) throw new Error('Incomplete step evidence');
    result.passed = true;
  } catch (e) {
    result.error = message(e);
    if (plan.reviewRevision && !items.some((item) => item.outcome?.status === 'failed')) result.inconclusive = true;
  }
  const clean = JSON.stringify(result, (_, value) => (typeof value === 'string' ? redact(value) : value), 2);
  await writeFile(path.join(root, evidenceFile), clean + '\n', { flag: 'wx' });
  return JSON.parse(clean) as typeof result;
}
