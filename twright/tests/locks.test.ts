import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitLocks, hashes, readLocks, recoverLocks } from '../src/lock.js';
import type { Lock } from '../src/model.js';
import { loadWorkspace } from '../src/workspace.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-locks-'));
  dirs.push(root);
  await mkdir(path.join(root, 'flows', 'nested'), { recursive: true });
  await writeFile(
    path.join(root, 'uwright.config.yaml'),
    'version: "2"\ntarget:\n  baseUrl: https://example.test\nexecution:\n  runtime: legacy\n',
  );
  for (const name of ['one', 'two'])
    await writeFile(
      path.join(root, 'flows', 'nested', `${name}.flow.md`),
      `---\nname: ${name}\n---\n## Steps\n1. Open home.\n## Expected Outcome\n- Home is visible.\n`,
    );
  return loadWorkspace(root);
}

function makeLock(ws: Awaited<ReturnType<typeof workspace>>, index: number): Lock {
  const doc = ws.flows[index]!;
  return {
    version: 1,
    source: doc.path,
    ...hashes(ws, doc),
    setup: [],
    teardown: [],
    steps: [{ kind: 'actions', text: 'Open home.', actions: [{ kind: 'open', url: '/' }] }],
    outcomes: [{ kind: 'visible_text', value: 'Home' }],
  };
}
describe('repository locks', () => {
  it('writes one portable lock per flow and leaves unchanged locks byte-identical', async () => {
    const ws = await workspace();
    const updates = new Map(ws.flows.map((doc, i) => [doc, makeLock(ws, i)]));
    await commitLocks(ws, updates, {});
    const file = path.join(ws.root, '.uwright/lock/nested/one.flow.lock.json');
    const before = await readFile(file, 'utf8');
    expect(JSON.parse(before).source).toBe('flows/nested/one.flow.md');
    expect(before).not.toContain(ws.root);
    const current = await readLocks(ws);
    await commitLocks(ws, updates, current);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(Object.keys(current).sort()).toEqual(['nested/one.flow.lock.json', 'nested/two.flow.lock.json']);
  });
  it('fails closed and recovers an interrupted multi-file publication', async () => {
    const ws = await workspace();
    await commitLocks(ws, new Map(ws.flows.map((doc, i) => [doc, makeLock(ws, i)])), {});
    const base = path.join(ws.root, '.uwright/lock');
    const entries = [];
    for (const name of ['nested/one.flow.lock.json', 'nested/two.flow.lock.json']) {
      const before = await readFile(path.join(base, name), 'utf8');
      const updated = { ...JSON.parse(before), outcomes: [{ kind: 'visible_text', value: 'Updated' }] };
      entries.push({ name, before, after: JSON.stringify(updated, null, 2) + '\n' });
    }
    await mkdir(path.join(base, '.transaction'));
    await writeFile(path.join(base, '.transaction/journal.json'), JSON.stringify({ version: 1, entries }));
    await writeFile(path.join(base, entries[0]!.name), entries[0]!.after);
    await expect(readLocks(ws)).rejects.toMatchObject({ code: 'LOCK_RECOVERY_REQUIRED' });
    await recoverLocks(ws);
    for (const entry of entries) expect(await readFile(path.join(base, entry.name), 'utf8')).toBe(entry.after);
    expect(Object.keys(await readLocks(ws))).toHaveLength(2);
  });
  it('refuses recovery if a lock was changed outside the transaction', async () => {
    const ws = await workspace();
    const doc = ws.flows[0]!;
    await commitLocks(ws, new Map([[doc, makeLock(ws, 0)]]), {});
    const base = path.join(ws.root, '.uwright/lock');
    const file = path.join(base, 'nested/one.flow.lock.json');
    const before = await readFile(file, 'utf8');
    const after = JSON.stringify({ ...JSON.parse(before), steps: [] }, null, 2) + '\n';
    await mkdir(path.join(base, '.transaction'));
    await writeFile(
      path.join(base, '.transaction/journal.json'),
      JSON.stringify({ version: 1, entries: [{ name: 'nested/one.flow.lock.json', before, after }] }),
    );
    await writeFile(file, 'external change');
    await expect(recoverLocks(ws)).rejects.toMatchObject({ code: 'LOCK_RECOVERY_CONFLICT' });
    expect(await readFile(file, 'utf8')).toBe('external change');
  });
  it('rejects a second writer using an obsolete snapshot', async () => {
    const ws = await workspace();
    const old = await readLocks(ws);
    await commitLocks(ws, new Map([[ws.flows[0]!, makeLock(ws, 0)]]), old);
    await expect(commitLocks(ws, new Map([[ws.flows[1]!, makeLock(ws, 1)]]), old)).rejects.toMatchObject({
      code: 'LOCK_CONFLICT',
    });
  });
  it('compares individual lockfiles with Git HEAD', async () => {
    const ws = await workspace();
    const doc = ws.flows[0]!;
    await commitLocks(ws, new Map([[doc, makeLock(ws, 0)]]), {});
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.root, stdio: 'ignore' });
    git('init');
    git('add', '.');
    git('-c', 'user.name=Uwright Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');
    const { diffLocks } = await import('../src/diff.js');
    expect(await diffLocks(ws)).toEqual([]);
    const current = await readLocks(ws);
    const changed = { ...makeLock(ws, 0), outcomes: [{ kind: 'visible_text' as const, value: 'Changed' }] };
    await commitLocks(ws, new Map([[doc, changed]]), current);
    expect((await diffLocks(ws)).map((item) => item.path)).toEqual(['nested/one.flow.lock.json']);
  });
});
