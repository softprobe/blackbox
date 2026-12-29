import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { launch, type Secret } from '@e2e-dev/core';
import { createAgent } from '@e2e-dev/core/agent';
import { type PlaywrightLiveSurface, surfaceOf, web } from '@e2e-dev/web/engine';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { modelFor, providerOptionsFor } from './ai-provider.js';
import { ensureBrowserInstalled } from './browser-install.js';
import { compiledSectionSchema, type E2EPlan, invocationSuffix, newE2EPlan, stageE2ELock } from './e2e-lock.js';
import { preflightE2E } from './e2e-preflight.js';
import { type FlowLifecycle, type StartFlow, withCleanup, withLifecycle } from './lifecycle.js';
import { type Document, FlowError, type RunOutcome, type Workspace } from './model.js';
import { captureNavigation, type Navigation, replayNavigation } from './navigation-action.js';
import { requireOutcomeReview } from './outcome-review.js';
import { validateOutcomes } from './outcomes.js';
import { RunLog } from './run-log.js';
import { type RunEvent, RunViewer } from './run-viewer.js';
import { assertRuntimeValue, readRuntimeValue } from './runtime-value.js';
import {
  captureLiteralFill,
  captureSecretFill,
  type LiteralFill,
  replayLiteralFill,
  replaySecretFill,
  type SecretFill,
} from './secret-action.js';
import { beginTapCapture, captureTap, replayTap, type Tap } from './tap-action.js';
import type { Watch } from './watch.js';
import { contextsFor } from './workspace.js';

const outcomes: Record<RunOutcome['cause'], RunOutcome> = {
  compilation: {
    verdict: 'inconclusive',
    cause: 'compilation',
    summary: 'Twright could not compile the test instructions.',
    guidance: 'The requested checks were not completed. Review the compiler diagnostics and retry.',
  },
  check: {
    verdict: 'inconclusive',
    cause: 'check',
    summary: 'The expected behavior could not be confirmed.',
    guidance: 'Review the check and its evidence. The app, test instructions, or test environment may need attention.',
  },
  execution: {
    verdict: 'inconclusive',
    cause: 'execution',
    summary: 'Twright could not complete the test.',
    guidance: 'Review the failed step and diagnostics; the app result is unknown.',
  },
  value_mismatch: {
    verdict: 'failed',
    cause: 'value_mismatch',
    summary: 'The observed value did not match the captured value.',
    guidance: 'Review the evidence and test instructions to determine whether the app or test needs a change.',
  },
  cleanup: {
    verdict: 'inconclusive',
    cause: 'cleanup',
    summary: 'The checks completed, but Twright could not finish the run.',
    guidance: 'Review the run diagnostics and retry.',
  },
};
const bindingSchema = compiledSectionSchema;
type Binding = z.infer<typeof bindingSchema>['calls'][number];
type ValueBinding = z.infer<typeof bindingSchema>['values'][number];
type Params = Record<string, string | Secret>;
type Report = {
  passed: true;
  compilerCalls: number;
  navigationModelCalls: number;
  judgments: number;
  skillCalls: string[];
  viewer: string;
  logFile: string;
  tracePath: string;
};

export type RunProgress = {
  step?: (text: string, status: 'running' | 'passed' | 'failed') => void;
};

export function flowPlan(ws: Workspace, flow: Document, plan?: E2EPlan) {
  const items: Array<{
    id: string;
    parentId?: string;
    text: string;
    section: string;
    kind: 'step' | 'action' | 'check' | 'skill';
  }> = [];
  function append(doc: Document, stack: string[], parentId?: string) {
    const source = path.relative(ws.root, doc.path).split(path.sep).join('/');
    if (stack.includes(source)) return;
    const suffix = invocationSuffix(parentId);
    const outcome = doc === flow ? 'expected outcome' : 'postconditions';
    for (const section of ['setup', 'steps', outcome, 'teardown']) {
      const binding = plan?.bindings[`${source}:${section}${suffix}`];
      for (const [index, item] of (doc.sections[section] ?? []).entries()) {
        const id = `${parentId ? `${parentId}>` : ''}${source}:${item.line}`;
        const call = binding?.calls.find((candidate) => candidate.step === index + 1);
        const value = binding?.values?.find((candidate) => candidate.step === index + 1);
        const kind =
          section === outcome || binding?.checks.includes(index + 1) || value?.operation === 'compare'
            ? 'check'
            : call
              ? 'skill'
              : binding
                ? 'action'
                : 'step';
        items.push({ id, parentId, text: item.text, section, kind });
        const skill = call && ws.skills.find((candidate) => candidate.frontmatter.name === call.skill);
        if (skill) append(skill, [...stack, source], id);
      }
    }
  }
  append(flow, []);
  return items;
}

