import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { MaestroOptions } from './agent-maestro.js';
import { agentSpec, digest, redactor, relative, reviewedSpec, type SourceFile, validatePlan } from './agent-plan.js';
import type { WebHost } from './agent-run.js';
import { verifiedPlans } from './agent-verify.js';
import { executeReviewed } from './agent-watch.js';
import { FlowError, type Workspace } from './model.js';
import { proposeChecks, requireOutcomeReview, reviewOutcomes } from './outcome-review.js';
import type { OutcomeOptions } from './outcomes.js';
import {
  createCase,
  driverContract,
  forkCase,
  listCases,
  publishPlan,
  type SuiteDriver,
  saveCase,
  suiteDrivers,
  suitePlan,
} from './suite.js';
import type { WatchAuthor } from './suite-authors.js';
import { Watch } from './watch.js';
import { loadWorkspace } from './workspace.js';

export type SuiteWatchOptions = MaestroOptions &
  OutcomeOptions & {
    root?: string;
    headed?: boolean;
    mode?: 'heal' | 'strict';
    withWeb?: WebHost;
    driver?: SuiteDriver;
    author?: string;
    authors?: Record<string, WatchAuthor>;
  };

const flow = z.string().min(1);
const content = z.string().max(100000);
const revision = z.string();
const snapshot = z.string();
const approval = z.string().optional();
const commands = z.discriminatedUnion('type', [
  z.object({ type: z.literal('refresh') }),
  z.object({ type: z.literal('select'), flow }),
  z.object({ type: z.literal('create'), flow, content }),
  z.object({ type: z.literal('fork'), flow, to: flow, revision }),
  z.object({ type: z.literal('configure'), driver: z.string(), author: z.string(), snapshot }),
  z.object({ type: z.literal('save'), flow, content, revision, snapshot, approval }),
  z.object({ type: z.literal('propose'), flow, snapshot }),
  z.object({ type: z.literal('review'), flow, snapshot, approval }),
  z.object({ type: z.literal('generate'), flow, snapshot, approval }),
  z.object({ type: z.literal('run'), flows: z.array(flow).nonempty(), snapshot }),
]);

type Case = ReturnType<typeof listCases>[number] & {
  status: string;
  plan?: string;
  problem?: string;
  files?: string[];
  message?: string;
  evidenceFile?: string;
  report?: string;
};
type Batch = { flows: string[]; status: 'running' | 'passed' | 'failed' | 'inconclusive' | 'stopped' };
type View = ReturnType<Watch['caseResult']>;
type Command = z.infer<typeof commands>;

function describe(error: unknown) {
  return error instanceof Error ? error.message : 'Unexpected suite error.';
}

function inputsFor(ws: Workspace, driver: SuiteDriver, spec: ReturnType<typeof agentSpec>) {
  return digest(JSON.stringify([ws.config, spec.dependencies, driver]));
}

// A review covers the exact native files and the settings the runner will read.
// Changing the author alone does not change either of these.
async function inspect(ws: Workspace, id: string, driver: SuiteDriver, options: SuiteWatchOptions) {
  const files: SourceFile[] = [];
  const file = driver === 'native' ? undefined : suitePlan(ws, id, driver);
  const spec = agentSpec(ws, id);
  const inputs = inputsFor(ws, driver, spec);
  let proof: 'pending' | 'approved' | 'stale' | undefined;
  const plain = !spec.items.some((item) => item.assertion);
  try {
    const saved = await reviewOutcomes(ws, id);
    if (saved.proof) proof = saved.staleProof ? 'stale' : saved.required ? 'pending' : 'approved';
    if (driver === 'native' && (!plain || proof))
      throw new Error('Use Playwright or e2e for independent outcome checks.');
    if (driver === 'native') await requireOutcomeReview(ws, id);
    const plan = file ? await validatePlan(ws, file, files) : undefined;
    if (plan && (plan.flow !== id || plan.driver !== driver))
      throw new FlowError('INVALID_PLAN', 'The plan belongs to another case or driver.');
    const hash = plan && digest(JSON.stringify(plan));
    const host = driver === 'maestro' ? 'withMaestro' : 'withWeb';
    const error =
      plan?.injection && !options[host] ? 'A paired injection plan requires a ' + host + ' host.' : undefined;
    return { file, inputs, plan, files, hash, error, proof, plain };
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'Missing plan or source. Generate or import a plan for this driver.'
        : describe(error);
    return { file, inputs, plan: undefined, files: [], hash: undefined, error: reason, proof, plain };
  }
}

