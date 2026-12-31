import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Viewer } from './qa-access.js';
import { type Assessment, type AssessmentStore, attribution } from './qa-assessment.js';
import { digest } from './qa-hosting.js';

type Case = {
  id: string;
  title: string;
  version: string;
  framework: string;
  change: string;
  status: string;
  reason: string;
  blocked?: string;
  run?: { id: string; step?: number; expected: string; actual: string; actions: string[]; url?: string };
  files?: Record<string, string>;
  steps?: { line: number; status: string }[];
  logs?: string[];
  video?: string;
};
type Services = {
  assessments: Pick<AssessmentStore, 'get'>;
  regressions: {
    view(id: string, source: boolean): { head: string; cases: Case[] } | undefined;
    capture(id: string, run: string): { session: string; trace: string } | undefined;
    media(id: string, run: string): string | undefined;
    live(id: string, caseId: string): { step?: number; frame?: string; message?: string } | undefined;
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

async function video(path: string, hash: string, range: string | null) {
  const bytes = await readFile(path).catch(() => undefined);
  if (!bytes?.length || digest(bytes) !== hash) return unavailable();
  const size = bytes.length;
  const responseHeaders = { ...headers, 'Accept-Ranges': 'bytes', 'Content-Type': 'video/webm' };
  if (!range) return new Response(bytes, { headers: { ...responseHeaders, 'Content-Length': String(size) } });
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(size - Number(match?.[2]), 0);
  const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || !Number.isSafeInteger(start) || start > end)
    return new Response(null, { status: 416, headers: { ...responseHeaders, 'Content-Range': 'bytes */' + size } });
  return new Response(bytes.subarray(start, end + 1), {
    status: 206,
    headers: {
      ...responseHeaders,
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${size}`,
    },
  });
}

function summary({ id, title, version, framework, change, status, reason, blocked, run }: Case) {
  return { id, title, version, framework, change, status, reason, blocked, run: run && { id: run.id, step: run.step } };
}

function matches(review: Assessment, c: Case, params: URLSearchParams) {
  if (
    params.get('version') !== c.version ||
    params.get('run') !== (c.run?.id ?? null) ||
    params.get('step') !== (c.run?.step ? String(c.run.step) : null)
  )
    return false;
  if (!params.has('finding')) return true;
  const finding = review.findings.find((f) => f.id === params.get('finding'));
  return (
    c.status === 'failed' &&
    finding?.observations.some((key) =>
      review.observations.some(
        (o) =>
          o.id === key &&
          o.method !== 'source' &&
          o.revision === review.scope.head &&
          o.verdict === 'failed' &&
          o.run?.id === c.run?.id &&
          o.run?.caseId === c.id &&
          o.run?.version === c.version &&
          o.run?.step === c.run?.step,
      ),
    )
  );
}

export function createReviewPages({ assessments, regressions }: Services) {
  return async (request: Request, viewer: Pick<Viewer, 'authorize' | 'traceSpan'>) => {
    const url = new URL(request.url);
    if (request.method !== 'GET') return unavailable();
    if (url.pathname === '/qa/reviews') return page();
    const route = /^\/qa\/(reviews|watch|api\/watch)\/([a-f0-9-]{36})(?:\/(video|live))?$/.exec(url.pathname);
    if (!route || (route[3] && route[1] !== 'api/watch')) return unavailable();
    const review = assessments.get(route[2]!);
    if (!review) return unavailable();
    const { binding, repository, head } = review.scope;
    const allowed = (permission: Parameters<Viewer['authorize']>[2]) =>
      viewer.authorize(binding, repository, permission);
    if (!(await allowed('report'))) return unavailable();
    if (route[1] === 'reviews') return page();
    const params = url.searchParams;
    const source = !route[3] && route[1] === 'api/watch' && (await allowed('source'));
    let snapshotId = review.id;
    let snapshot = regressions.view(snapshotId, source && params.has('case'));
    if (!snapshot) {
      // Same-head follow-ups can cite the preceding immutable suite. Do not
      // infer ownership from query parameters, timestamps or the latest run.
      const carried = review.observations.filter((o) => o.method !== 'source' && o.run?.assessmentId);
      const first = carried[0];
      const priorId = first && first.method !== 'source' && first.run?.assessmentId;
      const owner = priorId && priorId !== review.id && assessments.get(priorId);
      if (
        owner &&
        isDeepStrictEqual({ ...review.scope, selection: owner.scope.selection }, owner.scope) &&
        carried.every((o) => owner.observations.some((old) => isDeepStrictEqual(old, o))) &&
        (await viewer.authorize(owner.scope.binding, owner.scope.repository, 'report'))
      ) {
        snapshotId = owner.id;
        snapshot = regressions.view(snapshotId, source && params.has('case'));
      }
    }
    const all = snapshot?.head === head ? snapshot.cases : [];
    if (!params.size && !route[3] && route[1] === 'api/watch') {
      const comparisons = Object.fromEntries(
        review.observations
          .filter((o) => o.revision === head && o.verdict === 'failed' && (source || o.method !== 'source'))
          .map((o) => [o.id, attribution(review, o.id)]),
      );
      return Response.json({ source, cases: all.map(summary), comparisons }, { headers });
    }
    const item = all.find((c) => c.id === params.get('case'));
    if (!item || !matches(review, item, params)) return unavailable();
    if (route[1] === 'watch') return page();
    const run = item.run;
    if (route[3] === 'video') {
      if (!run || !(await allowed('video'))) return unavailable();
      const path = regressions.media(snapshotId, run.id);
      const hash = regressions
        .view(snapshotId, true)
        ?.cases.find((c) => c.id === item.id && c.run?.id === run.id)?.video;
      return path && hash ? video(path, hash, request.headers.get('range')) : unavailable();
    }
    const live = item.status === 'running' && (await allowed('live'));
    if (route[3] === 'live') {
      if (!live) return unavailable();
      const frame = regressions.live(snapshotId, item.id);
      return Response.json({ step: frame?.step, frame: frame?.frame, message: frame?.message }, { headers });
    }
    const recording = !!run && (await allowed('video')) && !!regressions.media(snapshotId, run.id);
    let explorer: string | undefined;
    if (run && viewer.traceSpan) {
      const capture = regressions.capture(snapshotId, run.id);
      if (capture) {
        const span = await viewer.traceSpan(binding, repository, capture.session, capture.trace);
        if (span) explorer = '/explorer/?' + new URLSearchParams({ trace: capture.trace, span });
      }
    }
    return Response.json(
      {
        cases: all.map(summary),
        head,
        repository,
        pr: review.scope.pr,
        item: {
          ...summary(item),
          run: run && {
            id: run.id,
            step: run.step,
            expected: run.expected,
            actual: run.actual,
            ...(source && { actions: run.actions, url: run.url }),
          },
          ...(source && { files: item.files, steps: item.steps, logs: item.logs }),
        },
        source,
        recording,
        live,
        explorer,
      },
      { headers },
    );
  };
}
