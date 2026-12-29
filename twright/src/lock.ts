import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { type Document, FlowError, type Lock, lockSchema, type Workspace } from './model.js';
import { contextsFor } from './workspace.js';

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashes(ws: Workspace, doc: Document) {
  return {
    sourceHash: hash(doc.source),
    contextHash: hash(
      contextsFor(ws, doc)
        .map((d) => d.source)
        .join('\n'),
    ),
  };
}

function baseDir(ws: Workspace) {
  return path.resolve(ws.root, ws.config.lockDir);
}

function key(ws: Workspace, doc: Document) {
  return path
    .relative(path.resolve(ws.root, ws.config.flowsDir), doc.path)
    .split(path.sep)
    .join('/')
    .replace(/\.md$/, '.lock.json');
}

function lockPath(base: string, name: string) {
  const resolved = path.resolve(base, name);
  if (!name.endsWith('.lock.json') || path.isAbsolute(name) || !resolved.startsWith(base + path.sep))
    throw new FlowError('LOCK_INVALID', `Invalid lock path: ${name}`);
  return resolved;
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

async function walk(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return (
      await Promise.all(
        entries
          .filter((e) => !e.name.startsWith('.'))
          .map((e) =>
            e.isDirectory()
              ? walk(path.join(dir, e.name))
              : Promise.resolve(e.isFile() && e.name.endsWith('.lock.json') ? [path.join(dir, e.name)] : []),
          ),
      )
    ).flat();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
const journalSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.object({ name: z.string(), before: z.string().nullable(), after: z.string() })),
});
const ownerSchema = z.object({ pid: z.number().int().positive(), host: z.string() });

async function acquire(base: string) {
  const mutex = path.join(base, '.write-lock');
  try {
    await mkdir(mutex);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new FlowError(
        'LOCK_BUSY',
        'Another Twright lock operation is active, or a previous operation was interrupted. Run twright lock recover if needed.',
      );
    throw e;
  }
  try {
    await writeFile(path.join(mutex, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname() }), {
      flag: 'wx',
    });
  } catch (e) {
    await rm(mutex, { recursive: true, force: true });
    throw e;
  }
  return async () => {
    await rm(mutex, { recursive: true, force: true });
  };
}