type Review = Awaited<ReturnType<typeof inspect>>;

function summarize(item: Case, result: View) {
  const { status, message, evidenceFile, report } = result;
  Object.assign(item, { status, message, evidenceFile, report });
}

export class SuiteSession {
  private readonly authors: Map<string, WatchAuthor>;
  private reviewed = new Map<string, Review>();
  private readonly history = new Map<string, { inputs: string; hash?: string; error?: string; result?: View }>();
  private readonly verified = new Set<string>();
  private selected: string | null = null;
  private cases: Case[] = [];
  private driver: SuiteDriver;
  private author: string;
  private snapshot = randomUUID();
  private batch?: Batch;
  private busy = false;
  pending?: Promise<object>;

  constructor(
    private ws: Workspace,
    private watch: Watch,
    private options: SuiteWatchOptions,
  ) {
    this.authors = new Map(Object.entries(options.authors ?? {}));
    this.driver = options.driver ?? 'native';
    this.author = options.author ?? this.authors.keys().next().value ?? '';
    this.configure(this.driver, this.author);
  }

  get running() {
    return this.batch?.status === 'running';
  }

  get state() {
    return {
      snapshot: this.snapshot,
      flowsDir: relative(this.ws.root, this.ws.config.flowsDir),
      selected: this.selected,
      busy: this.busy,
      running: this.running,
      cases: this.cases,
      driver: this.driver,
      author: this.author,
      drivers: suiteDrivers,
      authors: [...this.authors.keys()].map((id) => ({ id, label: id })),
      canPropose:
        this.selected &&
        this.reviewed.get(this.selected)?.plain &&
        this.driver !== 'native' &&
        this.driver !== 'maestro' &&
        !!this.authors.get(this.author)?.propose,
      proof: this.selected && this.reviewed.get(this.selected)?.proof,
      canGenerate: this.driver !== 'native' && this.authors.has(this.author),
      run: this.batch,
    };
  }

  source() {
    if (!this.selected) return;
    const content = agentSpec(this.ws, this.selected).source;
    return { flow: this.selected, content, revision: digest(content) };
  }

  private configure(driver: string, author: string) {
    const selected = suiteDrivers.find((entry) => entry.id === driver);
    if (!selected || (!this.authors.has(author) && (author || this.authors.size)))
      throw new Error('Unknown coding agent or test driver.');
    if (this.driver !== driver) this.batch = undefined;
    this.driver = selected.id;
    this.author = author;
  }

  private key(id: string) {
    return this.driver + '/' + id;
  }

  async refresh(ws: Workspace, selected?: string | null) {
    relative(ws.root, ws.config.flowsDir);
    const cases = listCases(ws);
    const reviews = new Map<string, Review>();
    const rows: Case[] = [];
    for (const entry of cases) {
      const review = await inspect(ws, entry.flow, this.driver, this.options);
      const row: Case = {
        ...entry,
        plan: review.file,
        problem: review.error,
        status: 'idle',
        files: review.files.map((f) => f.path),
      };
      const key = this.key(entry.flow);
      const past = this.history.get(key);
      if (past && past.inputs === review.inputs && past.hash === review.hash && past.error === review.error) {
        if (past.result) summarize(row, past.result);
        else row.status = 'skipped';
      } else this.history.delete(key);
      rows.push(row);
      reviews.set(entry.flow, review);
    }
    for (const { flow } of this.cases) {
      if (!reviews.has(flow)) for (const driver of suiteDrivers) this.history.delete(driver.id + '/' + flow);
    }
    if (
      this.batch &&
      (rows.length !== this.cases.length || this.batch.flows.some((flow) => !this.history.has(this.key(flow))))
    )
      this.batch = undefined;
    this.ws = ws;
    this.watch.setRedactor(redactor(ws));
    this.cases = rows;
    this.reviewed = reviews;
    const id = selected && reviews.has(selected) ? selected : cases[0]?.flow;
    if (id) this.focus(id);
    else {
      this.watch.title = 'Test suite';
      this.selected = null;
      this.watch.waiting('waiting', 'Create a Markdown test case to get started.');
    }
  }

  private focus(id: string) {
    this.selected = id;
    const spec = agentSpec(this.ws, id);
    this.watch.title = spec.frontmatter.name!;
    const review = this.reviewed.get(id)!;
    this.watch.waiting('waiting', review.error ?? '', spec.items);
    if (review.plan) this.watch.review(review.plan, review.files, this.verified.has(review.hash!));
    else if (this.driver === 'native' && !review.error) this.watch.plan(spec.items);
    if (!this.running) {
      const saved = this.history.get(this.key(id));
      if (saved?.result) this.watch.restoreCase(saved.result);
    }
  }

