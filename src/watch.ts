import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { Page } from 'playwright';
import { z } from 'zod';
import type { AgentPlan, SourceFile } from './agent-plan.js';
import { withFavicon } from './favicon.js';
import { type Config, FlowError } from './model.js';
import type { OutcomeResult } from './outcomes.js';
import type { SuiteSession } from './suite-watch.js';
import { ReviewRequired, WatchOutcomes } from './watch-outcomes.js';
import { loadWorkspace } from './workspace.js';

const commandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('review'), approval: z.string().optional() }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('start') }),
  z.object({ type: z.literal('rerun') }),
  z.object({
    type: z.literal('suggest'),
    claim: z.string().min(1).max(4000),
    clarification: z.string().min(1).max(4000),
  }),
  z.object({ type: z.literal('click'), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({ type: z.literal('key'), key: z.string().min(1).max(40) }),
  z.object({ type: z.literal('text'), text: z.string().max(4096) }),
  z.object({ type: z.literal('scroll'), delta: z.number().min(-1200).max(1200) }),
  z.object({
    type: z.literal('save'),
    content: z.string().max(100000),
    revision: z.string(),
    approval: z.string().optional(),
  }),
]);
type Item = {
  text: string;
  status: 'running' | 'passed' | 'failed' | 'inconclusive';
  detail?: string;
  outcome?: OutcomeResult;
};
type StepKind = 'step' | 'action' | 'check' | 'skill';
type PlannedItem = {
  id: string;
  parentId?: string;
  text: string;
  section: string;
  kind: StepKind;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'inconclusive';
  proof?: AgentPlan['items'][number]['proof'];
  assertion?: AgentPlan['items'][number]['assertion'];
  requirements?: string[];
  actions: string[];
  detail?: string;
  outcome?: OutcomeResult;
};
type PlanInput = Pick<PlannedItem, 'id' | 'text' | 'section'> & Partial<Pick<PlannedItem, 'parentId' | 'kind'>>;
const hash = (content: string) => createHash('sha256').update(content).digest('hex');

