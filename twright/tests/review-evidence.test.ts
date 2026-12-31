import { expect, it } from 'vitest';
import type { InvestigationObservation } from '../src/investigation.js';
import { attribution } from '../src/qa-assessment.js';
import { QaStore } from '../src/qa-store.js';
import { evaluateReview } from '../src/review-evidence.js';

const store = new QaStore(':memory:');
const review = store.assessments.begin(
  {
    binding: 'a',
    repository: 'owner/demo',
    pr: 9,
    baseRef: 'main',
    headRef: 'change',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    requirements: 'r',
    suite: 's',
    policy: 'p',
    selection: 'targeted',
  },
  'one',
);
const claim = {
  title: 'Unexpected count',
  severity: 'high',
  impact: 'Shows the wrong total',
  next: 'Include the last row',
  source: 'pr',
  rule: 'Show the total',
  check: { evidence: 'r', field: 'body', path: ['result', 'total'], op: 'equals', value: 3 },
};
const record: InvestigationObservation = {
  id: 'r',
  method: 'http',
  sha: review.scope.head,
  input: { runtime: 'python', revision: 'head', requests: [{ method: 'GET', path: '/count' }] },
  output: { responses: [{ status: 200, body: '{"result":{"total":2}}' }] },
  runId: 7,
};
function resolve(input: unknown, records = [record]) {
  return evaluateReview(
    review,
    { questions: [input], gaps: [], maintenance: 'Review existing tests' },
    records,
    claim.rule,
  ).evidence;
}
it('keeps independent failed checks separate even when their titles and advice match', () => {
  const status = { ...claim, check: { evidence: 'r', field: 'status', op: 'equals', value: 201 } };
  const result = evaluateReview(
    review,
    { questions: [claim, status, claim], gaps: [], maintenance: 'Use existing coverage' },
    [record],
    claim.rule,
  );
  expect(result.evidence.findings.map((f) => f.observations.length)).toEqual([1, 1]);
});
it('computes a mismatching head and equivalent passing base from recorded bodies', () => {
  const data = resolve({ ...claim, base: 'b' }, [
    record,
    {
      ...record,
      sha: review.scope.base,
      id: 'b',
      input: { ...record.input, revision: 'base' },
      output: { responses: [{ status: 200, body: '{"result":{"total":3}}' }] },
      runId: 8,
    },
  ]);
  const verified = store.assessments.save(review.id, 0, data);
  expect(verified.conclusion).toBe('failure');
  expect(verified.observations[0]?.actual).toBe('2');
  expect(attribution(verified, verified.observations[0]!.id)).toBe('new_regression');
});
it('derives browser focus independently of the agent and anchors source findings', () => {
  const focus = { ...claim, check: { field: 'focus', op: 'equals', value: 'Button', evidence: 'r' } };
  const res = resolve(focus, [
    {
      ...record,
      method: 'browser',
      input: { path: '/', runtime: 'node', actions: [{ action: 'press', value: 'Escape' }] },
      output: { status: 200, focus: 'Email' },
    },
  ]);
  expect(res.observations[0]?.actual).toBe('Email');
  const code = resolve(
    { ...claim, check: { field: 'line', line: 4, op: 'excludes', value: 'return null', evidence: 'r' } },
    [{ ...record, method: 'source', output: { path: 'a.ts', line: 3, text: 'function check() {\nreturn null\n}' } }],
  );
  expect(code.observations[0]).toMatchObject({ method: 'source', line: 4, verdict: 'failed' });
});
it.each([
  [claim, [{ ...record, sha: review.scope.base }]],
  [claim, [{ ...record, method: 'command' as const }]],
  [claim, [{ ...record, runId: undefined }]],
  [{ ...claim, rule: 'Made up' }, [record]],
  [{ ...claim, verdict: 'passed' }, [record]],
  [{ ...claim, check: { ...claim.check, path: ['result', 'missing'] } }, [record]],
])('leaves unverified claims unanswered', (claim, records) => {
  const data = resolve(claim, records);
  expect(data.findings).toHaveLength(0);
  expect(data.questions[0]?.gap).toBeTruthy();
});

