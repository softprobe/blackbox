import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { connect } from './github-app.js';
import type { Job } from './qa-runner.js';

export type PendingCheck = { id: number; external: string };

export function pendingChecks(db: DatabaseSync, credentials: string, repository: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_checks (
    job TEXT PRIMARY KEY, repository TEXT NOT NULL, head TEXT NOT NULL, id INTEGER NOT NULL, external TEXT NOT NULL
  )`);
  const clear = db.prepare('DELETE FROM pending_checks WHERE job=? AND repository=?');
  return {
    track(job: Pick<Job, 'id' | 'head'>, check: PendingCheck | null) {
      if (check)
        db.prepare('INSERT INTO pending_checks VALUES (?,?,?,?,?)').run(
          job.id,
          repository,
          job.head,
          check.id,
          check.external,
        );
      else clear.run(job.id, repository);
    },
    async recover() {
      const pending = db.prepare('SELECT * FROM pending_checks WHERE repository=? ORDER BY rowid').all(repository);
      if (!pending.length) return;
      const { app, query } = await connect(credentials, repository, { checks: 'write' });
      for (const row of pending) {
        const path = '/check-runs/' + row.id;
        const check = z.object({
          id: z.literal(Number(row.id)),
          app: z.object({ id: z.literal(app.appId) }),
          head_sha: z.literal(String(row.head)),
          external_id: z.literal(String(row.external)),
          status: z.enum(['in_progress', 'completed']),
        });
        // A completed PATCH may have reached GitHub just before the controller stopped.
        if (check.parse(await query(path)).status === 'in_progress') {
          const updated = await query(path, 'PATCH', {
            status: 'completed',
            conclusion: 'cancelled',
            output: {
              title: 'Investigation interrupted',
              summary: 'The Twright controller disconnected before reporting a result.',
            },
          });
          check.extend({ status: z.literal('completed') }).parse(updated);
        }
        clear.run(String(row.job), repository);
      }
    },
  };
}
