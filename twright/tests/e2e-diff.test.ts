import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { diffLocks } from '../src/diff.js';
import { loadWorkspace } from '../src/workspace.js';

const git = promisify(execFile);
describe('e2e lock diff', () => {
  it('shows changed plans as well as action recordings', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-diff-'));
    try {
      await mkdir(path.join(root, 'flows'), { recursive: true });
      await mkdir(path.join(root, '.uwright/lock/e2e/example.flow.md.recordings'), { recursive: true });
      await writeFile(
        path.join(root, 'uwright.config.yaml'),
        'target:\n  baseUrl: https://example.test\nexecution:\n  runtime: e2e\n',
      );
      await writeFile(
        path.join(root, 'flows/example.flow.md'),
        '---\nname: example\n---\n## Steps\n1. Open.\n## Expected Outcome\n- Ready.\n',
      );
      const plan = path.join(root, '.uwright/lock/e2e/example.flow.md.recordings/plan.json');
      await writeFile(plan, JSON.stringify({ binding: 'before' }));
      await git('git', ['init', '-q'], { cwd: root });
      await git('git', ['add', '.'], { cwd: root });
      await git('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Initial'], {
        cwd: root,
      });
      await writeFile(plan, JSON.stringify({ binding: 'after' }));
      const changes = await diffLocks(await loadWorkspace(root));
      expect(changes).toEqual([
        {
          path: 'e2e/example.flow.md.recordings/plan.json',
          before: { binding: 'before' },
          after: { binding: 'after' },
        },
      ]);
      await mkdir(path.join(root, '.uwright/lock/e2e/example.flow.md.recordings/.transaction'));
      await expect(diffLocks(await loadWorkspace(root))).rejects.toMatchObject({ code: 'LOCK_RECOVERY_REQUIRED' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
