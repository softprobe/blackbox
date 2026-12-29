import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { e2eLockDir, newE2EPlan, recoverE2ELocks, stageE2ELock } from '../src/e2e-lock.js';
import { e2eLockStatus } from '../src/e2e-status.js';
import { loadWorkspace } from '../src/workspace.js';

describe('e2e recordings', () => {
  it('rejects plan metadata changed without changing its fingerprint', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-tampered-plan-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!,
        stage = await stageE2ELock(ws, flow, []);
      const plan = newE2EPlan(ws, flow);
      plan.policy.initialPath = '/changed';
      await stage.savePlan(plan);
      await stage.publish();
      await stage.close();
      const next = await stageE2ELock(ws, flow, []);
      await expect(next.loadPlan(newE2EPlan(ws, flow), true)).rejects.toMatchObject({ code: 'LOCK_INVALID' });
      await next.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('keeps only the recording selected for an action when other recordings share its source', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-entry-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!;
      const stage = await stageE2ELock(ws, flow, []),
        plan = newE2EPlan(ws, flow);
      const key = 'flows/example.flow.md:steps:1',
        first = 'a'.repeat(64) + '.json',
        second = 'b'.repeat(64) + '.json';
      const value = JSON.stringify({ payload: { recordedFor: { testId: `core:${key}` } } });
      await writeFile(path.join(stage.directory, first), value);
      await writeFile(path.join(stage.directory, second), value);
      plan.actions[key] = { instruction: 'Open.', observedActions: 1, recordings: [first] };
      await stage.savePlan(plan);
      const saved = JSON.parse(await readFile(path.join(stage.directory, 'plan.json'), 'utf8'));
      expect(saved.actions[key].recordings).toEqual([first]);
      await stage.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('does not promote an unchanged stale recording over a newly verified local action', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-stale-entry-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!,
        key = 'flows/example.flow.md:steps:1',
        name = 'a'.repeat(64) + '.json';
      const first = await stageE2ELock(ws, flow, []),
        plan = newE2EPlan(ws, flow);
      await writeFile(
        path.join(first.directory, name),
        JSON.stringify({ payload: { recordedFor: { testId: `core:${key}` } } }),
      );
      plan.actions[key] = { instruction: 'Open.', observedActions: 1, recordings: [name] };
      await first.savePlan(plan);
      await first.publish();
      await first.close();
      const next = await stageE2ELock(ws, flow, []);
      const updated = await next.loadPlan(newE2EPlan(ws, flow));
      updated.actions[key] = {
        instruction: 'Open.',
        observedActions: 1,
        recordings: [name],
        tap: { kind: 'tap', role: 'button', name: 'Open' },
      };
      await next.savePlan(updated, new Set([key]));
      const saved = JSON.parse(await readFile(path.join(next.directory, 'plan.json'), 'utf8'));
      expect(saved.actions[key].recordings).toEqual([]);
      expect(saved.actions[key].tap.name).toBe('Open');
      await next.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('includes workspace asset contents in the lock fingerprint', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-assets-'));
    try {
      await mkdir(path.join(root, 'flows', 'assets'), { recursive: true });
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Upload the fixture.\n## Expected Outcome\n- Ready.\n',
      );
      const fixture = path.join(root, 'flows', 'assets', 'fixture.txt');
      await writeFile(fixture, 'first');
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!,
        first = newE2EPlan(ws, flow);
      expect(first.dependencies.some((item) => item.source === 'flows/assets/fixture.txt')).toBe(true);
      await writeFile(fixture, 'second');
      expect(newE2EPlan(ws, flow).fingerprint).not.toBe(first.fingerprint);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('reports missing, incomplete and stale plans without requiring secrets', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-status-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      const file = path.join(root, 'flows', 'example.flow.md');
      const source =
        '---\nname: example\nsecrets: [MISSING_TEST_SECRET]\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n';
      await writeFile(file, source);
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!;
      expect(await e2eLockStatus(ws, flow)).toBe('missing');
      const staged = await stageE2ELock(ws, flow, []);
      const plan = newE2EPlan(ws, flow);
      plan.bindings['flows/example.flow.md:steps'] = { calls: [], checks: [] };
      await staged.savePlan(plan);
      await staged.publish();
      await staged.close();
      expect(await e2eLockStatus(ws, flow)).toContain('incomplete: Missing action');
      await writeFile(file, source.replace('Open.', 'Open the page.'));
      const changed = await loadWorkspace(root);
      expect(await e2eLockStatus(changed, changed.flows[0]!)).toBe('stale');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('fails closed during interrupted publication and recovers all files together', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-recover-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!,
        directory = e2eLockDir(ws, flow);
      const first = 'a'.repeat(64) + '.json',
        second = 'b'.repeat(64) + '.json';
      await mkdir(path.join(directory, '.transaction'), { recursive: true });
      await writeFile(path.join(directory, first), 'new first');
      await writeFile(path.join(directory, second), 'old second');
      await writeFile(
        path.join(directory, '.transaction', 'journal.json'),
        JSON.stringify({
          version: 1,
          changes: [
            { name: first, before: 'old first', after: 'new first' },
            { name: second, before: 'old second', after: 'new second' },
          ],
        }),
      );
      await expect(stageE2ELock(ws, flow, [])).rejects.toMatchObject({ code: 'LOCK_RECOVERY_REQUIRED' });
      await recoverE2ELocks(ws);
      expect(await readFile(path.join(directory, first), 'utf8')).toBe('new first');
      expect(await readFile(path.join(directory, second), 'utf8')).toBe('new second');
      const staged = await stageE2ELock(ws, flow, []);
      await staged.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('refuses recovery when a file was edited outside the transaction', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-conflict-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        directory = e2eLockDir(ws, ws.flows[0]!);
      const name = 'a'.repeat(64) + '.json';
      await mkdir(path.join(directory, '.transaction'), { recursive: true });
      await writeFile(path.join(directory, name), 'external edit');
      await writeFile(
        path.join(directory, '.transaction', 'journal.json'),
        JSON.stringify({ version: 1, changes: [{ name, before: 'old', after: 'new' }] }),
      );
      await expect(recoverE2ELocks(ws)).rejects.toMatchObject({ code: 'LOCK_RECOVERY_CONFLICT' });
      expect(await readFile(path.join(directory, name), 'utf8')).toBe('external edit');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('isolates stale recordings until a changed source passes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-stale-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      const file = path.join(root, 'flows', 'example.flow.md');
      const source = '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n';
      await writeFile(file, source);
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!;
      const name = 'a'.repeat(64) + '.json';
      const first = await stageE2ELock(ws, flow, []);
      await first.loadPlan(newE2EPlan(ws, flow));
      await writeFile(path.join(first.directory, name), 'old');
      await first.savePlan(newE2EPlan(ws, flow));
      await first.publish();
      await first.close();
      await writeFile(file, source.replace('Open.', 'Open the page.'));
      const changed = await loadWorkspace(root),
        next = await stageE2ELock(changed, changed.flows[0]!, []);
      await next.loadPlan(newE2EPlan(changed, changed.flows[0]!));
      await expect(readFile(path.join(next.directory, name), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(path.join(e2eLockDir(ws, flow), name), 'utf8')).toBe('old');
      await next.savePlan(newE2EPlan(changed, changed.flows[0]!));
      await next.publish();
      await next.close();
      await expect(readFile(path.join(e2eLockDir(ws, flow), name), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('reuses published recordings, rejects secrets and detects competing updates', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-lock-'));
    try {
      await mkdir(path.join(root, 'flows'));
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      await writeFile(
        path.join(root, 'flows', 'example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const ws = await loadWorkspace(root),
        flow = ws.flows[0]!;
      const key = 'a'.repeat(64) + '.json';
      const first = await stageE2ELock(ws, flow, ['secret-value']);
      await writeFile(path.join(first.directory, key), 'first recording');
      expect(await first.publish()).toBe(1);
      await first.close();
      const abandoned = await stageE2ELock(ws, flow, ['secret-value']);
      await writeFile(path.join(abandoned.directory, key), 'unpublished recording');
      await abandoned.close();
      expect(await readFile(path.join(e2eLockDir(ws, flow), key), 'utf8')).toBe('first recording');
      const one = await stageE2ELock(ws, flow, ['secret-value']);
      const two = await stageE2ELock(ws, flow, ['secret-value']);
      expect(await readFile(path.join(one.directory, key), 'utf8')).toBe('first recording');
      await writeFile(path.join(one.directory, key), 'healed recording');
      await writeFile(path.join(two.directory, key), 'competing recording');
      await one.publish();
      await expect(two.publish()).rejects.toMatchObject({ code: 'LOCK_CONFLICT' });
      await writeFile(path.join(two.directory, key), 'secret-value');
      await expect(two.publish()).rejects.toMatchObject({ code: 'SECRET_IN_LOCK' });
      expect(await readFile(path.join(e2eLockDir(ws, flow), key), 'utf8')).toBe('healed recording');
      await one.close();
      await two.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
