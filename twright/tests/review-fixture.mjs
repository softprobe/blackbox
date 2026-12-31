import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { AssessmentStore } from '../dist/qa-assessment.js';
import { createReviewPages } from '../dist/review-pages.js';

export async function fixture({ clip, frame, preview = false } = {}) {
  const hash = clip
    ? createHash('sha256')
        .update(await readFile(clip))
        .digest('hex')
    : undefined;
  const db = new DatabaseSync(':memory:');
  const assessments = new AssessmentStore(db);
  const scope = {
    binding: 'shop',
    repository: 'example/storefront',
    pr: 131,
    baseRef: 'main',
    headRef: 'checkout',
    head: '91bf200' + 'a'.repeat(33),
    base: 'eea9149' + '1'.repeat(33),
    requirements: 'checkout',
    suite: 'web',
    policy: 'on',
    selection: 'targeted',
  };
  const earlier = assessments.begin({ ...scope, head: 'c'.repeat(40) }, 'previous');
  const current = assessments.begin(scope, 'current');
  const { head, base } = scope;
  const dialog = {
    id: 'dialog',
    question: 'close',
    method: 'browser',
    environment: 'Desktop Chromium · Checkout',
    revision: head,
    executor: 'browser',
    actions: ['Open checkout and focus the email field.', 'Press Escape.'],
    inputs: 'guest',
    verdict: 'failed',
    assertion: 'visibility',
    evidence: 'browser-check',
    actual: 'Checkout stays open and the email field keeps focus.',
  };
  const run = { caseId: 'checkout-keyboard', version: '91fd828af2', id: 'run-1', step: 2 };
  const assessment = assessments.save(current.id, 0, {
    questions: [
      {
        id: 'close',
        required: true,
        kind: 'runtime',
        requirement: 'PR description',
        expected: 'Escape dismisses checkout and returns focus to the cart.',
      },
      {
        id: 'save',
        required: true,
        kind: 'runtime',
        requirement: 'Checkout keyboard navigation',
        expected: 'The cart receives focus.',
      },
      {
        id: 'mobile',
        required: true,
        kind: 'runtime',
        requirement: 'Mobile navigation',
        expected: 'Checkout can be dismissed on iOS.',
        gap: {
          reason: 'The mobile preview was unavailable.',
          owner: 'Mobile team',
          action: 'Publish a preview for this revision.',
        },
      },
    ],
    observations: [
      dialog,
      {
        ...dialog,
        id: 'before',
        revision: base,
        evidence: 'base-check',
        verdict: 'passed',
        actual: 'The cart receives focus.',
      },
      { ...dialog, id: 'verified-focus', question: 'save', evidence: 'focused-element' },
      { ...dialog, id: 'regression', question: 'save', method: 'test',
        run: { ...run, supports: 'verified-focus', assessmentId: current.id }, evidence: 'recording' },
    ],
    findings: [
      {
        id: 'modal/escape',
        title: 'Escape leaves keyboard users stuck in checkout',
        severity: 'high',
        impact: 'Shoppers cannot return to their cart with the keyboard once they enter an email address.',
        next: 'Handle Escape while a form field has focus. Return focus to the cart after closing checkout.',
        observations: ['dialog'],
      },
      {
        id: 'focus',
        title: 'Closing checkout fails to restore focus to the cart',
        severity: 'medium',
        impact: 'Keyboard users lose their place after exiting the dialog.',
        next: 'Restore focus to the button that opened checkout.',
        observations: ['verified-focus', 'regression'],
      },
    ],
  });
  const cases = [
    {
      id: run.caseId,
      version: run.version,
      title: 'Restore focus to the cart after checkout',
      change: 'updated',
      reason: 'Covers form fields.',
      framework: 'twright',
      status: 'failed',
      steps: [
        { line: 3, status: 'passed' },
        { line: 4, status: 'failed' },
      ],
      logs: [
        'Checkout opened. Focus moved to the email field.',
        'Escape pressed. Expected focus on Cart, received Email.',
      ],
      files: {
        'twright/regressions/checkout-keyboard/scenario.flow.md':
          '## Steps\n\n1. Open the checkout dialog.\n2. Press Escape.\n\n## Expected Outcome\n- The cart receives focus.',
        'twright/regressions/checkout-keyboard/driver.mjs':
          'export async function dismiss({ page }) {\n  await page.keyboard.press("Escape");\n  await expect(page.getByRole("button", {name: "Cart"})).toBeFocused();\n}',
        'twright/regressions/checkout-keyboard/case.injection.ts':
          'export function inventory(ctx) {\n  return ctx.json({ available: true });\n}',
        'twright/regressions/checkout-keyboard/case.json': '{"visible":"Cart"}',
      },
      video: hash,
      run: {
        ...run,
        actions: dialog.actions,
        actual: dialog.actual,
        expected: 'The cart receives focus.',
        evidence: 'recording',
      },
    },
    {
      id: 'close-button',
      version: 'ea20021',
      framework: 'native',
      status: 'passed',
      run: {
        id: 'button-run',
        actions: ['Click close.'],
        expected: 'Checkout disappears.',
        actual: 'Checkout disappears.',
      },
      files: { 'twright/regressions/close-button/case.test.mjs': 'test("Close",()=>{assert.equal(true,true)})' },
      reason: 'Existing pointer coverage.',
      title: 'Click Close to dismiss checkout',
      change: 'existing',
    },
  ];
  const regressions = {
    view: (id) => (id === assessment.id ? { head, cases } : undefined),
    capture: (id, runId) =>
      id === assessment.id && runId === run.id ? { trace: 'a'.repeat(32), session: 'owner' } : undefined,
    media: (id, runId) => (id === assessment.id && runId === run.id ? clip : undefined),
    live: () => ({ frame, message: 'Checking keyboard focus' }),
  };
  const pages = createReviewPages({
    assessments,
    regressions,
  });
  const overview = { assessment, state: 'complete', title: 'Improve keyboard navigation in checkout' };
  const detail = {
    ...overview,
    locations: { close: { path: 'src/Dialog.tsx', line: 52 } },
    observations: [
      {
        id: dialog.evidence,
        sha: head,
        input: { key: 'Escape' },
        output: { text: 'Checkout <img src=x onerror=alert(1)>' },
      },
    ],
    history: [assessment, earlier].map((a) => ({
      id: a.id,
      head: a.scope.head,
      created: a.created,
      conclusion: a.conclusion,
    })),
    maintenance: 'Expanded the existing keyboard test to cover form fields. The close button already has coverage.',
    ci: [
      {
        workflow: 'Web checks',
        head,
        name: 'Component tests',
        checkout: 'merge',
        status: 'completed',
        conclusion: 'success',
        steps: [
          { name: 'Run tests', conclusion: 'success' },
          { name: 'Mobile smoke test', conclusion: 'skipped' },
        ],
        url: 'https://github.com/example/storefront/actions/runs/1',
      },
    ],
  };
  const rights = new Set(['report', 'source']);
  const viewer = {
    traceSpan: async (binding, repository, session, trace) =>
      rights.has('trace') && session === 'owner' && trace === 'a'.repeat(32) ? 'b'.repeat(16) : undefined,
    authorize: async (binding, repository, key) =>
      binding === scope.binding && repository === scope.repository && rights.has(key),
  };
  let origin;
  const server = createServer(async (req, res) => {
    try {
      const request = new Request(origin + req.url, { headers: req.headers, method: req.method });
      const path = new URL(request.url).pathname;
      const response =
        (!preview && !req.headers.cookie?.includes('fixture=yes')) || !rights.has('report')
          ? new Response(null, { status: 401 })
          : path === '/qa/api/reviews'
            ? Response.json({ reviews: [overview] })
            : path === '/qa/api/reviews/' + current.id
              ? Response.json(detail)
              : path === '/qa/api/reviews/' + earlier.id
                ? Response.json({ ...detail, assessment: earlier, ci: [], observations: [] })
                : await pages(request, viewer);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(res);
      else res.end();
    } catch (error) {
      console.error(error);
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    review: origin + '/qa/reviews/' + current.id,
    cases,
    rights,
    close() {
      server.close();
      server.closeAllConnections();
      db.close();
    },
  };
}