async function readUnlocked(ws: Workspace): Promise<Record<string, Lock>> {
  const base = baseDir(ws);
  const result: Record<string, Lock> = {};
  for (const file of await walk(base)) {
    const name = path.relative(base, file).split(path.sep).join('/');
    try {
      result[name] = lockSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (e) {
      throw new FlowError('LOCK_INVALID', `Invalid lock ${name}: ${String(e)}`);
    }
  }
  return result;
}

async function assertNoJournal(base: string) {
  if ((await readOptional(path.join(base, '.transaction', 'journal.json'))) !== null)
    throw new FlowError(
      'LOCK_RECOVERY_REQUIRED',
      'An interrupted lock update needs recovery. Run twright lock recover.',
    );
  try {
    await readdir(path.join(base, '.transaction'));
    throw new FlowError(
      'LOCK_RECOVERY_REQUIRED',
      'An interrupted lock update needs recovery. Run twright lock recover.',
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

export async function readLocks(ws: Workspace): Promise<Record<string, Lock>> {
  const base = baseDir(ws);
  try {
    await readdir(base);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  const release = await acquire(base);
  try {
    await assertNoJournal(base);
    if ((await readOptional(path.join(base, 'CURRENT'))) !== null)
      throw new FlowError('LOCK_LEGACY_FORMAT', 'Legacy generation found. Run twright lock migrate.');
    return await readUnlocked(ws);
  } finally {
    await release();
  }
}

export function getLock(ws: Workspace, locks: Record<string, Lock>, doc: Document): Lock | undefined {
  return locks[key(ws, doc)];
}

export function assertFresh(ws: Workspace, lock: Lock | undefined, doc: Document) {
  if (!lock) throw new FlowError('LOCK_MISSING_IN_STRICT_MODE', `No lock for ${doc.path}`, 3);
  const h = hashes(ws, doc);
  if (lock.sourceHash !== h.sourceHash || lock.contextHash !== h.contextHash)
    throw new FlowError('LOCK_DRIFT_DETECTED', `Source changed: ${doc.path}`, 3);
}

async function replaceFile(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function publish(base: string, entries: z.infer<typeof journalSchema>['entries']) {
  for (const entry of entries) {
    const current = await readOptional(lockPath(base, entry.name));
    if (current !== entry.before && current !== entry.after)
      throw new FlowError('LOCK_RECOVERY_CONFLICT', `Lock changed outside the transaction: ${entry.name}`);
  }
  for (const entry of entries) {
    const file = lockPath(base, entry.name);
    if ((await readOptional(file)) !== entry.after) await replaceFile(file, entry.after);
  }
}

export async function commitLocks(ws: Workspace, updates: Map<Document, Lock>, expected: Record<string, Lock>) {
  const base = baseDir(ws);
  await mkdir(base, { recursive: true });
  const release = await acquire(base);
  try {
    await assertNoJournal(base);
    const current = await readUnlocked(ws);
    if (JSON.stringify(current) !== JSON.stringify(expected))
      throw new FlowError('LOCK_CONFLICT', 'Locks changed during the run');
    const entries = [...updates]
      .map(([doc, lock]) => {
        const name = key(ws, doc);
        const relativeSource = path.relative(ws.root, doc.path).split(path.sep).join('/');
        return {
          name,
          before: current[name] ? JSON.stringify(current[name], null, 2) + '\n' : null,
          after: JSON.stringify({ ...lock, source: relativeSource }, null, 2) + '\n',
        };
      })
      .filter((entry) => entry.before !== entry.after)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) return;
    // Capture actual bytes to support valid locks whose formatting differs from ours.
    for (const entry of entries) entry.before = await readOptional(lockPath(base, entry.name));
    const dir = path.join(base, '.transaction');
    await mkdir(dir);
    const temp = path.join(dir, 'journal.tmp');
    await writeFile(temp, JSON.stringify({ version: 1, entries }), { flag: 'wx' });
    await rename(temp, path.join(dir, 'journal.json'));
    await publish(base, entries);
    await rm(dir, { recursive: true, force: true });
  } finally {
    await release();
  }
}

export async function recoverLocks(ws: Workspace) {
  const base = baseDir(ws);
  await mkdir(base, { recursive: true });
  const mutex = path.join(base, '.write-lock');
  const ownerText = await readOptional(path.join(mutex, 'owner.json'));
  if (ownerText !== null) {
    let owner: z.infer<typeof ownerSchema>;
    try {
      owner = ownerSchema.parse(JSON.parse(ownerText));
    } catch {
      throw new FlowError(
        'LOCK_RECOVERY_REQUIRED',
        'Invalid lock owner; confirm no writer is active before removing .write-lock manually.',
      );
    }
    if (owner.host !== hostname())
      throw new FlowError(
        'LOCK_BUSY',
        'Lock owner is on another host; confirm it is stopped before removing .write-lock manually.',
      );
    try {
      process.kill(owner.pid, 0);
      throw new FlowError('LOCK_BUSY', `Process ${owner.pid} still holds the lock.`);
    } catch (e) {
      if (e instanceof FlowError) throw e;
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
    await rm(mutex, { recursive: true, force: true });
  } else {
    try {
      await readdir(mutex);
      throw new FlowError(
        'LOCK_BUSY',
        'Lock has no owner information; confirm no writer is active before removing .write-lock manually.',
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  const release = await acquire(base);
  try {
    const dir = path.join(base, '.transaction');
    const raw = await readOptional(path.join(dir, 'journal.json'));
    if (raw !== null) {
      let journal: z.infer<typeof journalSchema>;
      try {
        journal = journalSchema.parse(JSON.parse(raw));
        for (const entry of journal.entries) {
          lockPath(base, entry.name);
          lockSchema.parse(JSON.parse(entry.after));
        }
      } catch (e) {
        throw new FlowError('LOCK_INVALID', `Invalid recovery journal: ${String(e)}`);
      }
      await publish(base, journal.entries);
    }
    await rm(dir, { recursive: true, force: true });
  } finally {
    await release();
  }
}

export async function migrateLegacyLocks(ws: Workspace) {
  const base = baseDir(ws);
  const id = (await readOptional(path.join(base, 'CURRENT')))?.trim();
  if (!id || !/^[a-f0-9-]+$/.test(id)) throw new FlowError('LOCK_LEGACY_FORMAT', 'No valid legacy generation found');
  const raw = await readOptional(path.join(base, 'generations', `${id}.json`));
  if (!raw) throw new FlowError('LOCK_LEGACY_FORMAT', 'Legacy generation is missing');
  const parsed = z.record(z.string(), lockSchema).parse(JSON.parse(raw));
  const updates = new Map<Document, Lock>();
  for (const [name, lock] of Object.entries(parsed)) {
    const doc = [...ws.flows, ...ws.skills].find((d) => key(ws, d) === name);
    if (!doc) throw new FlowError('LOCK_LEGACY_FORMAT', `No source found for ${name}`);
    updates.set(doc, lock);
  }
  const existing = await readUnlocked(ws);
  for (const [doc, lock] of updates) {
    const prior = existing[key(ws, doc)];
    const portable = { ...lock, source: path.relative(ws.root, doc.path).split(path.sep).join('/') };
    if (prior && JSON.stringify(prior) !== JSON.stringify(portable))
      throw new FlowError('LOCK_CONFLICT', `Lock already exists for ${doc.path}`);
  }
  await commitLocks(ws, updates, existing);
  const archive = path.resolve(ws.root, '.' + ws.projectDir, 'legacy-locks');
  await mkdir(archive, { recursive: true });
  await writeFile(path.join(archive, `${id}.json`), raw);
  await rm(path.join(base, 'CURRENT'));
}
