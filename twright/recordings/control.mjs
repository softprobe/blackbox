// A single trusted runner owns a dashboard. Only the job and its lease survive a restart.
// Browser frames, generated code and the GitHub catalog stay in memory.
const response = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });
const active = (job) => ['queued', 'running', 'stopping'].includes(job?.status);
const uuid = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
export class QaControl {
  constructor(state, env) {
    this.state = state;
    this.repositories = env.REPOSITORY.split(',');
    this.last = 0;
    this.catalog = [];
    this.progress = {};
  }
  async alarm() {
    await this.state.storage.delete('job');
    this.progress = {};
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const input = request.method === 'POST' ? await request.json().catch(() => null) : {};
    if (!input || typeof input !== 'object') return response({}, 400);
    return this.state.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const storage = this.state.storage;
      let job = await storage.get('job');
      const online = now - this.last < 30000;
      const save = async () => storage.put('job', job);
      if (
        active(job) &&
        !(path === '/api/qa/runner' && input.runner === job.owner && input.id === job.id) &&
        now - Math.max(job.started, this.last, job.claimed || 0) > 90000
      ) {
        job.status = 'blocked';
        job.message = 'Runner disconnected. Check the sandbox before starting another run.';
        await save();
      }
      if (path === '/api/qa/runner') {
        if (!uuid(input.runner)) return response({}, 400);
        if (online && this.runner !== input.runner) return response({}, 409);
        if (input.catalog) {
          if (
            !Array.isArray(input.catalog) ||
            input.catalog.some((item) => !this.repositories.includes(item?.repository))
          )
            return response({}, 400);
          this.catalog = input.catalog;
        }
        this.runner = input.runner;
        this.last = now;
        if (job?.status === 'queued') {
          job.status = 'running';
          job.owner = input.runner;
          job.claimed = now;
          await save();
        }
        if (active(job) && job.owner === input.runner) {
          if (input.id === job.id && input.progress) this.progress = input.progress;
          if (input.id === job.id && ['complete', 'blocked', 'stopped'].includes(input.status)) {
            if (input.status === 'complete' && !/^\/runs\/[a-f0-9]{32}$/.test(input.result)) return response({}, 400);
            job = { ...job, status: input.status, result: input.result, message: input.message };
            await save();
            this.progress = {};
          }
          return response({ job: active(job) ? job : null });
        }
        if (active(job) && job.owner !== input.runner) {
          job.status = 'blocked';
          job.message = 'The previous runner stopped. Start a fresh run.';
          await save();
        }
        return response({ job: null });
      }
      if (path === '/api/qa/start') {
        if (!online) return response({ error: 'Runner is offline.' }, 503);
        if (active(job)) return response({ error: 'A run is in progress. Open Live to follow it.' }, 409);
        const repo = this.catalog.find((r) => r.repository === input.repository);
        const target = repo?.targets.find((t) => t.kind === input.kind && t.ref === input.ref && t.head === input.head);
        if (
          !target ||
          !['extend', 'explore', 'saved'].includes(input.strategy) ||
          typeof input.goal !== 'string' ||
          !input.goal.trim() ||
          input.goal.length > 2000 ||
          input.goal.includes('\0')
        )
          return response({ error: 'Select an available revision and supply a goal.' }, 400);
        job = {
          id: crypto.randomUUID(),
          repository: repo.repository,
          ...target,
          strategy: input.strategy,
          goal: input.goal.trim(),
          status: 'queued',
          started: now,
        };
        this.progress = {};
        await save();
        await storage.setAlarm(now + 7 * 86400000);
        return response({ id: job.id }, 201);
      }
      if (path === '/api/qa/stop') {
        if (!active(job) || job.id !== input.id) return response({}, 409);
        job.status = job.status === 'queued' ? 'stopped' : 'stopping';
        await save();
        return response({ status: job.status });
      }
      const { owner, ...visible } = job ?? {};
      return response({
        online,
        catalog: this.catalog,
        job: job ? visible : null,
        progress: active(job) ? this.progress : {},
      });
    });
  }
}