  async command(raw: unknown) {
    const parsed = commands.safeParse(raw);
    if (!parsed.success) throw new Error('Invalid suite command.');
    if (this.busy) throw new Error('Wait for the current operation to finish.');
    const cmd = parsed.data;
    if ('snapshot' in cmd && cmd.snapshot !== this.snapshot)
      throw new Error('The suite changed. Review the latest selection before continuing.');
    if (cmd.type === 'run') {
      if (new Set(cmd.flows).size !== cmd.flows.length || cmd.flows.some((f) => !this.reviewed.has(f)))
        throw new Error('Select each existing case once.');
    }
    this.busy = true;
    this.snapshot = randomUUID();
    this.pending = this.perform(cmd).finally(() => {
      this.busy = false;
      this.watch.emit();
    });
    if (cmd.type === 'run') {
      this.pending.catch((error) => this.watch.fail(error));
      return {};
    }
    return this.pending;
  }

  private async perform(cmd: Command) {
    if (cmd.type === 'run') return this.run(cmd.flows);
    this.watch.emit();
    const ws = await loadWorkspace(this.ws.root);
    let selected = this.selected;
    if (cmd.type === 'refresh') {
      await this.refresh(ws, selected);
      return {};
    }
    if (cmd.type === 'configure') {
      this.configure(cmd.driver, cmd.author);
    } else if (cmd.type === 'select') {
      if (!listCases(ws).some((c) => c.flow === cmd.flow)) throw new Error('Select an existing case.');
      selected = cmd.flow;
    } else if (cmd.type === 'create') {
      await createCase(ws, cmd.flow, cmd.content);
      selected = cmd.flow;
    } else {
      if (selected !== cmd.flow) throw new Error('The selected case changed.');
      if (cmd.type === 'review' || cmd.type === 'propose') {
        const spec = agentSpec(ws, cmd.flow);
        const selected = this.reviewed.get(cmd.flow);
        if (inputsFor(ws, this.driver, spec) !== selected?.inputs)
          throw new Error('The case or context changed. Reopen the case before reviewing.');
        if (cmd.type === 'propose') {
          const propose = this.authors.get(this.author)?.propose;
          if (!propose || !this.state.canPropose)
            throw new Error('Choose a web driver and an author that supports proposals.');
          const redact = redactor(ws);
          if (
            [spec.source, ...spec.contexts.map((c) => c.source), ...spec.skills.map((c) => c.source)].some(
              (text) => redact(text) !== text,
            )
          )
            throw new Error('Remove declared secret values before proposing checks.');
          const proof = await propose(spec);
          const current = await loadWorkspace(ws.root);
          if (inputsFor(current, this.driver, agentSpec(current, cmd.flow)) !== selected.inputs)
            throw new Error('The case or context changed during proposal. Reopen the case.');
          await proposeChecks(current, cmd.flow, proof);
          await this.refresh(current, cmd.flow);
        }
        await this.watch.outcomes.review(ws, cmd.flow, cmd.type === 'review' ? cmd.approval : undefined);
      } else if (cmd.type === 'save') {
        const current = agentSpec(ws, cmd.flow).source;
        if (digest(current) !== cmd.revision)
          throw new Error('File changed since it was opened. Reload before saving.');
        const confirm = await this.watch.outcomes.check({
          ws,
          flow: cmd.flow,
          current,
          content: cmd.content,
          action: 'save',
          approval: cmd.approval,
        });
        await saveCase(ws, cmd.flow, cmd.content, cmd.revision);
        try {
          await confirm?.();
        } catch (error) {
          await this.refresh(await loadWorkspace(ws.root), selected);
          throw new Error('Markdown saved. Could not record approval. ' + describe(error));
        }
      } else if (cmd.type === 'fork') {
        await forkCase(ws, cmd.flow, cmd.to, cmd.revision);
        selected = cmd.to;
      } else await this.generate(ws, cmd.flow, cmd.approval);
    }
    const reload = cmd.type !== 'select' && cmd.type !== 'configure';
    if (reload) this.batch = undefined;
    await this.refresh(reload ? await loadWorkspace(ws.root) : ws, selected);
    return cmd.type === 'save' ? { revision: digest(cmd.content) } : {};
  }

