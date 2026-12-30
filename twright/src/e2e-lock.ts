import { createHash, randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Document, Workspace } from './model.js';
import { FlowError } from './model.js';
import { navigationSchema } from './navigation-action.js';
import { runtimeValueSourceSchema } from './runtime-value.js';
import { literalFillSchema, secretFillSchema } from './secret-action.js';
import { tapSchema } from './tap-action.js';

const entryName = /^(?:[a-f0-9]{64}|plan)\.json$/;
export const compiledSectionSchema = z.object({
  calls: z
    .array(
      z.object({
        step: z.number().int().positive(),
        skill: z.string(),
        inputs: z
          .array(z.object({ name: z.string(), type: z.enum(['literal', 'secret']), value: z.string() }))
          .default([]),
      }),
    )
    .default([]),
  checks: z.array(z.number().int().positive()).default([]),
  afterActions: z.array(z.object({ step: z.number().int().positive(), claim: z.string().min(1) })).default([]),
  values: z
    .array(
      z.object({
        step: z.number().int().positive(),
        operation: z.enum(['capture', 'compare']),
        key: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
        source: runtimeValueSourceSchema,
      }),
    )
    .default([]),
});
export type CompiledSection = z.infer<typeof compiledSectionSchema>;
const policySchema = z.object({
  initialPath: z.string(),
  actionTimeoutMs: z.number().positive(),
  checkTimeoutMs: z.number().positive(),
  checkVision: z.literal(false),
  teardownFailure: z.literal('report'),
});
const defaultPolicy = {
  initialPath: '/',
  actionTimeoutMs: 120000,
  checkTimeoutMs: 60000,
  checkVision: false,
  teardownFailure: 'report',
} satisfies z.infer<typeof policySchema>;
const engineSchema = z.object({ core: z.string(), web: z.string(), playwright: z.string(), protocol: z.string() });
const require = createRequire(import.meta.url);

function packageVersion(entry: string, name: string): string {
  let directory = path.dirname(require.resolve(entry));
  for (;;) {
    try {
      const parsed = z
        .object({ name: z.string(), version: z.string() })
        .safeParse(JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')));
      if (parsed.success && parsed.data.name === name) return parsed.data.version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new FlowError('CONFIG_ERROR', `Cannot find package version for ${name}`);
    directory = parent;
  }
}

function engineIdentity(ws: Workspace) {
  return {
    core: packageVersion('@e2e-dev/core/agent', '@e2e-dev/core'),
    web: packageVersion('@e2e-dev/web/engine', '@e2e-dev/web'),
    playwright: packageVersion('playwright', 'playwright'),
    protocol: ws.projectDir + '-e2e-v6',
  };
}
const actionSchema = z
  .object({
    recordings: z.array(z.string().regex(/^[a-f0-9]{64}\.json$/)).max(1),
    observedActions: z.number().int().nonnegative(),
    instruction: z.string().optional(),
    secretFill: secretFillSchema.optional(),
    literalFill: literalFillSchema.optional(),
    tap: tapSchema.optional(),
    navigation: navigationSchema.optional(),
    stateCheck: z.string().optional(),
  })
  .refine(
    (action) =>
      Number(action.recordings.length > 0) +
        Number(!!action.secretFill) +
        Number(!!action.literalFill) +
        Number(!!action.tap) +
        Number(!!action.navigation) +
        Number(!!action.stateCheck) <=
      1,
    'An action must have only one replay method',
  );
const planSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  flow: z.string(),
  dependencies: z.array(z.object({ source: z.string(), hash: z.string() })),
  config: z.object({ target: z.unknown(), execution: z.unknown(), ai: z.unknown() }),
  policy: policySchema.default(defaultPolicy),
  engine: engineSchema.optional(),
  documents: z.record(z.string(), z.record(z.string(), z.array(z.object({ text: z.string(), line: z.number() })))),
  bindings: z.record(z.string(), compiledSectionSchema),
  assertions: z.record(z.string(), z.string()).default({}),
  actions: z.record(z.string(), actionSchema),
});
export type E2EPlan = z.infer<typeof planSchema>;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function invocationSuffix(parentId?: string): string {
  return parentId ? `@${digest(parentId).slice(0, 16)}` : '';
}