export async function runE2E(
  ws: Workspace,
  flow: Document,
  mode: string,
  watch?: Watch,
  progress?: RunProgress,
  start?: StartFlow,
): Promise<Report> {
  const review = await requireOutcomeReview(ws, flow.path);
  if (
    review.proof ||
    validateOutcomes((flow.sections['expected outcome'] ?? []).map((item) => item.text)).some(Boolean)
  )
    throw new FlowError('UNSUPPORTED_RUNTIME', 'Use Playwright or e2e for independent web outcome checks.');
  const failureOutcomes = new WeakMap<Error, RunOutcome>();

  function markFailure(error: unknown, cause: RunOutcome['cause']): Error {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (!failureOutcomes.has(failure)) failureOutcomes.set(failure, outcomes[cause]);
    return failure;
  }

  function failureOutcome(error: unknown): RunOutcome {
    if (error instanceof FlowError && error.code === 'VALUE_MISMATCH') return outcomes.value_mismatch;
    return error instanceof Error ? (failureOutcomes.get(error) ?? outcomes.execution) : outcomes.execution;
  }

  if (mode !== 'heal' && mode !== 'strict')
    throw new FlowError('UNSUPPORTED_MODE', 'The e2e runtime supports --mode heal and --mode strict.');
  const strict = mode === 'strict';
  const secretValues: Record<string, string> = {};
  const declaredSecrets = new Set<string>();
  for (const doc of [flow, ...ws.skills, ...ws.contexts])
    for (const key of doc.frontmatter.secrets) {
      declaredSecrets.add(key);
      const value = process.env[key];
      if (value) secretValues[key] = value;
    }
  const redact = (text: string) =>
    Object.entries(secretValues).reduce((v, [key, value]) => v.split(value).join(`[REDACTED:${key}]`), text);
  watch?.setRedactor(redact);
  watch?.plan(
    flowPlan(ws, flow).map((item) => ({ ...item, text: redact(item.text) })),
    false,
  );
  const runId = randomUUID();
  const runDirectory = path.resolve(ws.root, ws.config.artifactsDir, 'runs', runId);
  const tracePath = path.resolve(ws.root, ws.config.artifactsDir, 'traces', `${runId}.zip`);
  const runLog = new RunLog(path.join(runDirectory, 'run.log'));
  await runLog.start();
  const log = (message: string) => {
    watch?.log(message);
    return runLog.write(message);
  };
  await runLog.write(`Flow: ${flow.frontmatter.name ?? path.basename(flow.path)}\nMode: ${mode}\n`);
  try {
    await ensureBrowserInstalled(ws.config.target.browser);
  } catch (error) {
    const failure =
      error instanceof FlowError
        ? error
        : new FlowError('BROWSER_INSTALL_FAILED', redact(error instanceof Error ? error.message : String(error)), 1);
    failure.artifacts = { logFile: runLog.file, outcome: outcomes.execution };
    await runLog.write(`Result: inconclusive\n${failure.code}: ${failure.message}\n`);
    await runLog.flush();
    throw failure;
  }
  const viewer = new RunViewer(runDirectory, redact(flow.frontmatter.name ?? path.basename(flow.path)), tracePath);
  await viewer.start();
  log(`Inspect this run: ${viewer.file}\n`);
  const report: Report = {
    passed: true,
    compilerCalls: 0,
    navigationModelCalls: 0,
    judgments: 0,
    skillCalls: [],
    viewer: viewer.file,
    logFile: runLog.file,
    tracePath,
  };
  const engine = web({ browser: ws.config.target.browser, viewport: ws.config.target.viewport });
  let tracing = false;
  const host = await launch(engine, {
    app: { url: ws.config.target.baseUrl },
    secrets: secretValues,
    cwd: ws.root,
    headed: !ws.config.target.headless,
    timeout: ws.config.execution.defaultTimeoutMs,
    signal: watch?.signal,
  }).catch(async (error) => {
    await viewer.add(
      {
        source: path.relative(ws.root, flow.path),
        line: 0,
        text: 'Start the browser',
        kind: 'run',
        status: 'failed',
        detail: redact(error instanceof Error ? error.message : String(error)),
      },
      async () => {
        throw error;
      },
    );
    await viewer.finish('failed', outcomes.execution);
    watch?.done(watch.signal.aborted ? 'stopped' : 'inconclusive', viewer.file);
    const failure =
      error instanceof FlowError
        ? error
        : new FlowError('E2E_RUNTIME_ERROR', redact(error instanceof Error ? error.message : String(error)), 1);
    failure.artifacts = {
      outcome: outcomes.execution,
      reportFile: viewer.file,
      logFile: runLog.file,
      ...(tracing ? { traceFile: tracePath } : {}),
      stats: {
        compilerCalls: report.compilerCalls,
        navigationModelCalls: report.navigationModelCalls,
        judgments: report.judgments,
      },
    };
    await runLog.write(`Result: inconclusive\n${failure.code}: ${failure.message}\n`);
    await runLog.flush();
    throw failure;
  });
  let succeeded = false;
  let recordings: Awaited<ReturnType<typeof stageE2ELock>> | undefined;
  let plan = newE2EPlan(ws, flow);
  const explored = new Set<string>();
  log(
    'Experimental e2e runtime: action recordings are stored in the flow lock; model-call limits apply per operation, not per flow. Traces can contain secrets.\n',
  );
  const flowPath = path.relative(ws.root, flow.path).split(path.sep).join('/');
  async function runBrowser(
    session: Awaited<ReturnType<typeof host.newSession>>,
    browserSurface: PlaywrightLiveSurface,
    directory: string,
    hooks?: FlowLifecycle,
  ) {
    await session.app.open(plan.policy.initialPath);
    if (watch) {
      await watch.attach(browserSurface.page());
      await watch.waitForViewer();
      await watch.waitForStart();
    }
    const record = (event: RunEvent) =>
      viewer.add(event, (file) => browserSurface.page().screenshot({ path: file, timeout: 5000 }));
    const agent = createAgent(session, {
      model: modelFor(ws.config.ai, ws.config.ai.explorerModel),
      judge: modelFor(ws.config.ai, ws.config.ai.judgeModel),
      maxSteps: Math.min(ws.config.ai.maxStepsPerExplore, 100),
      maxModelCalls: Math.min(ws.config.ai.maxModelCallsPerFlow, 100),
      cache: { dir: directory, mode: strict ? 'read-only' : 'read-write', strict },
    });
    const completed: string[] = [];
    async function bind(
      doc: Document,
      section: 'setup' | 'steps' | 'teardown',
      params: Params,
      invocation: string,
    ): Promise<{
      bindings: Map<number, Binding>;
      checks: Set<number>;
      afterActions: Map<number, string>;
      values: Map<number, ValueBinding>;
    }> {
      const steps = doc.sections[section] ?? [];
      const available = ws.skills.filter((skill) => skill !== doc);
      if (!steps.length) return { bindings: new Map(), checks: new Set(), afterActions: new Map(), values: new Map() };
      const bindingKey = `${path.relative(ws.root, doc.path).split(path.sep).join('/')}:${section}${invocation}`;
      const safeParams = Object.fromEntries(
        Object.entries(params).map(([key, value]) => [key, typeof value === 'string' ? value : '[secret]']),
      );
      const prompt = redact(
        `Identify which numbered steps invoke an available skill and which are checks.
Return skill calls in calls and step numbers that assert or verify a condition without requesting an action in checks.
For a step that requests an action and a subsequent verification, put its number and the verification alone in afterActions. Execute the action first. Do not put that step in checks.
For a standalone instruction to remember an element's text or input value, put a capture in values. For a standalone instruction to compare an element with that remembered value, put a compare in values using the same key. Use an accessible role and an exact stable name only when the instruction supplies it; omit name for a unique unnamed source. Set level for a heading when specified. Never include the observed value in the plan. Do not classify these steps as checks or actions.
Ordinary actions belong in neither.
Match by meaning, not exact name.
Consider the current document and its purpose.
Bind a skill only when a step requests the whole skill workflow, not an individual action inside it.
When compiling a skill, its own internal actions are not calls to itself; return a self-call only when a step explicitly invokes the entire same workflow.
Number steps starting at 1.
For each required input, bind a literal or a declared secret environment key.
When a step refers to an available secret key, bind type secret with the key name as value, never as a literal.
Never include actual secret values.
Do not invent skill calls.
${doc === flow ? `Full flow: ${flow.source}` : `Current skill source: ${doc.source}`}
Completed steps: ${JSON.stringify(completed)}
Available parameters: ${JSON.stringify(safeParams)}
Current document: ${JSON.stringify({ name: doc.frontmatter.name, description: doc.frontmatter.description, kind: doc === flow ? 'flow' : 'skill' })}
Steps: ${JSON.stringify(steps.map((item, i) => ({ step: i + 1, text: item.text })))}
Skills: ${JSON.stringify(available.map((s) => ({ name: s.frontmatter.name, description: s.frontmatter.description, inputs: s.frontmatter.inputs, secrets: s.frontmatter.secrets })))}
Available secrets: ${[...declaredSecrets].join(', ')}`,
      );
      function validate(output: z.infer<typeof bindingSchema>) {
        const bindings = new Map<number, Binding>();
        for (const call of output.calls) {
          if (call.step > steps.length || bindings.has(call.step))
            throw new FlowError('INVALID_SKILL_BINDING', `Invalid skill call at step ${call.step}`);
          const skill = available.find((s) => s.frontmatter.name === call.skill);
          if (!skill) throw new FlowError('SKILL_NOT_FOUND', `Unknown skill ${call.skill}`);
          const names = new Set<string>();
          for (const input of call.inputs) {
            if (names.has(input.name) || !skill.frontmatter.inputs.some((def) => def.name === input.name))
              throw new FlowError('INVALID_SKILL_BINDING', `Invalid input ${input.name} for ${call.skill}`);
            names.add(input.name);
            if (input.type === 'secret' && !declaredSecrets.has(input.value))
              throw new FlowError('CONFIG_SECRET_MISSING', `Secret not declared: ${input.value}`);
            if (input.type === 'secret' && !(input.value in secretValues))
              throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${input.value}`);
          }
          for (const def of skill.frontmatter.inputs)
            if (def.required && def.default === undefined && !names.has(def.name))
              throw new FlowError('SKILL_INPUT_MISSING', `Missing input ${def.name} for ${call.skill}`);
          bindings.set(call.step, call);
        }
        const checks = new Set(output.checks);
        if (checks.size !== output.checks.length)
          throw new FlowError('INVALID_SKILL_BINDING', 'Duplicate check in compiled section');
        for (const step of checks)
          if (step > steps.length || bindings.has(step))
            throw new FlowError(
              'INVALID_SKILL_BINDING',
              `Invalid check at step ${step}; this section has ${steps.length} steps`,
            );
        const afterActions = new Map(output.afterActions.map(({ step, claim }) => [step, claim]));
        if (
          afterActions.size !== output.afterActions.length ||
          [...afterActions.keys()].some((step) => step > steps.length || checks.has(step))
        )
          throw new FlowError(
            'INVALID_SKILL_BINDING',
            `Invalid action assertion in section with ${steps.length} steps`,
          );
        const values = new Map(output.values.map((entry) => [entry.step, entry]));
        if (
          values.size !== output.values.length ||
          [...values.keys()].some(
            (step) => step > steps.length || checks.has(step) || bindings.has(step) || afterActions.has(step),
          )
        )
          throw new FlowError('INVALID_SKILL_BINDING', `Invalid value operation in section with ${steps.length} steps`);
        return { bindings, checks, afterActions, values };
      }
      const locked = plan.bindings[bindingKey];
      if (locked) {
        log(`Locked compilation: ${bindingKey}\n`);
        return validate(locked);
      }
      if (strict) throw new FlowError('LOCK_INCOMPLETE', `Missing compiled section ${bindingKey}`, 3);
      let feedback = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        report.compilerCalls++;
        const response = await generateText({
          model: modelFor(ws.config.ai, ws.config.ai.compilerModel),
          output: Output.object({ schema: bindingSchema }),
          ...(providerOptionsFor(ws.config.ai) ? { providerOptions: providerOptionsFor(ws.config.ai) } : {}),
          prompt: feedback
            ? `${prompt}\nThe prior result was invalid: ${feedback}. Only number the ${steps.length} steps in the current section and use only the available skills; correct the binding.`
            : prompt,
          abortSignal: watch?.signal,
        });
        const output = bindingSchema.parse(response.output);
        if (redact(JSON.stringify(output)) !== JSON.stringify(output))
          throw new FlowError('SECRET_IN_PLAN', 'Compiler returned a secret value');
        try {
          const result = validate(output);
          plan.bindings[bindingKey] = output;
          return result;
        } catch (error) {
          if (
            !(error instanceof FlowError) ||
            !['INVALID_SKILL_BINDING', 'SKILL_NOT_FOUND', 'SKILL_INPUT_MISSING'].includes(error.code) ||
            attempt === 2
          )
            throw error;
          feedback = redact(`${error.code}: ${error.message}`);
          log(`Compiler correction: ${feedback}\n`);
        }
      }
      throw new FlowError('MODEL_ERROR', 'Compiler returned no valid plan');
    }
    async function execute(doc: Document, params: Params, stack: string[], parentId?: string, inheritedContext = '') {
      const runtimeValues = new Map<string, string>();
      const name = doc.frontmatter.name ?? path.basename(doc.path);
      if (stack.includes(name))
        throw new FlowError('SKILL_CIRCULAR_DEPENDENCY', `Skill cycle: ${[...stack, name].join(' -> ')}`);
      const source = path.relative(ws.root, doc.path).split(path.sep).join('/');
      const invocation = invocationSuffix(parentId);
      const scopedParams: Params = { ...params };
      for (const declared of [...contextsFor(ws, doc), doc])
        for (const key of declared.frontmatter.secrets) {
          if (!(key in secretValues))
            throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${key}`);
          if (!(key in scopedParams)) scopedParams[key] = host.secret(key);
        }
      const context = [
        inheritedContext,
        ...contextsFor(ws, doc).map((x) => x.source),
        ...(doc.sections.guardrails ?? []).map((x) => x.text),
        ...(doc.sections['context & test data'] ?? []).map((x) => x.text),
      ].join('\n');
      const fullContext = () =>
        redact(
          `Full authored flow for context only (do not execute later steps early):
${flow.source}
${
  doc === flow
    ? ''
    : `Current skill for context:
${doc.source}`
}
Successfully completed steps so far:
${completed.join('\n')}
Context and guardrails:
${context}`,
        );
      const actionContext = () =>
        redact(`Flow: ${flow.frontmatter.name ?? ''}
Flow description: ${flow.frontmatter.description ?? ''}
Current document: ${name}
Document description: ${doc.frontmatter.description ?? ''}
Successfully completed steps so far:
${completed.join('\n')}
Context and guardrails:
${context}`);
      async function executeSection(section: 'setup' | 'steps' | 'teardown') {
        const compilerCallsBefore = report.compilerCalls;
        const { bindings, checks, afterActions, values } = await bind(doc, section, scopedParams, invocation).catch(
          (error) => {
            throw markFailure(error, report.compilerCalls > compilerCallsBefore ? 'compilation' : 'execution');
          },
        );
        for (const [i, item] of (doc.sections[section] ?? []).entries()) {
          log(`${source}:${item.line} ${redact(item.text)}\n`);
          const id = `${parentId ? `${parentId}>` : ''}${source}:${item.line}`;
          const call = bindings.get(i + 1);
          const valueBinding = values.get(i + 1);
          const kind = checks.has(i + 1) || valueBinding?.operation === 'compare' ? 'check' : call ? 'skill' : 'action';
          await watch?.boundary(redact(item.text), id, parentId, kind, section);
          progress?.step?.(redact(item.text), 'running');
          let detail: string | undefined = kind === 'check' ? 'Model-assisted check' : undefined;
          try {
            await hooks?.beforeStep?.({
              page: browserSurface.page(),
              flow: flowPath,
              source,
              section,
              index: i + 1,
              line: item.line,
              text: item.text,
              id,
              parentId,
              kind,
            });
            if (valueBinding) {
              const current = await readRuntimeValue(browserSurface.page(), valueBinding.source);
              if (valueBinding.operation === 'capture') runtimeValues.set(valueBinding.key, current);
              else {
                const expected = runtimeValues.get(valueBinding.key);
                if (expected === undefined)
                  throw new FlowError('VALUE_NOT_CAPTURED', 'The value has not been captured');
                assertRuntimeValue(expected, current);
              }
              detail =
                valueBinding.operation === 'capture' ? 'Captured value in memory' : 'Compared with captured value';
            } else if (checks.has(i + 1)) {
              let claim = item.text;
              for (const key of Object.keys(scopedParams)) claim = claim.split('`' + key + '`').join('{' + key + '}');
              const checkKey = `${source}:${section}:${i + 1}${invocation}`;
              if (strict && !plan.assertions[checkKey])
                throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${checkKey}`, 3);
              const check =
                plan.assertions[checkKey] ?? redact(`${fullContext()}\nEvaluate only this current check: ${claim}`);
              await agent
                .waitFor(check, {
                  params: scopedParams,
                  vision: plan.policy.checkVision,
                  timeout: plan.policy.checkTimeoutMs,
                })
                .catch((error) => {
                  throw markFailure(error, 'check');
                });
              plan.assertions[checkKey] = check;
              report.judgments++;
              log(`Passed model-assisted check: ${redact(item.text)}\n`);
            } else if (call) {
              const skill = ws.skills.find((s) => s.frontmatter.name === call.skill)!;
              const values: Params = {};
              for (const def of skill.frontmatter.inputs) if (def.default !== undefined) values[def.name] = def.default;
              for (const input of call.inputs)
                values[input.name] = input.type === 'secret' ? host.secret(input.value) : input.value;
              report.skillCalls.push(call.skill);
              log(`Skill: ${call.skill} (step ${i + 1})\n`);
              await execute(skill, { ...scopedParams, ...values }, [...stack, name], id, context);
            } else {
              let instruction = item.text;
              for (const key of Object.keys(scopedParams))
                instruction = instruction.split('`' + key + '`').join('{' + key + '}');
              instruction = `${actionContext()}\nPerform only this current step: ${instruction}`;
              const actionKey = `${source}:${section}:${i + 1}${invocation}`;
              const locked = plan.actions[actionKey];
              const secretParameter = (secret: string) => {
                const names = [...item.text.matchAll(/`([^`]+)`/g)]
                  .map((match) => match[1]!)
                  .filter((name) => {
                    const value = scopedParams[name];
                    return value !== undefined && typeof value !== 'string' && value.name === secret;
                  });
                return names.length === 1 ? names[0] : undefined;
              };
              if (
                strict &&
                (!locked?.instruction ||
                  (!locked.recordings.length &&
                    !locked.secretFill &&
                    !locked.literalFill &&
                    !locked.tap &&
                    !locked.navigation &&
                    !locked.stateCheck))
              )
                throw new FlowError('LOCK_INCOMPLETE', `No recording for ${actionKey}`, 3);
              instruction = locked?.instruction ?? redact(instruction);
              let replayedLocally = false;
              if (
                locked?.stateCheck &&
                !locked.recordings.length &&
                !locked.secretFill &&
                !locked.literalFill &&
                !locked.tap &&
                !locked.navigation
              ) {
                await agent.waitFor(locked.stateCheck, {
                  params: scopedParams,
                  vision: plan.policy.checkVision,
                  timeout: plan.policy.checkTimeoutMs,
                });
                report.judgments++;
                replayedLocally = true;
                detail = 'Replay: model-assisted state check. Navigation model calls: 0.';
                log(`Step ${i + 1}: locked state check; navigation model calls 0\n`);
              }
              if (locked?.secretFill && !locked.recordings.length) {
                try {
                  const parameter = locked.secretFill.parameter ?? secretParameter(locked.secretFill.secret);
                  const bound = parameter ? scopedParams[parameter] : undefined;
                  if (!parameter || !bound || typeof bound === 'string' || bound.name !== locked.secretFill.secret)
                    throw new FlowError('CACHE_STALE', `Secret binding changed for ${actionKey}`, 3);
                  locked.secretFill.parameter = parameter;
                  await replaySecretFill(browserSurface.page(), locked.secretFill, secretValues);
                  replayedLocally = true;
                  watch?.action(`replay: fill secret ${locked.secretFill.secret}`, id);
                  detail = 'Replay: secret fill. Navigation model calls: 0.';
                  log(`Step ${i + 1}: secret-fill replay; navigation model calls 0\n`);
                } catch (error) {
                  if (strict || !(error instanceof FlowError) || error.code !== 'CACHE_STALE') throw error;
                  log(`Step ${i + 1}: secret-fill recording is stale; exploring this step\n`);
                }
              }
              if (locked?.literalFill && !locked.recordings.length && !replayedLocally) {
                try {
                  await replayLiteralFill(browserSurface.page(), locked.literalFill);
                  replayedLocally = true;
                  watch?.action('replay: fill recorded value', id);
                  detail = 'Replay: recorded fill. Navigation model calls: 0.';
                  log(`Step ${i + 1}: recorded fill replay; navigation model calls 0\n`);
                } catch (error) {
                  if (strict || !(error instanceof FlowError) || error.code !== 'CACHE_STALE') throw error;
                  log(`Step ${i + 1}: fill recording is stale; exploring this step\n`);
                }
              }
              if (locked?.tap && !locked.recordings.length && !replayedLocally) {
                try {
                  await replayTap(browserSurface.page(), locked.tap);
                  replayedLocally = true;
                  watch?.action(`replay: tap ${locked.tap.role} ${JSON.stringify(locked.tap.name)}`, id);
                  detail = 'Replay: recorded click. Navigation model calls: 0.';
                  log(`Step ${i + 1}: recorded click replay; navigation model calls 0\n`);
                } catch (error) {
                  if (strict || !(error instanceof FlowError) || error.code !== 'CACHE_STALE') throw error;
                  log(`Step ${i + 1}: click recording is stale; exploring this step\n`);
                }
              }
              if (locked?.navigation && !locked.recordings.length && !replayedLocally) {
                await replayNavigation(
                  browserSurface.page(),
                  locked.navigation,
                  ws.config.target.baseUrl,
                  plan.policy.actionTimeoutMs,
                );
                replayedLocally = true;
                watch?.action('replay: recorded navigation', id);
                detail = 'Replay: recorded navigation. Navigation model calls: 0.';
                log(`Step ${i + 1}: recorded navigation replay; navigation model calls 0\n`);
              }
              if (!replayedLocally) {
                let captured: SecretFill | undefined;
                let literal: LiteralFill | undefined;
                let tap: Tap | undefined;
                let navigation: Navigation | undefined;
                const actionNames: string[] = [];
                const allowedLiterals = [...item.text.matchAll(/`([^`]+)`/g)]
                  .map((match) => match[1]!)
                  .concat(Object.values(scopedParams).filter((value): value is string => typeof value === 'string'));
                const result = await agent.act(instruction, {
                  cacheKey: actionKey,
                  params: scopedParams,
                  timeout: plan.policy.actionTimeoutMs,
                  onBeforeAction: async (event) => {
                    if (strict && event.source !== 'replay')
                      throw new FlowError('LOCK_REPLAY_MISS', `Locked action cannot be replayed: ${actionKey}`, 3);
                    if (!strict && event.source === 'model')
                      await beginTapCapture(browserSurface.page()).catch(() => undefined);
                  },
                  onAction: async (event) => {
                    actionNames.push(event.action);
                    if (event.action === 'typeSecret') {
                      const candidate = await captureSecretFill(browserSurface.page(), secretValues).catch(
                        () => undefined,
                      );
                      const parameter = candidate && secretParameter(candidate.secret);
                      if (candidate && parameter) captured = { ...candidate, parameter };
                    }
                    if (event.action === 'type' || event.action === 'typeText')
                      literal = await captureLiteralFill(browserSurface.page(), allowedLiterals, secretValues).catch(
                        () => undefined,
                      );
                    if (event.action === 'tap' || event.action === 'tapAt')
                      tap = await captureTap(browserSurface.page(), event.summary).catch(() => undefined);
                    if (event.action === 'navigate')
                      navigation = captureNavigation(
                        event.summary,
                        ws.config.target.baseUrl,
                        secretValues,
                        browserSurface.page().url(),
                      );
                    log(`Action ${event.source}: ${redact(event.summary)}\n`);
                    watch?.action(redact(`${event.source}: ${event.summary}`), id);
                  },
                });
                if (strict && result.modelCalls)
                  throw new FlowError('LOCK_REPLAY_MISS', `Locked action required model navigation: ${actionKey}`, 3);
                if (result.cache?.mode !== 'self-finalized') explored.add(actionKey);
                let stateCheck: string | undefined;
                if (result.actions === 0) {
                  stateCheck = redact(
                    `${fullContext()}
Verify that the current UI completes this step at this point in the authored flow.
Later steps have not run. A sign-in screen may be the correct result of opening a protected application before a later sign-in step.
Do not require later steps to be complete or perform actions.
Current step: ${item.text}`,
                  );
                  await agent.waitFor(stateCheck, {
                    params: scopedParams,
                    vision: plan.policy.checkVision,
                    timeout: plan.policy.checkTimeoutMs,
                  });
                  report.judgments++;
                }
                const entry = result.cache?.entry;
                plan.actions[actionKey] = {
                  recordings: entry && /^[a-f0-9]{64}$/.test(entry) ? [`${entry}.json`] : [],
                  observedActions: result.actions ?? 0,
                  instruction,
                  ...(stateCheck ? { stateCheck } : {}),
                  ...(actionNames.length === 1 && actionNames[0] === 'typeSecret' && captured
                    ? { secretFill: captured }
                    : {}),
                  ...(actionNames.length === 1 &&
                  (actionNames[0] === 'type' || actionNames[0] === 'typeText') &&
                  literal
                    ? { literalFill: literal }
                    : {}),
                  ...(actionNames.length === 1 && (actionNames[0] === 'tap' || actionNames[0] === 'tapAt') && tap
                    ? { tap }
                    : {}),
                  ...(actionNames.length === 1 && actionNames[0] === 'navigate' && navigation ? { navigation } : {}),
                };
                report.navigationModelCalls += result.modelCalls;
                detail = `Replay: ${result.cache?.mode ?? 'live'}${result.cache?.reason ? ` (${result.cache.reason})` : ''}. Navigation model calls: ${result.modelCalls}.`;
                log(
                  `Step ${i + 1}: ${result.cache?.mode ?? 'live'}${result.cache?.reason ? ` (${result.cache.reason})` : ''}; navigation model calls ${result.modelCalls}\n`,
                );
              }
            }
            const claim = afterActions.get(i + 1);
            if (claim) {
              const checkKey = `${source}:${section}:${i + 1}${invocation}:after`;
              if (strict && !plan.assertions[checkKey])
                throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${checkKey}`, 3);
              const check =
                plan.assertions[checkKey] ?? redact(`${fullContext()}\nEvaluate only this current check: ${claim}`);
              try {
                await agent.waitFor(check, {
                  params: scopedParams,
                  vision: plan.policy.checkVision,
                  timeout: plan.policy.checkTimeoutMs,
                });
              } catch (error) {
                await record({
                  source,
                  line: item.line,
                  text: redact(claim),
                  kind: 'check',
                  status: 'failed',
                  detail: redact(error instanceof Error ? error.message : String(error)),
                });
                throw markFailure(error, 'check');
              }
              await record({
                source,
                line: item.line,
                text: redact(claim),
                kind: 'check',
                status: 'passed',
                detail: 'Model-assisted check after action',
              });
              plan.assertions[checkKey] = check;
              report.judgments++;
              log(`Passed model-assisted check: ${redact(claim)}\n`);
            }
            await record({ source, line: item.line, text: redact(item.text), kind, status: 'passed', detail });
            progress?.step?.(redact(item.text), 'passed');
            completed.push(`${source}:${item.line} ${redact(item.text)}`);
            watch?.add(
              {
                text: redact(item.text),
                status: 'passed',
                detail: `${source}:${item.line}${detail ? ` · ${detail}` : ''}`,
              },
              id,
            );
          } catch (error) {
            detail = redact(error instanceof Error ? error.message : String(error));
            await record({ source, line: item.line, text: redact(item.text), kind, status: 'failed', detail });
            progress?.step?.(redact(item.text), 'failed');
            watch?.add({ text: redact(item.text), status: 'failed', detail: `${source}:${item.line} · ${detail}` }, id);
            const failure = new FlowError(
              error instanceof FlowError ? error.code : 'STEP_FAILED',
              `${source}:${item.line} ${redact(item.text)}: ${detail}`,
              2,
              hooks ? { cause: error } : undefined,
            );
            failureOutcomes.set(failure, failureOutcome(error));
            throw failure;
          }
        }
      }
      async function runSections() {
        await executeSection('setup');
        await executeSection('steps');
        const section = doc === flow ? 'expected outcome' : 'postconditions';
        for (const [i, item] of (doc.sections[section] ?? []).entries()) {
          const id = `${parentId ? `${parentId}>` : ''}${source}:${item.line}`;
          await watch?.boundary(redact(item.text), id, parentId, 'check', section);
          progress?.step?.(redact(item.text), 'running');
          let claim = item.text;
          for (const key of Object.keys(scopedParams)) claim = claim.split('`' + key + '`').join('{' + key + '}');
          const checkKey = `${source}:${section}:${item.line}${invocation}`;
          if (strict && !plan.assertions[checkKey])
            throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${checkKey}`, 3);
          const check =
            plan.assertions[checkKey] ?? redact(`${fullContext()}\nEvaluate only this current check: ${claim}`);
          try {
            await hooks?.beforeStep?.({
              page: browserSurface.page(),
              flow: flowPath,
              source,
              section,
              index: i + 1,
              line: item.line,
              text: item.text,
              id,
              parentId,
              kind: 'check',
            });
            await agent.waitFor(check, {
              params: scopedParams,
              vision: plan.policy.checkVision,
              timeout: plan.policy.checkTimeoutMs,
            });
            plan.assertions[checkKey] = check;
          } catch (error) {
            const detail = redact(error instanceof Error ? error.message : String(error));
            await record({ source, line: item.line, text: redact(item.text), kind: 'check', status: 'failed', detail });
            progress?.step?.(redact(item.text), 'failed');
            watch?.add({ text: redact(item.text), status: 'failed', detail: `${source}:${item.line} · ${detail}` }, id);
            throw markFailure(
              new FlowError(
                'ASSERTION_FAILED',
                `${source}:${item.line} ${redact(item.text)}: ${detail}`,
                2,
                hooks ? { cause: error } : undefined,
              ),
              'check',
            );
          }
          report.judgments++;
          log(`Passed model-assisted check: ${redact(item.text)}\n`);
          await record({ source, line: item.line, text: redact(item.text), kind: 'check', status: 'passed' });
          progress?.step?.(redact(item.text), 'passed');
          completed.push(`${source}:${item.line} ${redact(item.text)}`);
          watch?.add(
            { text: redact(item.text), status: 'passed', detail: `${source}:${item.line} · Model-assisted check` },
            id,
          );
        }
      }
      await withCleanup(runSections, async () => {
        try {
          await executeSection('teardown');
        } catch (error) {
          if (hooks) throw error;
          await log(`Teardown failed: ${redact(error instanceof Error ? error.message : String(error))}\n`);
        }
      });
    }
    await execute(flow, {}, []);
  }
  try {
    const session = await host.newSession();
    const surface = surfaceOf(engine);
    if (!surface) throw new FlowError('TRACE_UNAVAILABLE', 'Unable to access browser tracing.');
    await surface.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
    tracing = true;
    recordings = await stageE2ELock(ws, flow, Object.values(secretValues));
    plan = await recordings.loadPlan(plan, strict);
    if (strict) await preflightE2E(ws, flow, plan, recordings.directory);
    watch?.plan(flowPlan(ws, flow, plan).map((item) => ({ ...item, text: redact(item.text) })));
    const directory = recordings.directory;
    await withLifecycle(
      start,
      { root: ws.root, flow: flowPath, baseURL: ws.config.target.baseUrl, context: surface.context() },
      () => surface.page(),
      (hooks) => runBrowser(session, surface, directory, hooks),
    );
    succeeded = true;
    return report;
  } catch (error) {
    await viewer.add(
      {
        source: path.relative(ws.root, flow.path),
        line: 0,
        text: 'Run stopped',
        kind: 'run',
        status: 'failed',
        detail: redact(error instanceof Error ? error.message : String(error)),
      },
      async (file) => {
        const surface = surfaceOf(engine);
        if (!surface) throw new Error('No browser surface');
        await surface.page().screenshot({ path: file, timeout: 5000 });
      },
    );
    const primary = error instanceof AggregateError ? error.errors[0] : error;
    const outcome = failureOutcome(primary);
    await viewer.finish('failed', outcome);
    watch?.done(
      watch.signal.aborted ? 'stopped' : outcome.verdict === 'inconclusive' ? 'inconclusive' : 'failed',
      viewer.file,
    );
    const detail = error instanceof Error ? error.message : String(error);
    const code =
      primary instanceof Error && 'code' in primary && typeof primary.code === 'string'
        ? primary.code
        : 'E2E_RUNTIME_ERROR';
    const failure =
      error instanceof FlowError && detail === redact(detail) && code === redact(code)
        ? error
        : new FlowError(
            redact(code),
            redact(detail),
            primary instanceof FlowError ? primary.exitCode : 1,
            start ? { cause: error } : undefined,
          );
    failure.artifacts = {
      outcome,
      reportFile: viewer.file,
      logFile: runLog.file,
      ...(tracing ? { traceFile: tracePath } : {}),
      stats: {
        compilerCalls: report.compilerCalls,
        navigationModelCalls: report.navigationModelCalls,
        judgments: report.judgments,
      },
    };
    await runLog.write(
      `Result: ${outcome.verdict}\n${outcome.summary} ${outcome.guidance}\n${failure.code}: ${failure.message}\n`,
    );
    throw failure;
  } finally {
    if (tracing) {
      try {
        await mkdir(path.dirname(tracePath), { recursive: true });
        await surfaceOf(engine)!.context().tracing.stop({ path: tracePath });
        log(`Trace: ${tracePath}\n`);
      } catch (error) {
        log(`Trace could not be saved: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      }
    }
    try {
      await host.close();
      if (succeeded && recordings && !strict) {
        await recordings.savePlan(plan, explored);
        const count = await recordings.publish();
        log(`Recorded ${count} updated e2e lock entries.\n`);
      }
      if (succeeded) {
        await viewer.finish('passed');
        watch?.done('passed', viewer.file);
      }
    } catch (error) {
      const failure =
        error instanceof FlowError
          ? error
          : new FlowError('RUN_CLEANUP_FAILED', redact(error instanceof Error ? error.message : String(error)), 1);
      if (succeeded) {
        const detail = failure.message;
        await viewer.add(
          {
            source: path.relative(ws.root, flow.path),
            line: 0,
            text: 'Lock publication failed',
            kind: 'run',
            status: 'failed',
            detail,
          },
          async () => {
            throw new Error('Browser is closed');
          },
        );
        await viewer.finish('failed', outcomes.cleanup);
        watch?.done('inconclusive', viewer.file);
      }
      if (!succeeded) {
        log(`Cleanup also failed: ${failure.message}\n`);
      } else {
        failure.artifacts = {
          outcome: outcomes.cleanup,
          reportFile: viewer.file,
          logFile: runLog.file,
          ...(tracing ? { traceFile: tracePath } : {}),
          stats: {
            compilerCalls: report.compilerCalls,
            navigationModelCalls: report.navigationModelCalls,
            judgments: report.judgments,
          },
        };
        await runLog.write(`Result: inconclusive\n${failure.code}: ${failure.message}\n`);
        throw failure;
      }
    } finally {
      try {
        await recordings?.close();
      } catch (error) {
        log(`Could not remove staged recordings: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      }
      await runLog.flush();
    }
  }
}
