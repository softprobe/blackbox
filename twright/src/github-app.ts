import { execFile } from 'node:child_process';
import { sign } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.coerce.number().int().positive();
const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const credentials = z.object({ appId: id, slug: z.string(), key: z.string() });
type Identity = z.infer<typeof credentials>;
const version = '2026-03-10';
const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function jwt(app: Identity) {
  const now = Math.floor(Date.now() / 1000);
  const payload =
    encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: app.appId, iat: now - 60, exp: now + 540 });
  return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), app.key).toString('base64url');
}

async function api(token: string, path: string, method = 'GET', body?: unknown) {
  const response = await fetch('https://api.github.com' + path, {
    method,
    headers: {
      'X-GitHub-Api-Version': version,
      'User-Agent': 'Twright',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 302 && path.endsWith('/zip')) return new URL(response.headers.get('location')!);
  if (response.status === 422 && path.endsWith('/access_tokens')) {
    throw Error(
      'GitHub rejected the repository-scoped App token (422). Verify repository selection and approve the required installation permissions.',
    );
  }
  if (!response.ok) throw Error('GitHub ' + method + ' ' + path + ' returned ' + response.status);
  if (response.status === 202 && path.endsWith('/cancel')) return null;
  return response.json() as Promise<unknown>;
}

export async function appInstallation(file: string, repository: string, slug: string) {
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid!())
    throw Error('Private App credentials required.');
  const app = credentials.parse(JSON.parse(await readFile(file, 'utf8')));
  if (app.slug !== slug) throw Error('Incorrect GitHub App.');
  return z
    .object({
      id,
      app_id: z.literal(app.appId),
      suspended_at: z.null(),
      permissions: z.object({
        contents: z.enum(['read', 'write']),
        pull_requests: z.literal('write'),
        checks: z.literal('write'),
      }),
    })
    .parse(await api(jwt(app), '/repos/' + repo.parse(repository) + '/installation'));
}

async function installationToken(file: string, repository: string, permissions: Record<string, string>) {
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid!())
    throw Error('Use a private App credentials file owned by this account (mode 0600).');
  const app = credentials.parse(JSON.parse(await readFile(file, 'utf8')));
  const root = '/repos/' + repo.parse(repository);
  const installation = z
    .object({
      id,
      app_id: id,
      suspended_at: z.null().optional(),
      permissions: z
        .object({
          contents: z.string().optional(),
          pull_requests: z.string().optional(),
        })
        .optional(),
    })
    .parse(await api(jwt(app), root + '/installation'));
  if (installation.app_id !== app.appId) throw Error('Installation mismatch');
  const granted = z.object({ token: z.string() }).parse(
    await api(jwt(app), '/app/installations/' + installation.id + '/access_tokens', 'POST', {
      repositories: [repository.split('/')[1]],
      permissions,
    }),
  );
  return { app, root, granted, installation };
}