export function newE2EPlan(ws: Workspace, flow: Document): E2EPlan {
  const docs = [flow, ...ws.skills, ...ws.contexts].sort((a, b) => compare(a.path, b.path));
  const relative = (doc: Document) => path.relative(ws.root, doc.path).split(path.sep).join('/');
  const dependencies = docs.map((doc) => ({ source: relative(doc), hash: digest(doc.source) }));
  const assetDirs = new Set([
    path.resolve(ws.root, ws.config.flowsDir, 'assets'),
    ...docs.map((doc) => path.join(path.dirname(doc.path), 'assets')),
  ]);
  for (const directory of assetDirs) {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.sort()) {
      const file = path.join(directory, name);
      if (statSync(file).isFile())
        dependencies.push({
          source: path.relative(ws.root, file).split(path.sep).join('/'),
          hash: digest(readFileSync(file)),
        });
    }
  }
  dependencies.sort((a, b) => compare(a.source, b.source));
  const config = { target: ws.config.target, execution: ws.config.execution, ai: ws.config.ai };
  const engine = engineIdentity(ws),
    policy = { ...defaultPolicy };
  return {
    version: 1,
    fingerprint: digest(JSON.stringify({ dependencies, config, engine, policy })),
    flow: relative(flow),
    dependencies,
    config,
    engine,
    policy,
    documents: Object.fromEntries(docs.map((doc) => [relative(doc), doc.sections])),
    bindings: {},
    assertions: {},
    actions: {},
  };
}

async function entries(directory: string): Promise<Map<string, string>> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  return new Map(
    await Promise.all(
      names
        .filter((name) => entryName.test(name))
        .map(async (name) => [name, await readFile(path.join(directory, name), 'utf8')] as const),
    ),
  );
}

const ownerSchema = z.object({ pid: z.number().int().positive(), host: z.string() });
const journalSchema = z.object({
  version: z.literal(1),
  changes: z.array(
    z.object({ name: z.string().regex(entryName), before: z.string().nullable(), after: z.string().nullable() }),
  ),
});
type Journal = z.infer<typeof journalSchema>;

async function optional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function acquire(directory: string) {
  await mkdir(directory, { recursive: true });
  const mutex = path.join(directory, '.write-lock');
  try {
    await mkdir(mutex);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new FlowError('LOCK_BUSY', `Lock is being updated: ${directory}`);
    throw error;
  }
  try {
    await writeFile(path.join(mutex, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname() }), {
      flag: 'wx',
    });
  } catch (error) {
    await rm(mutex, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    await rm(mutex, { recursive: true, force: true });
  };
}