it('projects only the asserted fact and never attributes a match from two redactions', () => {
  const check = { evidence: 'r', field: 'body', op: 'contains', value: 'count' };
  const data = resolve({ ...claim, check, base: 'b' }, [
    record,
    {
      ...record,
      sha: review.scope.base,
      id: 'b',
      output: { responses: [{ status: 200, body: 'private user\n{"lastName":"Jane"}' }] },
    },
  ]);
  expect(data.observations.map((o) => o.actual)).toEqual(['Absent', 'Absent']);
  expect(attribution({ ...review, ...data }, data.observations[0]!.id)).toBe('unknown');
  expect(JSON.stringify(data)).not.toMatch(/total":2|Jane|lastName|private user/);
});
it('does not copy browser text, HTTP response objects, URLs or multiline values into reports', () => {
  const privateValue = 'Private Customer';
  const page = resolve({ ...claim, check: { field: 'text', op: 'equals', value: 'Success', evidence: 'r' } }, [
    {
      ...record,
      method: 'browser',
      input: { runtime: 'node', path: '/?customer=Private Customer', actions: [] },
      output: { status: 200, text: privateValue },
    },
  ]);
  const response = resolve({ ...claim, check: { ...claim.check, path: ['result'] } }, [
    { ...record, output: { responses: [{ status: 200, body: JSON.stringify({ result: { name: privateValue } }) }] } },
  ]);
  for (const value of [page, response]) {
    expect(value.observations[0]?.actual).toMatch(/Differs/);
    expect(JSON.stringify(value)).not.toContain(privateValue);
  }
});

function browserCheck(
  output: Record<string, unknown>,
  field = 'text',
  actions: object[] = [{ action: 'wait', selector: '#results' }],
) {
  return resolve({ ...claim, check: { evidence: 'r', field, op: 'excludes', value: 'Sold out' } }, [
    {
      ...record,
      method: 'browser',
      input: { runtime: 'node', path: '/', actions },
      output,
    },
  ]);
}

it('requires successful browser navigation and a final positive readiness observation before asserting absence', () => {
  const result = { status: 200, ready: true, text: 'Three available' };
  for (const data of [
    browserCheck({ ...result, status: 500 }),
    browserCheck({ ...result, status: undefined }),
    browserCheck({ ...result, ready: false, text: 'Loading' }),
    browserCheck(result, 'text', []),
    browserCheck(result, 'text', [
      { action: 'wait', selector: '#results' },
      { action: 'click', selector: 'button' },
    ]),
  ]) {
    expect(data.observations).toEqual([]);
    expect(data.questions[0]?.gap).toBeTruthy();
  }
  expect(browserCheck(result).observations[0]?.verdict).toBe('passed');
  expect(browserCheck({ ...result, text: 'Sold out' }).observations[0]?.verdict).toBe('failed');
});

it('keeps unavailable focus distinct from an observed empty focus', () => {
  const result = { status: 200, ready: true, text: 'Results' };
  expect(browserCheck({ ...result, focus: null }, 'focus').questions[0]?.gap).toBeTruthy();
  expect(browserCheck({ ...result, focus: '' }, 'focus').observations[0]?.verdict).toBe('passed');
});

it('requires HTTP success and a positive response context for exclusions but verifies explicit error status checks', () => {
  const check = { evidence: 'r', field: 'body', op: 'excludes', value: 'Sold out' };
  const inspect = (status: number, body: string, extra: object = {}) =>
    resolve({ ...claim, check: { ...check, ...extra } }, [{ ...record, output: { responses: [{ status, body }] } }]);
  for (const data of [
    inspect(500, 'Results', { context: 'Results' }),
    inspect(500, 'Service unavailable', { op: 'contains', value: 'unavailable' }),
    inspect(200, 'Loading', { context: 'Results' }),
    inspect(200, 'Loading'),
    inspect(200, '{"state":""}', { path: ['state'] }),
  ])
    expect(data.questions[0]?.gap).toBeTruthy();
  expect(inspect(500, 'Error', { field: 'status', op: 'equals', value: 500 }).observations[0]?.verdict).toBe('passed');
  expect(inspect(500, 'Error', { field: 'status', op: 'equals', value: 200 }).observations[0]?.verdict).toBe('failed');
  expect(inspect(200, 'Results', { context: 'Results' }).observations[0]?.verdict).toBe('passed');
  expect(inspect(200, '{"state":"Sold out"}', { path: ['state'] }).observations[0]?.verdict).toBe('failed');
});
