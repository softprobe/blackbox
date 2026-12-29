import { readdir } from 'node:fs/promises';
import { newE2EPlan, stageE2ELock } from './e2e-lock.js';
import { preflightE2E } from './e2e-preflight.js';
import { type Document, FlowError, type Workspace } from './model.js';

export async function e2eLockStatus(ws: Workspace, flow: Document): Promise<string> {
  const staged = await stageE2ELock(ws, flow, []);
  try {
    const count = (await readdir(staged.directory)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).length;
    try {
      const plan = await staged.loadPlan(newE2EPlan(ws, flow), true);
      await preflightE2E(ws, flow, plan, staged.directory, false);
      return `complete (${count} upstream recordings)`;
    } catch (error) {
      if (error instanceof FlowError && error.code === 'LOCK_MISSING_IN_STRICT_MODE') return 'missing';
      if (error instanceof FlowError && error.code === 'LOCK_DRIFT_DETECTED') return 'stale';
      if (error instanceof FlowError && error.code === 'LOCK_INCOMPLETE') return `incomplete: ${error.message}`;
      if (
        error instanceof FlowError &&
        ['LOCK_INVALID', 'SKILL_NOT_FOUND', 'SKILL_CIRCULAR_DEPENDENCY'].includes(error.code)
      )
        return `invalid: ${error.message}`;
      throw error;
    }
  } finally {
    await staged.close();
  }
}
