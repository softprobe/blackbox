import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { dispatchToken } from './github-app.js';
import type { Execution } from './qa-suite.js';

export function attempts(credentials: string, repository: string, origin: string) {
  const ports = new Map<string, number>();
  return {
    dispatch: async () => ({ attempt: randomUUID(), origin, token: await dispatchToken(credentials, repository) }),
    bind(attempt: string, port?: number) {
      if (port) ports.set(attempt, port);
      else ports.delete(attempt);
    },
    async forward(request: Request) {
      const path = new URL(request.url).pathname;
      const match = /^\/api\/attempts\/([0-9a-f-]{36})\/(?:claim|preview|artifact|finish|heartbeat)$/.exec(path);
      const port = match ? ports.get(match[1]!) : undefined;
      if (!port || request.method !== 'POST') return new Response(null, { status: 404 });
      const headers = new Headers(request.headers);
      for (const key of [
        'cookie',
        'host',
        'connection',
        'transfer-encoding',
        'upgrade',
        'proxy-authorization',
        'content-length',
      ])
        headers.delete(key);
      // The administrator-supplied adapter validates the OIDC identity and attempt capability.
      const response = await fetch('http://127.0.0.1:' + port + path, {
        method: 'POST',
        headers,
        body: await request.arrayBuffer(),
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      });
      return new Response(response.body, {
        status: response.status,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': response.headers.get('content-type') ?? 'application/json',
        },
      });
    },
  };
}

export async function dispatchAttempt(
  command: string[],
  cwd: string,
  output: string,
  input: Record<string, unknown>,
  live: Execution,
) {
  const { cloud, signal } = live;
  if (!cloud) throw Error('Missing cloud adapter.');
  signal.throwIfAborted();
  const remote = await cloud.dispatch();
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(600000);
  const abort = AbortSignal.any([timeout, signal]);
  const child = spawn(command[0]!, command.slice(1), {
    cwd,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let forced: NodeJS.Timeout | undefined;
  const cancel = () => {
    if (forced) return;
    child.kill('SIGTERM');
    forced = setTimeout(() => child.kill('SIGKILL'), 15000);
  };
  abort.addEventListener('abort', cancel, { once: true });
  let buffer = '',
    stderr = '',
    bound = false;
  child.stdin.on('error', () => {});
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-10000);
  });
  child.stdout.on('data', (chunk) => {
    if (bound || forced) return;
    buffer += chunk;
    if (buffer.length > 1024) return cancel();
    if (!buffer.includes('\n')) return;
    try {
      const { port } = z
        .strictObject({ port: z.number().int().min(1024).max(65535) })
        .parse(JSON.parse(buffer.split('\n')[0]!));
      cloud.bind(remote.attempt, port);
      bound = true;
    } catch {
      cancel();
    }
  });
  try {
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    child.stdin.end(JSON.stringify({ ...input, ...remote }));
    const status = await exit;
    if (status !== 0 || !bound || abort.aborted) {
      await writeFile(join(output, 'adapter.log'), stderr.replaceAll(remote.token, '[redacted]'), { mode: 0o600 });
      abort.throwIfAborted();
      throw Error('Adapter failed. Inspect the private adapter log.');
    }
  } finally {
    clearTimeout(forced);
    abort.removeEventListener('abort', cancel);
    cloud.bind(remote.attempt);
  }
}
