import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { readE2ELockFiles } from './e2e-lock.js';
import { readLocks } from './lock.js';
import { FlowError, type Workspace } from './model.js';

const git = promisify(execFile);

async function e2eFiles(base: string, dir = 'e2e'): Promise<Record<string, unknown>> {
  if (dir.endsWith('.recordings')) {
    const files = await readE2ELockFiles(path.join(base, dir));
    return Object.fromEntries([...files].map(([name, content]) => [path.posix.join(dir, name), JSON.parse(content)]));
  }
  let children: Dirent[];
  try {
    children = await readdir(path.join(base, dir), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const results = await Promise.all(
    children
      .filter((child) => !child.name.startsWith('.'))
      .map(async (child) => {
        const name = path.posix.join(dir, child.name);
        if (child.isDirectory()) return e2eFiles(base, name);
        return {};
      }),
  );
  return Object.assign({}, ...results);
}

export async function diffLocks(ws: Workspace) {
  let root: string;
  try {
    root = (await git('git', ['rev-parse', '--show-toplevel'], { cwd: ws.root })).stdout.trim();
    await git('git', ['rev-parse', '--verify', 'HEAD'], { cwd: ws.root });
  } catch {
    throw new FlowError('LOCK_DIFF_UNAVAILABLE', 'Lock diff requires a Git repository with a HEAD commit');
  }
  root = await realpath(root);
  const basePath = path.resolve(ws.root, ws.config.lockDir);
  const base = await realpath(basePath).catch(() => basePath);
  const dir = path.relative(root, base).split(path.sep).join('/');
  if (dir.startsWith('../') || path.isAbsolute(dir))
    throw new FlowError('LOCK_DIFF_UNAVAILABLE', 'Lock directory is outside the Git repository');
  const listing = await git('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', dir], { cwd: root });
  const previous: Record<string, unknown> = {};
  const isE2E = ws.config.execution.runtime === 'e2e';
  for (const file of listing.stdout
    .split('\0')
    .filter((file) => (isE2E ? /\/e2e\/.*\/(?:[a-f0-9]{64}|plan)\.json$/.test(file) : file.endsWith('.lock.json')))) {
    const data = await git('git', ['show', `HEAD:${file}`], { cwd: root });
    previous[path.posix.relative(dir, file)] = JSON.parse(data.stdout);
  }
  const next = isE2E ? await e2eFiles(base) : await readLocks(ws);
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort();
  return keys.flatMap((name) =>
    isDeepStrictEqual(previous[name], next[name])
      ? []
      : [{ path: name, before: previous[name] ?? null, after: next[name] ?? null }],
  );
}
