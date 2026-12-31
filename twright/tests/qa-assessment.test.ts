import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { assess, attribution, type ReviewEvidence, type ReviewScope } from '../src/qa-assessment.js';
import { QaStore } from '../src/qa-store.js';

const scope: ReviewScope = {
  binding: 'w1/installation',
  repository: 'org/app',
  pr: 9,
  baseRef: 'main',
  headRef: 'branch',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  requirements: 'issue:1',
  suite: 'v1',
  policy: 'review',
  selection: 'targeted',
};
const rule = { id: 'q', requirement: 'issue:1', expected: 'One event', kind: 'runtime', required: true } as const;
const observed = {
  id: 'o',
  question: rule.id,
  revision: scope.head,
  actual: 'Two events',
  verdict: 'failed' as const,
  evidence: 'http:1',
  method: 'api' as const,
  environment: 'Linux',
  inputs: 'event=1',
  assertion: 'count',
  executor: 'worker',
  actions: ['Send twice', 'Read persisted event IDs'],
};
const finding = {
  id: 'f',
  title: 'Duplicated event',
  impact: 'Processes the event twice',
  severity: 'high' as const,
  next: 'Deduplicate',
  observations: ['o'],
};
const failed: ReviewEvidence = { questions: [rule], observations: [observed], findings: [finding] };
const passed = { ...observed, verdict: 'passed' as const, actual: 'One event' };
const clean = { questions: [rule], observations: [passed], findings: [] };
const empty = { questions: [], observations: [], findings: [] };

it('adds review history to existing private storage and fences stale results even when the head is shared', () => {
  const path = mkdtempSync(join(tmpdir(), 'twright-db-'));
  const file = join(path, 'qa.db');
  const original = new DatabaseSync(file);
  original.exec(
    "CREATE TABLE records(name TEXT PRIMARY KEY,value BLOB NOT NULL,metadata TEXT,expires INTEGER NOT NULL); INSERT INTO records VALUES ('video','retained',NULL,9999999999999)",
  );
  original.close();
  const store = new QaStore(file);
  const review = store.assessments.begin(scope, 'delivery');
  const saved = store.assessments.save(review.id, 0, failed);
  expect(saved.conclusion).toBe('failure');
  store.db.close();
  const restarted = new QaStore(file);
  try {
    expect(restarted.get('video')).toBe('retained');
    const db = restarted.assessments;
    expect(db.begin(scope, 'delivery')).toEqual(saved);
    expect(db.save(review.id, 0, failed)).toEqual(saved);
    expect(() => db.save(review.id, 0, clean)).toThrow('Stale');
    expect(() => db.save(review.id, 1, clean)).toThrow('recorded evidence');
    expect(() => db.save(review.id, 1, { ...failed, findings: [] })).toThrow('confirmed finding');
    expect(() => db.save(review.id, 1, { ...failed, questions: [] })).toThrow();
    expect(() => db.save(review.id, 1, { ...failed, questions: [{ ...rule, expected: 'Two events' }] })).toThrow(
      'requirement',
    );
    const retarget = { ...scope, baseRef: 'release' };
    expect(() => db.begin(retarget, 'delivery')).toThrow('Conflicting');
    db.begin({ ...scope, pr: 10 }, 'delivery');
    db.begin({ ...scope, binding: 'another' }, 'delivery');
    const fresh = db.begin(retarget, 'retarget');
    expect(fresh.conclusion).toBe('action_required');
    expect(() => db.save(review.id, 1, failed)).toThrow('Superseded');
    const verified = db.save(fresh.id, 0, clean);
    expect(verified.conclusion).toBe('success');
    expect(db.history(scope.binding, scope.repository, 9)).toEqual([verified, saved]);
    expect(db.latest(scope.binding, scope.repository, 9)).toEqual(verified);
    expect(db.get(review.id)).toEqual(saved);
  } finally {
    restarted.db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it('allows zero tests, keeps gaps explicit and never substitutes source for runtime proof', () => {
  expect(assess(scope, empty)).toBe('neutral');
  expect(assess(scope, { ...empty, questions: [rule] })).toBe('action_required');
  const blocked = { ...rule, id: 'blocked', gap: { reason: 'iOS', owner: 'admin', action: 'Connect iOS' } };
  expect(assess(scope, { ...clean, questions: [rule, blocked] })).toBe('action_required');
  expect(assess(scope, { ...failed, questions: [rule, blocked] })).toBe('failure');
  const source = {
    method: 'source' as const,
    id: 'o',
    question: 'q',
    revision: scope.head,
    verdict: 'failed' as const,
    path: 'src/job.ts',
    line: 4,
    actual: 'No validation',
    evidence: 'blob:sha',
  };
  expect(() => assess(scope, { ...failed, observations: [source] })).toThrow('question');
  expect(assess(scope, { ...failed, questions: [{ ...rule, kind: 'source' }], observations: [source] })).toBe(
    'failure',
  );
  expect(() => assess(scope, { ...failed, observations: [{ ...observed, method: 'test' }] })).toThrow('execution');
  for (const item of [passed, { ...observed, revision: scope.base }, { ...observed, revision: '3'.repeat(40) }])
    expect(() => assess(scope, { ...failed, observations: [item] })).toThrow();
});

it('attributes only equivalent independent results', () => {
  const db = new QaStore(':memory:');
  try {
    const reports = db.assessments;
    const baseline = { ...passed, revision: scope.base, id: 'b', evidence: 'http:2' };
    const original = reports.save(reports.begin(scope, '1').id, 0, failed);
    expect(attribution(original, 'o')).toBe('unknown');
    const compare = (other: typeof baseline | typeof observed) =>
      attribution({ ...original, observations: [observed, other] }, 'o');
    expect(compare(baseline)).toBe('new_regression');
    expect(compare({ ...baseline, verdict: 'failed', actual: observed.actual })).toBe('pre_existing');
    for (const patch of [
      { verdict: 'failed' as const },
      { inputs: 'event=2' },
      { actions: ['Read'] },
      { assertion: 'status' },
      { environment: 'mac' },
      { evidence: observed.evidence },
    ])
      expect(compare({ ...baseline, ...patch })).toBe('unknown');
    expect(attribution({ ...original, questions: [{ ...rule, baseAbsent: true }] }, 'o')).toBe('no_comparable_base');
  } finally {
    db.db.close();
  }
});
