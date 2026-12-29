import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { newE2EPlan } from '../src/e2e-lock.js';
import { proposeChecks, reviewOutcomes } from '../src/outcome-review.js';
import { suitePlan } from '../src/suite-files.js';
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
    const root = await mkdtemp(path.join(tmpdir(), 'twright-layout-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      expect(init(root).status).toBe(0);
      expect(init(root).status).toBe(0);
      const ws = await loadWorkspace(root);
      expect(ws.flows).toHaveLength(1);
      expect(ws.config).toMatchObject({
        flowsDir: './twright/flows',
        lockDir: './twright/locks',
        artifactsDir: './twright/local/artifacts',
      });
      await mkdir(path.join(root, 'twright/local/artifacts'), { recursive: true });
      await mkdir(path.join(root, 'twright/locks/e2e/example/.transaction'), { recursive: true });
      await writeFile(path.join(root, 'twright/local/artifacts/trace.zip'), 'private');
      await writeFile(path.join(root, 'twright/locks/e2e/example/.transaction/journal.json'), 'private');
      await mkdir(path.join(root, 'twright/locks/e2e/example/.write-lock'), { recursive: true });
      await writeFile(path.join(root, 'twright/locks/e2e/example/.write-lock/owner.json'), 'private');
      await writeFile(path.join(root, 'twright/locks/e2e/example/plan.json.tmp-test'), 'private');
      await writeFile(path.join(root, 'twright/locks/e2e/example/plan.json'), '{}');
      execFileSync('git', ['add', '.'], { cwd: root });
      const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' });
      expect(staged).toContain('twright/config.yaml');
      expect(staged).toContain('twright/.gitignore');
      expect(staged).toContain('twright/flows/flight-search.flow.md');
      expect(staged).toContain('twright/locks/e2e/example/plan.json');
      expect(staged).not.toContain('trace.zip');
      expect(staged).not.toContain('journal.json');
      expect(staged).not.toContain('owner.json');
      expect(staged).not.toContain('plan.json.tmp-test');
      expect(await readFile(path.join(root, 'twright/.gitignore'), 'utf8')).toContain('/local/');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('leaves an existing legacy workspace alone', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'twright-legacy-'));
    try {
      await writeFile(path.join(root, 'twright.config.yaml'), 'target:\n  baseUrl: https://example.test\n');
      expect(init(root).status).not.toBe(0);
      expect((await loadWorkspace(root)).config.flowsDir).toBe('./flows');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it.each([true, false])('keeps Uwright projects in place (nested = %s)', async (nested) => {
    const root = await mkdtemp(path.join(tmpdir(), 'twright-upgrade-'));
    try {
      const flows = nested ? 'uwright/flows' : 'flows';
      const config = nested ? 'uwright/config.yaml' : 'uwright.config.yaml';
      const flow = flows + '/payment.flow.md';
      const file = (name: string) => path.join(root, name);
      await mkdir(file(flows), { recursive: true });
      await writeFile(file(config), 'target: {baseUrl: https://example.test}');
      await writeFile(file(flow), '---\nname: Pay\n---\n## Steps\n1. Pay.\n## Expected Outcome\n- Paid.\n');
      expect(init(root).status).not.toBe(0);
      await expect(readFile(file('twright/config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });
      const ws = await loadWorkspace(root);
      expect(ws.config).toMatchObject({
        flowsDir: './' + flows,
        lockDir: nested ? './uwright/locks' : './.uwright/lock',
        artifactsDir: nested ? './uwright/local/artifacts' : './.uwright/artifacts',
      });
      expect(newE2EPlan(ws, ws.flows[0]!).engine.protocol).toBe('uwright-e2e-v6');
      expect(suitePlan(ws, flow, 'playwright')).toBe('uwright/plans/payment/playwright.plan.json');
      const proposal = await proposeChecks(ws, flow, {
        checks: [
          { id: 'paid', outcomes: [1], description: 'See Paid', assertion: { selector: 'h1', visible: 'Paid' } },
        ],
      });
      expect(await reviewOutcomes(await loadWorkspace(root), flow)).toMatchObject({
        required: true,
        changed: true,
        revision: proposal.revision,
      });
      expect(JSON.parse(await readFile(file('uwright/proposals/payment.json'), 'utf8')).flow).toBe(flow);
      await expect(readFile(file('uwright/reviews/payment.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(file('twright.config.yaml'), 'target: {baseUrl: https://example.test}');
      await expect(loadWorkspace(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      expect(init(root).status).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