// Follow only the GitHub archive redirect, without forwarding the installation token.
export async function sourceArchive(file: string, repository: string, commit: string, signal: AbortSignal) {
  const { root, granted } = await installationToken(file, repository, { contents: 'read' });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const response = await fetch('https://api.github.com' + root + '/tarball/' + sha.parse(commit), {
    headers: { Authorization: 'Bearer ' + granted.token, 'X-GitHub-Api-Version': version },
    redirect: 'manual',
    signal: deadline,
  });
  if (response.status !== 302) throw Error('Source archive unavailable');
  const location = new URL(response.headers.get('location')!);
  if (
    location.origin !== 'https://codeload.github.com' ||
    !location.pathname.startsWith(root.slice(6) + '/') ||
    !location.pathname.endsWith('/' + commit)
  )
    throw Error('Unexpected source archive location');
  const archive = await fetch(location, { redirect: 'error', signal: deadline });
  if (!archive.ok || !archive.body) throw Error('Cannot download source archive');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of archive.body) {
    size += chunk.byteLength;
    if (size > 32 * 1024 * 1024) throw Error('Source archive exceeds the worker limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function dispatchToken(file: string, repository: string) {
  const { granted } = await installationToken(file, repository, { actions: 'write' });
  return granted.token;
}

export async function connect(file: string, repository: string, permissions: Record<string, string>) {
  const { app, root, granted, installation } = await installationToken(file, repository, permissions);
  return {
    app,
    installation,
    graphql: (query: string, variables: Record<string, string>) =>
      api(granted.token, '/graphql', 'POST', { query, variables }),
    query: (path: string, method?: string, body?: unknown) => api(granted.token, root + path, method, body),
  };
}

export function selectPull(repository: string, raw: unknown) {
  const pull = z
    .object({
      state: z.literal('open'),
      number: id,
      head: z.object({ sha, repo: z.object({ full_name: z.literal(repository) }) }),
    })
    .parse(raw);
  return { sha: pull.head.sha, pr: pull.number };
}

const result = z.object({
  flow: z.string().min(1),
  status: z.enum(['passed', 'failed', 'blocked']),
  passed: z.boolean(),
  traceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  items: z.array(z.object({ id: z.string(), status: z.enum(['passed', 'failed', 'skipped']) })).optional(),
});
const execution = z.object({ id, head_sha: sha, run_attempt: id, conclusion: z.string().nullable() });
type Request = {
  repository: string;
  event: string;
  sha: string;
  suiteSha: string;
  runId: string;
  attempt: string;
  pr?: number;
  scope?: string;
};

export function checkConclusion(request: Request, job: z.infer<typeof execution>, data: unknown) {
  const row = z.object({ request: z.unknown(), passed: z.boolean(), results: z.array(result).min(1) }).parse(data);
  if (
    !isDeepStrictEqual(request, row.request) ||
    request.sha !== job.head_sha ||
    request.runId !== String(job.id) ||
    request.attempt !== String(job.run_attempt)
  )
    throw Error('Report belongs to a different run.');
  if (new Set(row.results.map((r) => r.flow)).size !== row.results.length) throw Error('Duplicate flow.');
  for (const r of row.results) {
    if (
      r.passed !== (r.status === 'passed') ||
      (r.status !== 'blocked' && (!r.traceHash || !r.items?.length)) ||
      (r.passed && r.items?.some((item) => item.status !== 'passed'))
    )
      throw Error('Incomplete or contradictory observations.');
  }
  const passed = row.results.filter((r) => r.passed).length;
  const failed = row.results.filter((r) => r.status === 'failed').length;
  const blocked = row.results.length - passed - failed;
  const title = passed + ' passed · ' + failed + ' failed · ' + blocked + ' blocked';
  const good = job.conclusion === 'success' && row.passed && passed === row.results.length;
  const details = row.results
    .filter((r) => !r.passed)
    .slice(0, 100)
    .map((r) => '- ' + r.status + ' · `' + r.flow.replace(/[^\w./-]/g, '_').slice(0, 300) + '`');
  return {
    conclusion: good ? 'success' : 'failure',
    title,
    summary: ['Twright · ' + request.event + ' · ' + request.sha, '', ...details].join('\n'),
  };
}

type Client = Awaited<ReturnType<typeof connect>>;
const workflowRun = execution.extend({
  status: z.string(),
  path: z.string(),
  event: z.enum(['pull_request', 'workflow_dispatch']),
  head_repository: z.object({ full_name: repo }),
  pull_requests: z.array(z.object({ number: id, base: z.object({ sha }), head: z.object({ sha }) })),
});

export async function download(client: Client, job: z.infer<typeof execution>) {
  const name = 'twright-' + job.id + '-' + job.run_attempt;
  const list = z
    .object({ artifacts: z.array(z.object({ id, name: z.string(), expired: z.boolean(), size_in_bytes: z.number() })) })
    .parse(await client.query('/actions/runs/' + job.id + '/artifacts?name=' + name));
  const [artifact] = list.artifacts;
  if (
    list.artifacts.length !== 1 ||
    !artifact ||
    artifact.name !== name ||
    artifact.expired ||
    artifact.size_in_bytes > 8000000
  )
    throw Error('Expected one bounded Twright report artifact.');
  const location = await client.query('/actions/artifacts/' + artifact.id + '/zip');
  if (!(location instanceof URL) || location.protocol !== 'https:') throw Error('Invalid artifact location.');
  const bytes = await fetch(location, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (!bytes.ok) throw Error('Could not download report.');
  const dir = await mkdtemp(join(tmpdir(), 'twright-proof-'));
  try {
    const zip = join(dir, 'proof.zip');
    await writeFile(zip, Buffer.from(await bytes.arrayBuffer()), { mode: 0o600 });
    const { stdout } = await promisify(execFile)('unzip', ['-p', zip, 'report.json'], {
      maxBuffer: 8000000,
      timeout: 20000,
    });
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runApp(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      credentials: { type: 'string' },
      repo: { type: 'string' },
      workflow: { type: 'string' },
      sha: { type: 'string' },
      run: { type: 'string' },
      manual: { type: 'string' },
      pr: { type: 'string' },
      suite: { type: 'string' },
      scope: { type: 'string' },
    },
  });
  const repository = repo.parse(v.repo);
  const workflow = z
    .string()
    .regex(/^[\w.-]+\.ya?ml$/)
    .parse(v.workflow);
  const target = sha.parse(v.sha);
  if ([v.run, v.manual, v.pr].filter(Boolean).length !== 1) throw Error('Select --run, --pr or --manual.');
  const client = await connect(z.string().parse(v.credentials), repository, {
    actions: 'write',
    checks: 'write',
    pull_requests: 'read',
    contents: 'read',
  });
  const { query, app } = client;
  const path = '/actions/workflows/' + workflow;
  const deadline = Date.now() + 45 * 60000;
  let runId: number;
  if (v.manual) {
    const commit = z.object({ sha }).parse(await query('/commits/' + encodeURIComponent(v.manual)));
    if (commit.sha !== target) throw Error('The selected revision moved.');
    const inputs = { ...(v.suite ? { suite: v.suite } : {}), ...(v.scope ? { scope: v.scope } : {}) };
    const started = await query(path + '/dispatches', 'POST', { ref: v.manual, inputs });
    runId = z.object({ workflow_run_id: id }).parse(started).workflow_run_id;
  } else if (v.pr) {
    const pull = selectPull(repository, await query('/pulls/' + id.parse(v.pr)));
    if (pull.sha !== target) throw Error('The reviewed PR revision moved.');
    for (;;) {
      const batch = z
        .object({ workflow_runs: z.array(workflowRun) })
        .parse(await query('/actions/runs?event=pull_request&head_sha=' + target + '&per_page=100'));
      const match = batch.workflow_runs.find(
        (r) => r.path === '.github/workflows/' + workflow && r.pull_requests.some((p) => p.number === pull.pr),
      );
      if (match) {
        runId = match.id;
        break;
      }
      if (Date.now() >= deadline) throw Error('No matching PR run.');
      await wait(8000);
    }
  } else runId = id.parse(v.run);
  const route = '/actions/runs/' + runId;
  let run = workflowRun.parse(await query(route));
  if (
    run.head_repository.full_name !== repository ||
    run.head_sha !== target ||
    run.path !== '.github/workflows/' + workflow ||
    (v.manual && run.event !== 'workflow_dispatch') ||
    (v.pr && run.event !== 'pull_request')
  )
    throw Error('Unexpected workflow or revision.');
  const pull =
    run.event === 'pull_request'
      ? run.pull_requests.find((p) => p.head.sha === target && (!v.pr || p.number === Number(v.pr)))
      : undefined;
  if (run.event === 'pull_request' && !pull) throw Error('Unverified pull request.');
  const request: Request = {
    repository,
    event: run.event,
    sha: target,
    runId: String(runId),
    attempt: String(run.run_attempt),
    suiteSha: pull?.base.sha ?? target,
    ...(pull ? { pr: pull.number } : {}),
    ...(v.scope ? { scope: v.scope } : {}),
  };
  const url = 'https://github.com/' + repository + '/actions/runs/' + runId + '/attempts/' + run.run_attempt;
  const key = 'twright/' + runId + '/' + run.run_attempt;
  const name = 'Twright / ' + (pull ? 'PR #' + pull.number : 'Manual');
  const checks = z
    .object({
      check_runs: z.array(
        z.object({ id, external_id: z.string().nullable(), status: z.string(), conclusion: z.string().nullable() }),
      ),
    })
    .parse(await query('/commits/' + target + '/check-runs?filter=all&app_id=' + app.appId + '&per_page=100'));
  const prior = checks.check_runs.find((c) => c.external_id === key);
  if (prior?.status === 'completed') {
    process.stdout.write(url + ' ' + prior.conclusion + '\n');
    if (prior.conclusion !== 'success') process.exitCode = 1;
    return;
  }
  const check =
    prior ??
    z.object({ id }).parse(
      await query('/check-runs', 'POST', {
        name,
        head_sha: target,
        external_id: key,
        details_url: url,
        status: 'in_progress',
      }),
    );
  process.stdout.write(JSON.stringify({ url, check: check.id, app: app.slug }) + '\n');
  let verdict: ReturnType<typeof checkConclusion>;
  try {
    while (run.status !== 'completed') {
      if (Date.now() > deadline) throw Error('Runner timeout.');
      await wait(12000);
      run = workflowRun.parse(await query(route + '/attempts/' + request.attempt));
    }
    verdict = checkConclusion(request, run, await download(client, run));
  } catch {
    verdict = {
      conclusion: 'failure',
      title: 'Blocked · no verified report',
      summary: 'Review the linked workflow and rerun after restoring complete evidence.',
    };
  }
  const { conclusion, title, summary } = verdict;
  await query('/check-runs/' + check.id, 'PATCH', { status: 'completed', conclusion, output: { title, summary } });
  process.stdout.write(title + '\n');
  if (conclusion !== 'success') process.exitCode = 1;
}
