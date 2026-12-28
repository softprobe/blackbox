import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { digest, localFile } from './agent-plan.js';
import { FlowError } from './model.js';
import type { OutcomeOptions } from './outcomes.js';

export const hostFlags = { checks: { type: 'string' }, 'checks-hash': { type: 'string' } } as const;
type Flags = { checks?: string; 'checks-hash'?: string };

export async function checkHost(root: string, flags: Flags) {
  const { checks, 'checks-hash': pin } = flags;
  if (checks === undefined && pin === undefined) return;
  if (!checks?.endsWith('.mjs'))
    throw new FlowError('CONFIG_ERROR', 'Supply a trusted --checks <file.mjs> inside the workspace.');
  const path = await localFile(root, checks);
  const hash = digest(await readFile(path));
  if (pin !== undefined && pin !== hash)
    throw new FlowError('STALE_PLAN', 'Trusted outcome checks changed. Review the verifier before running.');
  return { path, hash };
}

export async function loadChecks(root: string, flags: Flags): Promise<OutcomeOptions> {
  const host = await checkHost(root, flags);
  if (!host) return {};
  const { checks, observe, afterStep } = await import(pathToFileURL(host.path).href + '?revision=' + host.hash);
  if (
    !checks ||
    typeof checks !== 'object' ||
    Array.isArray(checks) ||
    Object.values(checks).some((check) => typeof check !== 'function') ||
    (observe !== undefined && typeof observe !== 'function') ||
    (afterStep !== undefined && typeof afterStep !== 'function')
  )
    throw new FlowError(
      'CONFIG_ERROR',
      'Export a checks object of named functions and optional observe and afterStep callbacks.',
    );
  return { checks: Object.freeze({ ...checks }), observe, afterStep, verifierHash: host.hash };
}
