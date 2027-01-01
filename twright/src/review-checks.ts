import { z } from 'zod';
import type { connect } from './github-app.js';

type Query = Awaited<ReturnType<typeof connect>>['query'];
const check = z.object({
  head_sha: z.string(),
  name: z.string().min(1).max(255),
  status: z.string(),
  conclusion: z.string().nullable(),
});

// Planning context only. A check name or color cannot prove that a particular behavior was exercised.
export async function reviewChecks(query: Query, head: string) {
  const sha = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(head);
  const response = await query('/commits/' + sha + '/check-runs?filter=latest&per_page=100').catch(() => null);
  const result = z.object({ total_count: z.number().int(), check_runs: z.array(check).max(100) }).safeParse(response);
  if (!result.success) return;
  const { total_count, check_runs } = result.data;
  if (total_count !== check_runs.length || check_runs.some((c) => c.head_sha !== sha)) return;
  return check_runs
    .filter((c) => !c.name.startsWith('Twright QA / '))
    .map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}