async function assertNoTransaction(directory: string) {
  try {
    await readdir(path.join(directory, '.transaction'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new FlowError('LOCK_RECOVERY_REQUIRED', `Interrupted lock update in ${directory}; run twright lock recover`);
}

async function applyJournal(directory: string, journal: Journal) {
  for (const change of journal.changes) {
    const current = await optional(path.join(directory, change.name));
    if (current !== change.before && current !== change.after)
      throw new FlowError('LOCK_RECOVERY_CONFLICT', `Lock changed outside the transaction: ${change.name}`);
  }
  for (const change of journal.changes) {
    const file = path.join(directory, change.name);
    if ((await optional(file)) === change.after) continue;
    if (change.after === null) {
      await rm(file, { force: true });
      continue;
    }
    const temp = `${file}.tmp-${randomUUID()}`;
    try {
      await writeFile(temp, change.after, { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
}

async function snapshot(directory: string) {
  const release = await acquire(directory);
  try {
    await assertNoTransaction(directory);
    return await entries(directory);
  } finally {
    await release();
  }
}

export async function readE2ELockFiles(directory: string) {
  return snapshot(directory);
}

export function e2eLockDir(ws: Workspace, flow: Document): string {
  const relative = path.relative(path.resolve(ws.root, ws.config.flowsDir), flow.path);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new FlowError('LOCK_INVALID', 'Flow is outside the flows directory');
  return path.resolve(ws.root, ws.config.lockDir, 'e2e', relative + '.recordings');
}

export async function stageE2ELock(ws: Workspace, flow: Document, secrets: string[]) {
  const destination = e2eLockDir(ws, flow);
  const base = await snapshot(destination);
  const scratch = path.resolve(ws.root, ws.config.artifactsDir, 'e2e-staging');
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(path.join(scratch, 'run-'));
  for (const [name, value] of base) await writeFile(path.join(directory, name), value, { mode: 0o600 });
  return {
    directory,
    async loadPlan(expected: E2EPlan, strict = false): Promise<E2EPlan> {
      const raw = base.get('plan.json');
      if (!raw) {
        if (strict) throw new FlowError('LOCK_MISSING_IN_STRICT_MODE', `No execution plan for ${expected.flow}`, 3);
        for (const name of base.keys()) await rm(path.join(directory, name));
        return expected;
      }
      let plan: E2EPlan;
      try {
        plan = planSchema.parse(JSON.parse(raw));
      } catch {
        throw new FlowError('LOCK_INVALID', 'Invalid e2e execution plan');
      }
      if (plan.fingerprint === expected.fingerprint) {
        const identity = (p: E2EPlan) =>
          JSON.stringify({
            flow: p.flow,
            dependencies: p.dependencies,
            config: p.config,
            policy: p.policy,
            engine: p.engine,
            documents: p.documents,
          });
        if (identity(plan) !== identity(expected))
          throw new FlowError(
            'LOCK_INVALID',
            `Execution plan metadata does not match its fingerprint for ${expected.flow}`,
            3,
          );
        return plan;
      }
      if (strict) throw new FlowError('LOCK_DRIFT_DETECTED', `Execution plan is stale for ${expected.flow}`, 3);
      for (const name of base.keys()) await rm(path.join(directory, name));
      return expected;
    },
    async savePlan(plan: E2EPlan, explored = new Set<string>()) {
      const files = await entries(directory);
      for (const [key, action] of Object.entries(plan.actions)) {
        action.recordings = action.recordings.filter((name) => {
          const value = files.get(name);
          if (!value) return false;
          if (explored.has(key) && base.get(name) === value) return false;
          try {
            return JSON.parse(value)?.payload?.recordedFor?.testId === `core:${key}`;
          } catch {
            return false;
          }
        });
        if (action.recordings.length) {
          delete action.secretFill;
          delete action.literalFill;
          delete action.tap;
          delete action.navigation;
          delete action.stateCheck;
        }
      }
      await writeFile(path.join(directory, 'plan.json'), JSON.stringify(planSchema.parse(plan), null, 2) + '\n', {
        mode: 0o600,
      });
    },
    async publish() {
      const next = await entries(directory);
      const changed = [...next].filter(([name, value]) => base.get(name) !== value);
      const deleted = [...base.keys()].filter((name) => !next.has(name));
      if (!changed.length && !deleted.length) return 0;
      for (const [, value] of changed)
        if (secrets.some((secret) => secret && value.includes(secret)))
          throw new FlowError('SECRET_IN_LOCK', 'A recording contains a declared secret; no recordings were published');
      const release = await acquire(destination);
      try {
        await assertNoTransaction(destination);
        const current = await entries(destination);
        if (current.size !== base.size || [...base].some(([name, value]) => current.get(name) !== value))
          throw new FlowError(
            'LOCK_CONFLICT',
            'Another run changed this flow’s recordings; rerun to use the latest lock',
          );
        const changes: Journal['changes'] = [
          ...changed.map(([name, value]) => ({ name, before: base.get(name) ?? null, after: value })),
          ...deleted.map((name) => ({ name, before: base.get(name) ?? null, after: null })),
        ].sort((a, b) => compare(a.name, b.name));
        const transaction = path.join(destination, '.transaction');
        await mkdir(transaction);
        await writeFile(path.join(transaction, 'journal.tmp'), JSON.stringify({ version: 1, changes }), {
          flag: 'wx',
          mode: 0o600,
        });
        await rename(path.join(transaction, 'journal.tmp'), path.join(transaction, 'journal.json'));
        await applyJournal(destination, { version: 1, changes });
        await rm(transaction, { recursive: true, force: true });
      } finally {
        await release();
      }
      return changed.length + deleted.length;
    },
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function recoverE2ELocks(ws: Workspace) {
  const root = path.resolve(ws.root, ws.config.lockDir, 'e2e');
  async function visit(directory: string): Promise<void> {
    let children: Dirent[];
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!directory.endsWith('.recordings')) {
      for (const child of children)
        if (child.isDirectory() && !child.name.startsWith('.')) await visit(path.join(directory, child.name));
      return;
    }
    const mutex = path.join(directory, '.write-lock');
    const rawOwner = await optional(path.join(mutex, 'owner.json'));
    if (rawOwner !== null) {
      let owner: z.infer<typeof ownerSchema>;
      try {
        owner = ownerSchema.parse(JSON.parse(rawOwner));
      } catch {
        throw new FlowError('LOCK_RECOVERY_REQUIRED', `Invalid lock owner in ${directory}`);
      }
      if (owner.host !== hostname()) throw new FlowError('LOCK_BUSY', `Lock owner is on another host: ${directory}`);
      try {
        process.kill(owner.pid, 0);
        throw new FlowError('LOCK_BUSY', `Process ${owner.pid} still holds ${directory}`);
      } catch (error) {
        if (error instanceof FlowError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await rm(mutex, { recursive: true, force: true });
    } else if (children.some((child) => child.name === '.write-lock')) {
      throw new FlowError('LOCK_BUSY', `Lock has no owner information: ${directory}`);
    }
    const release = await acquire(directory);
    try {
      const transaction = path.join(directory, '.transaction');
      const raw = await optional(path.join(transaction, 'journal.json'));
      if (raw !== null) {
        let journal: Journal;
        try {
          journal = journalSchema.parse(JSON.parse(raw));
          if (new Set(journal.changes.map((change) => change.name)).size !== journal.changes.length)
            throw new Error('Duplicate journal entries');
          for (const change of journal.changes)
            if (change.name === 'plan.json' && change.after !== null) planSchema.parse(JSON.parse(change.after));
        } catch {
          throw new FlowError('LOCK_INVALID', `Invalid recovery journal in ${directory}`);
        }
        await applyJournal(directory, journal);
      }
      await rm(transaction, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
  await visit(root);
}
