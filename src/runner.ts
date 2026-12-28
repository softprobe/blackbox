import { randomBytes, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { modelFor, providerOptionsFor } from './ai-provider.js';
import { WebDriver } from './driver.js';
import { assertFresh, commitLocks, getLock, hashes, readLocks } from './lock.js';
import {
  type Action,
  type Assertion,
  actionSchema,
  assertionSchema,
  type Document,
  FlowError,
  type Lock,
  type LockedStep,
  type ValueSource,
  valueSchema,
  type Workspace,
} from './model.js';
import { requireOutcomeReview } from './outcome-review.js';
import { validateOutcomes } from './outcomes.js';
import { RunLog } from './run-log.js';
import { contextsFor } from './workspace.js';

export type Mode = 'strict' | 'heal' | 'record' | 'off';
const bindingStepSchema = z.union([
  z.object({ kind: z.literal('actions'), text: z.string() }),
  z.object({ kind: z.literal('skill'), text: z.string(), name: z.string(), inputs: z.record(z.string(), valueSchema) }),
  z.object({ kind: z.literal('visual'), text: z.string(), claim: z.string() }),
]);
const bindingSchema = z.object({
  steps: z.array(bindingStepSchema),
  setup: z.array(bindingStepSchema).default([]),
  teardown: z.array(bindingStepSchema).default([]),
});
const decisionSchema = z.object({
  decision: z.enum(['action', 'done', 'blocked']),
  action: actionSchema.nullish(),
  reason: z.string().nullish(),
});
const compiledSchema = z.object({ assertions: z.array(assertionSchema) });
export class Runner {
  private locks: Record<string, Lock> = {};
  private updates = new Map<Document, Lock>();
  private secrets = new Map<string, string>();
  private values = new Map<string, string>();
  private calls = 0;
  private active: string[] = [];
  private driver: WebDriver;
  private readonly tracePath: string;
  private readonly runLog: RunLog;
  private tracingStarted = false;
  constructor(
    private ws: Workspace,
    private mode: Mode,
    private modelOverride?: (prompt: string, kind: 'compiler' | 'explorer' | 'judge') => Promise<unknown>,
  ) {
    this.tracePath = path.join(ws.root, ws.config.artifactsDir, `run-${randomUUID()}`, 'trace.zip');
    this.runLog = new RunLog(path.join(path.dirname(this.tracePath), 'run.log'));
    this.driver = new WebDriver(ws.config, this.tracePath);
  }
  private redact(s: string) {
    for (const [key, value] of this.secrets) if (value) s = s.split(value).join(`[REDACTED:${key}]`);
    return s;
  }
  private async model<T>(
    schema: z.ZodType<T>,
    prompt: string,
    kind: 'compiler' | 'explorer' | 'judge' = 'compiler',
  ): Promise<T> {
    if (this.mode === 'strict' && kind !== 'judge')
      throw new FlowError('STRICT_MODEL_CALL', 'Strict mode cannot call a navigation model', 3);
    const model =
      kind === 'explorer'
        ? this.ws.config.ai.explorerModel
        : kind === 'judge'
          ? this.ws.config.ai.judgeModel
          : this.ws.config.ai.compilerModel;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (++this.calls > this.ws.config.ai.maxModelCallsPerFlow)
        throw new FlowError('EXPLORE_BUDGET_EXCEEDED', 'Model call budget exceeded', 1);
      const guidance = attempt
        ? '\nYour previous response did not match the required schema. Every locator requires a role and a name string. Use an empty name for unnamed elements. Return only supported kinds and fields.'
        : '';
      try {
        const input = this.redact(prompt + guidance);
        const output = this.modelOverride
          ? schema.parse(await this.modelOverride(input, kind))
          : (
              await generateText({
                model: modelFor(this.ws.config.ai, model),
                output: Output.object({ schema }),
                ...(providerOptionsFor(this.ws.config.ai)
                  ? { providerOptions: providerOptionsFor(this.ws.config.ai) }
                  : {}),
                prompt: input,
              })
            ).output;
        if (this.redact(JSON.stringify(output)) !== JSON.stringify(output)) throw new Error('Model returned a secret');
        return output;
      } catch (e) {
        const invalid = e instanceof z.ZodError || NoObjectGeneratedError.isInstance(e);
        if (invalid && attempt === 0) continue;
        throw new FlowError(
          'MODEL_ERROR',
          invalid ? 'Model output did not match the required schema' : this.redact(String(e)),
          1,
        );
      }
    }
    throw new FlowError('MODEL_ERROR', 'Model output did not match the required schema', 1);
  }
  private async value(v: ValueSource, doc: Document, inputs: Record<string, ValueSource>): Promise<string> {
    switch (v.type) {
      case 'literal':
        return v.value;
      case 'secret': {
        const value = this.secrets.get(v.envKey);
        if (!value) throw new FlowError('CONFIG_SECRET_MISSING', `Secret not declared or missing: ${v.envKey}`);
        return value;
      }
      case 'skill_input': {
        const source = inputs[v.inputName];
        if (!source) throw new FlowError('SKILL_INPUT_MISSING', `Missing input ${v.inputName}`);
        return this.value(source, doc, {});
      }
      case 'asset_path': {
        if (path.basename(v.filename) !== v.filename) throw new FlowError('ASSET_NOT_FOUND', 'Invalid asset filename');
        for (const base of [
          path.join(path.dirname(this.rootFlow.path), 'assets'),
          path.join(path.dirname(doc.path), 'assets'),
          path.resolve(this.ws.root, this.ws.config.flowsDir, 'assets'),
        ]) {
          const p = path.join(base, v.filename);
          try {
            await access(p);
            return p;
          } catch {}
        }
        throw new FlowError('ASSET_NOT_FOUND', `Asset not found: ${v.filename}`);
      }
      case 'generator': {
        const k = JSON.stringify(v);
        let value = this.values.get(k);
        if (!value) {
          switch (v.fn) {
            case 'unique_email':
              value = `uwright-${randomUUID()}@example.test`;
              break;
            case 'unique_uuid':
              value = randomUUID();
              break;
            case 'unique_string':
              value = randomBytes(12).toString('hex');
              break;
            case 'unique_phone':
              value = `555${String(Math.floor(Math.random() * 10000000)).padStart(7, '0')}`;
              break;
            case 'today_yyyy_mm_dd':
              value = new Date().toISOString().slice(0, 10);
              break;
            case 'timestamp_iso':
              value = new Date().toISOString();
          }
          this.values.set(k, value);
        }
        return value;
      }
    }
  }
  private rootFlow!: Document;
  private async executeAction(action: Action, doc: Document, inputs: Record<string, ValueSource>) {
    let value: string | undefined;
    if ('valueSource' in action) value = await this.value(action.valueSource, doc, inputs);
    await this.driver.action(action, value);
  }
  private async explore(
    text: string,
    doc: Document,
    inputs: Record<string, ValueSource>,
    prefix: Action[] = [],
  ): Promise<Action[]> {
    const actions = [...prefix];
    const seen = new Set<string>();
    let feedback = '';
    for (let i = 0; i < this.ws.config.ai.maxStepsPerExplore; i++) {
      const observed = await this.driver.observe();
      const tree = this.redact(observed);
      const prompt = `You control a browser to accomplish exactly the current goal, not later steps.
Return done immediately once that goal is accomplished.
Return one action at a time.
Use accessible role and name exactly as shown.
If a role in the accessibility tree has no quoted accessible name, its name is the empty string, even if adjacent text describes it.
When identical roles and names appear more than once, use nth with a zero-based index in tree order.
For a select action use an option label or value.
Never place secret values in output.
Use {type:"secret",envKey:"NAME"} for secrets, {type:"skill_input",inputName:"name"} for inputs, {type:"asset_path",filename:"..."} for uploads, and generator values when appropriate.
Configured base URL: ${this.ws.config.target.baseUrl}
Current URL: ${this.driver.page.url()}
Use the configured base URL for the home page. Do not invent a domain.
Goal: ${text}
Actions already executed for this goal: ${JSON.stringify(actions)}
Previous rejected action: ${feedback}
Inputs: ${JSON.stringify(inputs)}
Declared secrets: ${[...this.secrets.keys()].join(', ')}
Context and guardrails: ${contextsFor(this.ws, doc)
        .map((x) => x.source)
        .join('\n')}
Flow or skill context: ${doc.source}
Current page: ${tree}`;
      const decision = await this.model(decisionSchema, prompt, 'explorer');
      if (process.env.UWRIGHT_DEBUG === '1')
        await this.runLog.write(
          this.redact(`Explorer ${JSON.stringify(decision)}${feedback ? `; feedback: ${feedback}` : ''}\n`),
        );
      if (decision.decision === 'done') return actions;
      if (decision.decision === 'blocked') {
        if (await this.driver.waitForChange(observed)) continue;
        throw new FlowError('EXPLORATION_BLOCKED', this.redact(decision.reason ?? 'Blocked'), 1);
      }
      if (!decision.action) throw new FlowError('MODEL_ERROR', 'Explorer returned action without an action', 1);
      const signature = JSON.stringify([tree, decision.action]);
      if (seen.has(signature)) {
        feedback = `The action ${JSON.stringify(decision.action)} was already tried without progress. Choose a different action or report done.`;
        continue;
      }
      seen.add(signature);
      try {
        await this.executeAction(decision.action, doc, inputs);
        actions.push(decision.action);
        feedback = '';
      } catch (e) {
        if (!(e instanceof FlowError) || e.code !== 'CACHE_STALE') throw e;
        feedback = this.redact(
          `${JSON.stringify(decision.action)} failed: ${e.message}. Use only the exact role and accessible name in the current tree, with nth for duplicate unnamed elements.`,
        );
      }
    }
    throw new FlowError('EXPLORE_BUDGET_EXCEEDED', `Step budget exceeded: ${text}`, 1);
  }
  private async bind(doc: Document): Promise<Pick<Lock, 'steps' | 'setup' | 'teardown'>> {
    const sections = {
      steps: doc.sections.steps ?? [],
      setup: doc.sections.setup ?? [],
      teardown: doc.sections.teardown ?? [],
    };
    const result = await this.model(
      bindingSchema,
      `Bind each numbered source item in order to exactly one step.
For ordinary steps, return {kind:"actions",text}.
For a skill call, return {kind:"skill",text,name,inputs}.
For a visual check, return {kind:"visual",text,claim}.
Do not invent steps or browser actions.
Use skill_input, literal, generator, secret, or asset_path value sources.

Sections: ${JSON.stringify(sections)}
Document context: ${doc.source}
Skills: ${JSON.stringify(this.ws.skills.map((s) => s.frontmatter))}
Context: ${contextsFor(this.ws, doc)
        .map((d) => d.source)
        .join('\n')}`,
    );
    const bindSection = (key: 'steps' | 'setup' | 'teardown'): LockedStep[] => {
      if (result[key].length !== sections[key].length)
        throw new FlowError('MODEL_ERROR', `Binder returned wrong number of ${key} steps`, 1);
      return result[key].map((step, i) => {
        const text = sections[key][i]!.text;
        return step.kind === 'actions' ? { kind: 'actions', text, actions: [] } : { ...step, text };
      });
    };
    return { steps: bindSection('steps'), setup: bindSection('setup'), teardown: bindSection('teardown') };
  }
  private async outcomes(doc: Document): Promise<Assertion[]> {
    const bullets = doc.sections[doc === this.rootFlow ? 'expected outcome' : 'postconditions'] ?? [];
    const result = await this.model(
      compiledSchema,
      `Compile every outcome to exactly one deterministic assertion for the current page.
For an outcome requiring a matching element, set locator.nth to 0.
For a visible button, use locator_state.
Each locator must include role and name strings, even when the name is empty.
Do not copy changing request or response values into assertions.
Verify the full claim, not merely a heading.
If supported deterministic assertions cannot verify the claim, use visual_judge_fallback.

Outcomes: ${JSON.stringify(bullets)}
Page: ${await this.driver.observe()}`,
    );
    if (result.assertions.length !== bullets.length)
      throw new FlowError('EXPECTED_OUTCOME_FAILED', 'Every outcome must compile to one assertion', 1);
    return result.assertions;
  }
  private async judge(claim: string): Promise<boolean> {
    if (this.secrets.size)
      throw new FlowError('VISUAL_SECRET_UNSAFE', 'Cannot send a screenshot to a model when secrets are declared', 1);
    if (++this.calls > this.ws.config.ai.maxModelCallsPerFlow)
      throw new FlowError('EXPLORE_BUDGET_EXCEEDED', 'Model call budget exceeded', 1);
    const schema = z.object({
      verdict: z.enum(['holds', 'fails', 'inconclusive']),
      evidence: z.string(),
      confidence: z.number().min(0).max(1),
    });
    const image = await this.driver.page.screenshot({ type: 'png' });
    const text = this.redact(
      `Judge only whether this claim holds. Return your verdict, evidence and confidence. Claim: ${claim}\nCurrent accessibility tree: ${await this.driver.observe()}`,
    );
    const result = await generateText({
      model: modelFor(this.ws.config.ai, this.ws.config.ai.judgeModel),
      output: Output.object({ schema }),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text },
            { type: 'image', image },
          ],
        },
      ],
    });
    await this.runLog.write('Visual judge invoked. Screenshots and traces may contain secrets.\n');
    return result.output.verdict === 'holds' && result.output.confidence >= 0.75;
  }
  private async verify(assertions: Assertion[], skill: boolean) {
    for (const a of assertions) {
      if (!(a.kind === 'visual_judge_fallback' ? await this.judge(a.claim) : await this.driver.assertion(a)))
        throw new FlowError(
          skill ? 'SKILL_POSTCONDITION_FAILED' : 'EXPECTED_OUTCOME_FAILED',
          `Failed assertion: ${JSON.stringify(a)}`,
          1,
        );
    }
  }
  private async steps(steps: LockedStep[], doc: Document, inputs: Record<string, ValueSource>) {
    for (const step of steps) {
      if (step.kind === 'visual') {
        if (!(await this.judge(step.claim)))
          throw new FlowError('VISUAL_CHECK_FAILED', `Visual check failed: ${step.text}`, 1);
        continue;
      }
      if (step.kind === 'skill') {
        const skill = this.ws.skills.find((s) => s.frontmatter.name === step.name);
        if (!skill) throw new FlowError('SKILL_NOT_FOUND', `Unknown skill ${step.name}`);
        const bound: Record<string, ValueSource> = {};
        for (const [key, value] of Object.entries(step.inputs)) {
          if (value.type === 'skill_input') {
            const parent = inputs[value.inputName];
            if (!parent) throw new FlowError('SKILL_INPUT_MISSING', `Missing input ${value.inputName}`);
            bound[key] = parent;
          } else bound[key] = value;
        }
        await this.executeDoc(skill, bound);
        continue;
      }
      let i = 0;
      try {
        for (; i < step.actions.length; i++) await this.executeAction(step.actions[i]!, doc, inputs);
      } catch (e) {
        if (this.mode !== 'heal' || !(e instanceof FlowError) || e.code !== 'CACHE_STALE') throw e;
        step.actions = await this.explore(step.text, doc, inputs, step.actions.slice(0, i));
        continue;
      }
      if (step.actions.length === 0) {
        if (this.mode === 'strict') throw new FlowError('LOCK_INVALID', 'Empty locked step', 3);
        step.actions = await this.explore(step.text, doc, inputs);
      }
    }
  }
  private async executeDoc(doc: Document, inputs: Record<string, ValueSource> = {}): Promise<void> {
    const name = doc.frontmatter.name ?? doc.path;
    if (this.active.includes(name))
      throw new FlowError('SKILL_CIRCULAR_DEPENDENCY', `Skill cycle: ${[...this.active, name].join(' -> ')}`);
    this.active.push(name);
    try {
      for (const input of doc.frontmatter.inputs) {
        if (!inputs[input.name] && input.default !== undefined)
          inputs[input.name] = { type: 'literal', value: input.default };
        if (input.required && !inputs[input.name])
          throw new FlowError('SKILL_INPUT_MISSING', `Missing input ${input.name}`);
      }
      let lock =
        this.mode === 'record' || this.mode === 'off'
          ? undefined
          : (this.updates.get(doc) ?? getLock(this.ws, this.locks, doc));
      if (this.mode === 'strict') assertFresh(this.ws, lock, doc);
      if (lock && this.mode === 'heal') {
        try {
          assertFresh(this.ws, lock, doc);
        } catch {
          lock = undefined;
        }
      }
      if (lock) lock = structuredClone(lock);
      else {
        const b = await this.bind(doc);
        lock = { version: 1, source: doc.path, ...hashes(this.ws, doc), ...b, outcomes: [] };
      }
      let primary: unknown;
      try {
        await this.steps(lock.setup, doc, inputs);
        await this.steps(lock.steps, doc, inputs);
        if (!lock.outcomes.length) lock.outcomes = await this.outcomes(doc);
        await this.verify(lock.outcomes, doc !== this.rootFlow);
      } catch (e) {
        primary = e;
      } finally {
        try {
          await this.steps(lock.teardown, doc, inputs);
        } catch (e) {
          await this.runLog.write(`Teardown failed: ${this.redact(String(e))}\n`);
        }
      }
      if (primary) throw primary;
      if (this.mode !== 'strict' && this.mode !== 'off') this.updates.set(doc, lock);
    } finally {
      this.active.pop();
    }
  }
  async run(doc: Document) {
    const review = await requireOutcomeReview(this.ws, doc.path);
    if (
      review.proof ||
      validateOutcomes((doc.sections['expected outcome'] ?? []).map((item) => item.text)).some(Boolean)
    )
      throw new FlowError('UNSUPPORTED_RUNTIME', 'Use Playwright or e2e for independent web outcome checks.');
    await this.runLog.start();
    await this.runLog.write(`Flow: ${doc.frontmatter.name ?? path.basename(doc.path)}\nMode: ${this.mode}\n`);
    try {
      this.rootFlow = doc;
      for (const d of [doc, ...this.ws.skills, ...this.ws.contexts])
        for (const key of d.frontmatter.secrets) {
          const value = process.env[key];
          if (!value) throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${key}`);
          this.secrets.set(key, value);
        }
      this.locks = await readLocks(this.ws);
      if (this.mode === 'strict') {
        const visited = new Set<string>();
        const preflight = (d: Document) => {
          if (visited.has(d.path)) return;
          visited.add(d.path);
          const l = getLock(this.ws, this.locks, d);
          assertFresh(this.ws, l, d);
          for (const step of [...l!.setup, ...l!.steps, ...l!.teardown])
            if (step.kind === 'skill') {
              const s = this.ws.skills.find((x) => x.frontmatter.name === step.name);
              if (!s) throw new FlowError('SKILL_NOT_FOUND', `Unknown skill ${step.name}`);
              preflight(s);
            }
        };
        preflight(doc);
      }
      await this.driver.start();
      this.tracingStarted = true;
      await this.executeDoc(doc);
      if (this.updates.size) {
        for (const lock of this.updates.values()) {
          const data = JSON.stringify(lock);
          if (this.redact(data) !== data)
            throw new FlowError('SECRET_IN_LOCK', 'Refusing to write a lock containing a secret', 1);
        }
        await commitLocks(this.ws, this.updates, this.locks);
      }
      await this.runLog.write(`Result: passed\nModel calls: ${this.calls}\nUpdated locks: ${this.updates.size}\n`);
      await this.runLog.flush();
      return {
        passed: true,
        modelCalls: this.calls,
        updated: this.updates.size,
        logFile: this.runLog.file,
        tracePath: this.tracePath,
      };
    } catch (e) {
      const failure =
        e instanceof FlowError
          ? new FlowError(e.code, this.redact(e.message), e.exitCode)
          : new FlowError('RUN_FAILED', this.redact(String(e)), 1);
      failure.artifacts = {
        logFile: this.runLog.file,
        ...(this.tracingStarted ? { traceFile: this.tracePath } : {}),
        stats: { modelCalls: this.calls },
      };
      await this.runLog.write(`Result: failed\n${failure.code}: ${failure.message}\n`);
      throw failure;
    } finally {
      await this.driver.stop();
      await this.runLog.flush();
    }
  }
}