export class Watch {
  readonly outcomes = new WatchOutcomes();
  private readonly token = randomBytes(24).toString('hex');
  private controller = new AbortController();
  get signal() {
    return this.controller.signal;
  }
  private readonly clients = new Set<ServerResponse>();
  private readonly reports = new Map<string, string>();
  private page?: Page;
  private latest?: Buffer;
  private pauseRequested = false;
  private paused = false;
  private resumed?: () => void;
  private viewerConnected?: () => void;
  private connected = false;
  private startRequested = false;
  private started?: () => void;
  private rerun?: () => Promise<void>;
  private origin = '';
  private code?: string;
  private savePlan?: (content: string) => Promise<void>;
  private running?: Promise<void>;
  private suite?: SuiteSession;
  private saving = false;
  private state: {
    status: string;
    current: string;
    items: Item[];
    plan: PlannedItem[];
    ready: boolean;
    message: string;
    logs: string[];
    report?: string;
    generated?: string | null;
    verified?: boolean;
    driver?: AgentPlan['driver'];
    planning?: 'waiting' | 'preparing' | 'failed';
    evidenceFile?: string;
    priorRevision?: boolean;
    driverOnly?: boolean;
    checks?: boolean;
  } = { status: 'starting', current: '', items: [], plan: [], ready: false, message: '', logs: [] };
  private readonly server = createServer((req, res) => {
    void this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  private redact = (value: string) => value;
  constructor(
    private readonly source: string,
    public title: string,
    private readonly ai: Config['ai'],
    private readonly scope?: { root: string; flow: string; generates?: boolean },
  ) {}
  setSuite(suite: SuiteSession) {
    this.suite = suite;
  }
  caseResult() {
    return structuredClone(this.state);
  }
  restoreCase(result: ReturnType<Watch['caseResult']>) {
    this.state = structuredClone(result);
    this.emit();
  }
  beginCase() {
    this.startRequested = true;
    this.state.status = 'running';
    delete this.state.planning;
    this.state.message = '';
    this.emit();
  }
  resetSignal() {
    this.controller = new AbortController();
  }
  setRedactor(redact: (value: string) => string) {
    // Native execution supplies the active case's secrets. A suite already covers every case.
    if (!this.suite?.running) this.redact = redact;
  }
  setRerun(rerun: () => Promise<void>) {
    this.rerun = rerun;
  }
  setPlanSave(save: (content: string) => Promise<void>) {
    this.savePlan = save;
  }
  get active() {
    return ['running', 'paused', 'pause requested', 'stopping'].includes(this.state.status);
  }
  private json(value: unknown) {
    return JSON.stringify(value, (_, v) => (typeof v === 'string' ? this.redact(v) : v));
  }
  waiting(planning: 'waiting' | 'preparing' | 'failed', message: string, items: PlanInput[] = []) {
    this.code = undefined;
    this.startRequested = false;
    this.paused = this.pauseRequested = false;
    this.page = undefined;
    this.latest = undefined;
    if (!this.suite?.running) this.resetSignal();
    this.state = {
      status: 'starting',
      current: '',
      items: [],
      plan: [],
      ready: false,
      planning,
      message: this.redact(message),
      logs: planning === 'failed' ? [...this.state.logs, this.redact(message)] : [],
      generated: null,
    };
    this.plan(items, false);
  }
  showChecks() {
    this.state.checks = true;
    this.emit();
  }
  review(plan: AgentPlan, files: SourceFile[], verified = false) {
    this.code = this.json({ plan, files });
    this.state.generated = hash(JSON.stringify(plan));
    this.state.planning = undefined;
    this.state.driver = plan.driver;
    this.state.driverOnly = plan.items.some((item) => item.kind === 'check' && !item.assertion);
    this.state.verified = verified && !this.state.driverOnly;
    this.state.message = this.state.verified
      ? 'Every item passed verification. Review the code before starting a new run.'
      : 'Review the generated code, then start the test.';
    this.state.checks = !!plan.reviewRevision;
    this.plan(
      plan.items.map(({ id, text, section, kind, proof, assertion }) => ({
        id,
        text,
        section,
        kind,
        ...(proof ? { proof, assertion, requirements: proof.outcomes.map((n) => plan.outcomes![n - 1]!) } : {}),
      })),
    );
  }
  evidence(file: string) {
    this.state.evidenceFile = file;
    this.log('Evidence: ' + file);
  }
  private launch() {
    this.running = this.rerun!().catch((error) => this.fail(error));
  }
  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Watch server failed to bind');
    this.origin = `http://127.0.0.1:${addr.port}`;
    return `${this.origin}/${this.token}/`;
  }
  async close() {
    this.controller.abort();
    this.resumed?.();
    this.started?.();
    await this.running;
    await this.suite?.pending?.catch(() => {});
    for (const client of this.clients) client.end();
    await new Promise<void>((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())));
  }
  async waitForViewer() {
    if (!this.connected && !this.suite)
      await new Promise<void>((resolve) => {
        this.viewerConnected = resolve;
      });
  }
  async waitForStart() {
    if (!this.startRequested && !this.signal.aborted)
      await new Promise<void>((resolve) => {
        this.started = resolve;
      });
    if (this.signal.aborted) throw new Error('Run stopped');
  }
  async attach(page: Page) {
    this.page = page;
    await page.screencast.start({
      size: page.viewportSize() ?? { width: 1280, height: 720 },
      onFrame: (frame) => this.frame(frame.data),
    });
  }
  frame(data: Buffer) {
    if (!data?.length) return;
    this.latest = data;
    const event = `event: frame\ndata: ${data.toString('base64')}\n\n`;
    for (const res of this.clients) if (!res.writableNeedDrain) res.write(event);
  }
  private stateEvent() {
    return `data: ${this.json({ ...this.state, title: this.title, suite: this.suite?.state })}\n\n`;
  }
  emit() {
    const data = this.stateEvent();
    for (const res of this.clients) res.write(data);
  }
  plan(items: PlanInput[], ready = true) {
    this.state.plan = items.map((item) => ({
      ...item,
      kind: item.kind ?? (['expected outcome', 'postconditions'].includes(item.section) ? 'check' : 'step'),
      status: 'pending',
      actions: [],
    }));
    this.state.ready = ready;
    if (ready) delete this.state.planning;
    this.emit();
  }
  async boundary(text: string, id?: string, parentId?: string, kind: StepKind = 'step', section = 'steps') {
    if (this.signal.aborted) throw new Error('Run stopped');
    this.state.current = text;
    let item = this.state.plan.find((item) => item.id === id);
    if (!item && id && parentId) {
      item = { id, parentId, text, section, kind, status: 'pending', actions: [] };
      this.state.plan.push(item);
    }
    if (item) {
      item.status = 'running';
      item.kind = kind;
    }
    if (this.pauseRequested) {
      this.paused = true;
      this.state.status = 'paused';
      this.emit();
      await new Promise<void>((resolve) => {
        this.resumed = resolve;
      });
      if (this.signal.aborted) throw new Error('Run stopped');
    }
    this.state.status = 'running';
    this.emit();
  }
  action(detail: string, id?: string) {
    this.state.message = detail;
    const planned = this.state.plan.find((item) => item.id === id);
    if (planned) planned.actions.push(detail);
    this.emit();
  }
  add(item: Item, id?: string) {
    this.state.items.push(item);
    const planned = this.state.plan.find((entry) => entry.id === id);
    if (planned && item.status !== 'running') {
      planned.status = item.outcome?.status === 'inconclusive' ? 'inconclusive' : item.status;
      planned.detail = item.detail;
      planned.outcome = item.outcome;
    }
    this.state.message = '';
    this.emit();
  }
  log(message: string) {
    this.state.logs.push(this.redact(message).trimEnd());
    this.emit();
  }
  fail(error: unknown) {
    const message = this.redact(
      error instanceof FlowError
        ? `${error.code}: ${error.message}`
        : `ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.stderr.write(`${message}\n`);
    const outcome = error instanceof FlowError ? error.artifacts?.outcome : undefined;
    this.state.message = outcome ? `${outcome.summary} ${outcome.guidance}` : message;
    this.log(message);
    this.done(this.signal.aborted ? 'stopped' : outcome?.verdict === 'inconclusive' ? 'inconclusive' : 'failed');
  }
  inconclusive(reason: string) {
    this.state.message = this.redact(reason);
    this.log(reason);
    this.done('inconclusive');
  }
  done(status: 'passed' | 'failed' | 'inconclusive' | 'stopped', report?: string) {
    this.state.status = status;
    this.state.current = '';
    if (status !== 'passed')
      for (const item of this.state.plan) {
        if (item.status === 'running') item.status = status === 'failed' ? 'failed' : 'skipped';
        else if (item.status === 'pending') item.status = 'skipped';
      }
    if (report) {
      const id = path.basename(path.dirname(report));
      this.reports.set(id, path.dirname(report));
      this.state.report = `report/${id}/index.html`;
    }
    this.emit();
  }
  private reject(res: ServerResponse, error: unknown) {
    if (error instanceof ReviewRequired) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(this.json({ review: { ...error.review, snapshot: this.suite?.state.snapshot } }));
      return;
    }
    res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(this.redact(error instanceof Error ? error.message : 'Watch command failed.'));
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', this.origin);
    const base = `/${this.token}`;
    if (req.method === 'GET' && url.pathname === base) {
      res.writeHead(308, {
        Location: `${base}/${url.search}`,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
      return;
    }
    if (!url.pathname.startsWith(`${base}/`)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && url.pathname === `${base}/`) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(await this.html());
      return;
    }
    if (req.method === 'GET' && url.pathname === `${base}/events`) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      this.clients.add(res);
      res.write(this.stateEvent());
      req.on('close', () => this.clients.delete(res));
      if (this.latest) res.write(`event: frame\ndata: ${this.latest.toString('base64')}\n\n`);
      this.connected = true;
      this.viewerConnected?.();
      return;
    }
    if (
      this.suite &&
      req.method === 'GET' &&
      url.searchParams.has('flow') &&
      url.searchParams.get('flow') !== this.suite.state.selected
    ) {
      res.writeHead(409);
      res.end('Selected case changed.');
      return;
    }
    if (req.method === 'GET' && url.pathname === `${base}/generated`) {
      if (!this.code) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end(this.code);
      return;
    }
    if (req.method === 'GET' && url.pathname === `${base}/source`) {
      if (this.suite) {
        const source = this.suite.source();
        res.writeHead(source ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(this.json(source ?? {}));
        return;
      }
      const content = await readFile(this.source, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: this.savePlan ? this.redact(content) : content, revision: hash(content) }));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith(`${base}/report/`)) {
      const [id, name, extra] = url.pathname.slice(`${base}/report/`.length).split('/');
      const directory = id ? this.reports.get(id) : undefined;
      if (!directory || extra || !name || (name !== 'index.html' && !/^screen-\d+\.png$/.test(name))) {
        res.writeHead(404);
        res.end();
        return;
      }
      const content = await readFile(path.join(directory, name));
      res.writeHead(200, {
        'Content-Type': name.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(content);
      return;
    }
    if (req.method !== 'POST' || url.pathname !== `${base}/command` || req.headers.origin !== this.origin) {
      res.writeHead(403);
      res.end();
      return;
    }
    req.setEncoding('utf8');
    let body = '';
    for await (const part of req) {
      body += String(part);
      if (body.length > 120000) {
        res.writeHead(413);
        res.end();
        return;
      }
    }
    let payload: { type?: string } | null;
    try {
      payload = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end('Expected a JSON command.');
      return;
    }
    if (this.suite) {
      if (!['pause', 'resume', 'stop', 'click', 'key', 'text', 'scroll'].includes(payload?.type ?? '')) {
        try {
          const result = await this.suite.command(payload);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(this.json(result));
        } catch (error) {
          this.reject(res, error);
        }
        return;
      }
      if (
        !this.suite.running ||
        (payload?.type !== 'stop' && (!this.active || this.signal.aborted || this.state.driver === 'maestro'))
      ) {
        res.writeHead(409);
        res.end('This command is unavailable in the current suite state.');
        return;
      }
    }
    const parsed = commandSchema.safeParse(payload);
    if (!parsed.success) {
      res.writeHead(400);
      res.end();
      return;
    }
    const cmd = parsed.data;
    if (this.savePlan) {
      if (
        cmd.type === 'suggest' ||
        (this.state.driver === 'maestro' && ['pause', 'resume'].includes(cmd.type)) ||
        (this.saving && (cmd.type === 'start' || cmd.type === 'rerun')) ||
        (cmd.type === 'save' && (this.active || this.saving)) ||
        (['pause', 'resume', 'stop'].includes(cmd.type) && !this.active)
      ) {
        res.writeHead(409);
        res.end('This command is unavailable in the current plan state.');
        return;
      }
    }
    if (cmd.type === 'review') {
      if (!this.scope || this.active || this.saving) return this.reject(res, new Error('Review is unavailable.'));
      this.saving = true;
      try {
        const ws = await loadWorkspace(this.scope.root);
        await this.outcomes.review(ws, this.scope.flow, cmd.approval);
        this.waiting('waiting', 'Checks approved. Load a matching plan or save again to generate.');
        this.showChecks();
      } catch (error) {
        return this.reject(res, error);
      } finally {
        this.saving = false;
      }
    } else if (cmd.type === 'pause') {
      this.pauseRequested = true;
      this.state.status = 'pause requested';
      this.emit();
    } else if (cmd.type === 'resume') {
      this.pauseRequested = false;
      this.paused = false;
      this.resumed?.();
      this.resumed = undefined;
      this.state.status = 'running';
      this.emit();
    } else if (cmd.type === 'start') {
      if (this.startRequested || this.signal.aborted || this.state.status !== 'starting' || !this.state.ready) {
        res.writeHead(409);
        res.end('The test plan is not ready or the run has already started.');
        return;
      }
      this.startRequested = true;
      this.started?.();
      this.started = undefined;
      this.state.status = 'running';
      this.emit();
      if (this.savePlan) this.launch();
    } else if (cmd.type === 'stop') {
      this.controller.abort();
      this.started?.();
      this.started = undefined;
      this.resumed?.();
      this.resumed = undefined;
      this.state.status = 'stopping';
      this.emit();
    } else if (cmd.type === 'rerun') {
      if (!this.rerun || !['passed', 'failed', 'inconclusive', 'stopped'].includes(this.state.status)) {
        res.writeHead(409);
        res.end('Wait for the current run to finish.');
        return;
      }
      this.controller = new AbortController();
      this.latest = undefined;
      this.pauseRequested = false;
      this.paused = false;
      this.startRequested = true;
      this.state = {
        status: this.savePlan ? 'running' : 'starting',
        generated: this.state.generated,
        checks: this.state.checks,
        driver: this.state.driver,
        driverOnly: this.state.driverOnly,
        current: '',
        items: [],
        ready: false,
        plan: this.state.plan
          .filter((item) => !item.parentId)
          .map((item) => ({
            ...item,
            status: 'pending',
            kind: this.savePlan ? item.kind : item.section === 'expected outcome' ? 'check' : 'step',
            actions: [],
            detail: undefined,
            outcome: undefined,
          })),
        message: 'Starting a new run from the saved Markdown.',
        logs: [],
      };
      this.emit();
      this.launch();
    } else if (cmd.type === 'suggest') {
      const recent = this.state.items.filter((item) => item.status === 'failed').slice(-1);
      try {
        const { generateText, Output } = await import('ai');
        const { modelFor, providerOptionsFor } = await import('./ai-provider.js');
        const output = await generateText({
          model: modelFor(this.ai, this.ai.compilerModel),
          output: Output.object({ schema: z.object({ assertion: z.string() }) }),
          ...(providerOptionsFor(this.ai) ? { providerOptions: providerOptionsFor(this.ai) } : {}),
          prompt: this.redact(
            `Rewrite this test assertion to reflect the user's clarification. Return only the proposed assertion. Preserve its meaning and do not invent page details. If the clarification is unclear, say so in the assertion.

Original assertion: ${cmd.claim}
User clarification: ${cmd.clarification}
Recent failure: ${JSON.stringify(recent)}`,
          ),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ assertion: this.redact(output.output.assertion) }));
        return;
      } catch (error) {
        res.writeHead(502);
        res.end(`Could not suggest wording: ${this.redact(error instanceof Error ? error.message : String(error))}`);
        return;
      }
    } else if (cmd.type === 'save') {
      if (this.saving) return this.reject(res, new Error('Wait for the current save to finish.'));
      this.saving = true;
      try {
        const current = await readFile(this.source, 'utf8');
        if (hash(current) !== cmd.revision) {
          res.writeHead(409);
          res.end('File changed since it was opened. Reload before saving.');
          return;
        }
        if (this.savePlan && (current !== this.redact(current) || cmd.content !== this.redact(cmd.content))) {
          res.writeHead(409);
          res.end('Remove declared secret values in your local editor before saving.');
          return;
        }
        const approval = await this.outcomes.check({
          flow: this.scope?.flow ?? path.basename(this.source),
          current,
          content: cmd.content,
          approval: cmd.approval,
          action: this.scope?.generates ? 'save and generate' : 'save',
          ws: this.scope && (await loadWorkspace(this.scope.root)),
        });
        if (this.savePlan) this.waiting('preparing', 'Saving Markdown…');
        try {
          await writeFile(this.source, cmd.content);
        } catch {
          const message = 'Could not save Markdown. Check file permissions and save again.';
          if (this.savePlan) this.waiting('failed', message);
          res.writeHead(500);
          res.end(message);
          return;
        }
        if (!this.savePlan && current !== cmd.content) this.state.priorRevision = true;
        try {
          await approval?.();
          if (this.savePlan) await this.savePlan(cmd.content);
          else {
            this.state.message = 'Markdown saved. Changes apply on the next run.';
            this.emit();
          }
        } catch (error) {
          // The write succeeded. Return its revision so another save can retry planning.
          const reason = error instanceof Error ? error.message : String(error);
          const message = 'Markdown saved. Could not prepare the plan. ' + reason;
          if (this.savePlan) this.waiting('failed', message);
          else {
            this.state.message = message;
            this.emit();
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ revision: hash(cmd.content) }));
        return;
      } catch (error) {
        this.reject(res, error);
        return;
      } finally {
        this.saving = false;
      }
    } else {
      if (!this.paused || !this.page) {
        res.writeHead(409);
        res.end('Pause at a step boundary before controlling the page.');
        return;
      }
      if (cmd.type === 'click') {
        const size = this.page.viewportSize();
        if (!size) throw new Error('No viewport');
        await this.page.mouse.click(cmd.x * size.width, cmd.y * size.height);
      } else if (cmd.type === 'key') await this.page.keyboard.press(cmd.key);
      else if (cmd.type === 'text') await this.page.keyboard.insertText(cmd.text);
      else if (cmd.type === 'scroll') await this.page.mouse.wheel(0, cmd.delta);
      this.state.message =
        'Page changed manually. Resume re-observes the UI; rerun from the start if prior steps are no longer valid.';
      this.emit();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  }
  private async html() {
    const template = await readFile(new URL('./templates/watch.html', import.meta.url), 'utf8');
    if (!this.suite) return withFavicon(template);
    const suite = await readFile(new URL('./templates/suite.html', import.meta.url), 'utf8');
    return withFavicon(template.replace('<!-- suite -->', () => suite));
  }
}
