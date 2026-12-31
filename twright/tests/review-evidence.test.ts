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
      output: { focus: 'Email' },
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
