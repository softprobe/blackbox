import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkspace } from '../src/workspace.js';

const cli = path.resolve('src/cli.ts');

function init(root: string) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'init'], {
    cwd: root,
    encoding: 'utf8',
  });
}

describe('workspace layout', () => {
  it('creates a shareable workspace and excludes local and interrupted publication files from Git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-layout-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      expect(init(root).status).toBe(0);
      expect(init(root).status).toBe(0);
      const ws = await loadWorkspace(root);
      expect(ws.flows).toHaveLength(1);
      expect(ws.config).toMatchObject({
        flowsDir: './uwright/flows',
        lockDir: './uwright/locks',
        artifactsDir: './uwright/local/artifacts',
      });
      await mkdir(path.join(root, 'uwright/local/artifacts'), { recursive: true });
      await mkdir(path.join(root, 'uwright/locks/e2e/example/.transaction'), { recursive: true });
      await writeFile(path.join(root, 'uwright/local/artifacts/trace.zip'), 'private');
      await writeFile(path.join(root, 'uwright/locks/e2e/example/.transaction/journal.json'), 'private');
      await mkdir(path.join(root, 'uwright/locks/e2e/example/.write-lock'), { recursive: true });
      await writeFile(path.join(root, 'uwright/locks/e2e/example/.write-lock/owner.json'), 'private');
      await writeFile(path.join(root, 'uwright/locks/e2e/example/plan.json.tmp-test'), 'private');
      await writeFile(path.join(root, 'uwright/locks/e2e/example/plan.json'), '{}');
      execFileSync('git', ['add', '.'], { cwd: root });
      const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' });
      expect(staged).toContain('uwright/config.yaml');
      expect(staged).toContain('uwright/.gitignore');
      expect(staged).toContain('uwright/flows/flight-search.flow.md');
      expect(staged).toContain('uwright/locks/e2e/example/plan.json');
      expect(staged).not.toContain('trace.zip');
      expect(staged).not.toContain('journal.json');
      expect(staged).not.toContain('owner.json');
      expect(staged).not.toContain('plan.json.tmp-test');
      expect(await readFile(path.join(root, 'uwright/.gitignore'), 'utf8')).toContain('/local/');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('leaves an existing legacy workspace alone', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-legacy-'));
    try {
      await writeFile(path.join(root, 'uwright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      expect(init(root).status).not.toBe(0);
      expect((await loadWorkspace(root)).config.flowsDir).toBe('./flows');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
