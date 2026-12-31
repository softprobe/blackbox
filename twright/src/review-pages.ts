import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Viewer } from './qa-access.js';
import { type AssessmentStore, attribution } from './qa-assessment.js';

type Case = {
  id: string;
  title: string;
  version: string;
  framework: string;
  change: string;
  status: string;
  reason: string;
  blocked?: string;
  run?: { id: string; step?: number };
};
type Services = {
  assessments: Pick<AssessmentStore, 'get'>;
  regressions: {
    view(id: string, source: boolean): { head: string; cases: Case[] } | undefined;
  };
};

const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const unavailable = () => new Response('Review unavailable.', { status: 404, headers });
function page() {
  const nonce = randomBytes(18).toString('base64');
  const template = readFileSync(new URL('./templates/review.html', import.meta.url), 'utf8');
  return new Response(template.replaceAll('__NONCE__', nonce), {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'; media-src 'self'; img-src data:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'`,
    },
  });
}

export function createReviewPages({ assessments, regressions }: Services) {
  return async (request: Request, viewer: Pick<Viewer, 'authorize'>) => {
    const url = new URL(request.url);
    if (request.method !== 'GET') return unavailable();
    if (url.pathname === '/qa/reviews') return page();
    const route = /^\/qa\/(reviews|api\/watch)\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (!route) return unavailable();
    const review = assessments.get(route[2]!);
    if (!review) return unavailable();
    const { binding, repository, head } = review.scope;
    if (!(await viewer.authorize(binding, repository, 'report'))) return unavailable();
    if (route[1] === 'reviews') return page();
    const source = await viewer.authorize(binding, repository, 'source');
    const snapshot = regressions.view(review.id, false);
    const cases =
      snapshot?.head === head
        ? snapshot.cases.map(({ id, title, version, framework, change, status, reason, blocked, run }) => ({
            id,
            title,
            version,
            framework,
            change,
            status,
            reason,
            blocked,
            run: run && { id: run.id, step: run.step },
          }))
        : [];
    const comparisons = Object.fromEntries(
      review.observations
        .filter((o) => o.revision === head && o.verdict === 'failed' && (source || o.method !== 'source'))
        .map((o) => [o.id, attribution(review, o.id)]),
    );
    return Response.json({ source, cases, comparisons }, { headers });
  };
}