  private async generate(ws: Workspace, id: string, approval?: string) {
    const author = this.authors.get(this.author);
    if (!author || this.driver === 'native') throw new Error('Select a driver and a registered coding agent.');
    const checkInputs = (current: Workspace) => {
      const spec = agentSpec(current, id);
      if (inputsFor(current, this.driver, spec) !== this.reviewed.get(id)?.inputs)
        throw new Error('The case, context or target changed. Reopen this case before generation.');
      return spec;
    };
    const spec = checkInputs(ws);
    const confirm = await this.watch.outcomes.check({
      ws,
      flow: id,
      current: spec.source,
      content: spec.source,
      action: 'generate',
      approval,
    });
    await confirm?.();
    const { items } = await reviewedSpec(ws, id);
    this.watch.waiting('preparing', 'Generating a plan…', items);
    const input: Parameters<WatchAuthor>[0] = {
      root: ws.root,
      flow: id,
      content: spec.source,
      items,
      driver: this.driver,
      contract: driverContract(this.driver),
      action: (detail, item) => this.watch.action(detail, item),
      log: (message) => this.watch.log(message),
    };
    try {
      const file = await author(input);
      checkInputs(await loadWorkspace(ws.root));
      const hash = verifiedPlans.get(input);
      await publishPlan(ws, id, this.driver, file, hash);
      if (hash) this.verified.add(hash);
    } catch (error) {
      this.watch.waiting('failed', describe(error), spec.items);
      const known = this.reviewed.get(id);
      if (known?.plan) this.watch.review(known.plan, known.files, this.verified.has(known.hash!));
      throw error;
    }
  }

  private async run(flows: string[]) {
    const ids = new Set(flows);
    const queue = this.cases.filter((c) => ids.has(c.flow));
    const batch: Batch = { flows: queue.map((c) => c.flow), status: 'running' };
    this.batch = batch;
    this.watch.resetSignal();
    for (const item of queue) {
      item.status = 'queued';
      item.message = item.report = item.evidenceFile = undefined;
      this.history.delete(this.key(item.flow));
    }
    for (const item of queue) {
      const bound = this.reviewed.get(item.flow)!;
      const { inputs, hash, error } = bound;
      if (this.watch.signal.aborted) {
        item.status = 'skipped';
        this.history.set(this.key(item.flow), { inputs, hash, error });
        continue;
      }
      item.status = 'running';
      this.focus(item.flow);
      this.watch.beginCase();
      try {
        const ws = await loadWorkspace(this.ws.root);
        const current = await inspect(ws, item.flow, this.driver, this.options);
        if (bound.error || current.error) throw new Error(current.error ?? bound.error);
        if (current.inputs !== bound.inputs || current.hash !== bound.hash)
          throw new Error('The case or its plan changed since review. Reopen the case before running.');
        this.watch.signal.throwIfAborted();
        if (this.options.headed) ws.config.target.headless = false;
        if (current.plan && current.file) {
          await executeReviewed(ws, current.plan, this.watch, { ...this.options, planFile: current.file });
        } else {
          if (ws.config.execution.runtime !== 'e2e')
            throw new FlowError('UNSUPPORTED_RUNTIME', 'Native Watch requires execution.runtime: e2e');
          const { runE2E } = await import('./e2e-runner.js');
          await runE2E(
            ws,
            ws.flows.find((f) => f.path === path.resolve(ws.root, item.flow))!,
            this.options.mode ?? 'heal',
            this.watch,
          );
        }
      } catch (error) {
        if (bound.proof) this.watch.inconclusive(describe(error));
        else this.watch.fail(error);
      }
      if (this.watch.signal.aborted) this.watch.done('stopped');
      const result = this.watch.caseResult();
      summarize(item, result);
      this.history.set(this.key(item.flow), { inputs, hash, error, result });
    }
    batch.status = this.watch.signal.aborted
      ? 'stopped'
      : queue.some((c) => c.status === 'failed')
        ? 'failed'
        : queue.every((c) => c.status === 'passed')
          ? 'passed'
          : 'inconclusive';
    return {};
  }
}

export async function watchSuite(options: SuiteWatchOptions = {}) {
  const ws = await loadWorkspace(path.resolve(options.root ?? '.'));
  const watch = new Watch('', 'Test suite', ws.config.ai);
  const suite = new SuiteSession(ws, watch, options);
  watch.setSuite(suite);
  await suite.refresh(ws);
  return {
    url: await watch.start(),
    close: () => watch.close(),
    async createCase(flow: string, content: string) {
      await suite.command({ type: 'create', flow, content });
    },
    async refresh() {
      await suite.command({ type: 'refresh' });
    },
  };
}
