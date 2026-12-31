import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const text = z.string().trim().min(1);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.number().int().positive();
const scopeSchema = z.strictObject({
  binding: text,
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  pr: positive,
  baseRef: text,
  headRef: text,
  base: sha,
  head: sha,
  requirements: text,
  suite: text,
  policy: text,
  selection: z.enum(['targeted', 'full']),
});
const question = z.strictObject({
  id: text,
  expected: text,
  requirement: text,
  kind: z.enum(['source', 'runtime']),
  required: z.boolean(),
  gap: z.strictObject({ reason: text, owner: text, action: text }).optional(),
  baseAbsent: z.literal(true).optional(),
});
const result = z.strictObject({
  id: text,
  question: text,
  revision: sha,
  actual: text,
  comparison: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  verdict: z.enum(['passed', 'failed']),
  evidence: text,
});
const observation = z.discriminatedUnion('method', [
  result.extend({ method: z.literal('source'), path: text, line: positive }),
  result.extend({
    method: z.enum(['browser', 'api', 'native', 'ci', 'test']),
    environment: text,
    inputs: text,
    assertion: text,
    executor: text,
    actions: z.array(text).min(1),
    run: z
      .strictObject({
        id: text,
        caseId: text,
        version: text,
        step: positive.optional(),
        assessmentId: text.optional(),
        supports: text.optional(),
      })
      .optional(),
  }),
]);
const finding = z.strictObject({
  id: text,
  title: text,
  impact: text,
  severity: z.enum(['high', 'medium', 'low']),
  next: text,
  observations: z.array(text).min(1),
});
const evidenceSchema = z.strictObject({
  questions: z.array(question),
  observations: z.array(observation),
  findings: z.array(finding),
});
export type ReviewScope = z.infer<typeof scopeSchema>;
export type ReviewEvidence = z.infer<typeof evidenceSchema>;
export type ReviewQuestion = z.infer<typeof question>;
export type ReviewObservation = z.infer<typeof observation>;
export type ReviewFinding = z.infer<typeof finding>;
export type Assessment = ReviewEvidence & {
  id: string;
  scope: ReviewScope;
  version: number;
  created: number;
  conclusion: 'neutral' | 'success' | 'action_required' | 'failure';
};

function unique<T extends { id: string }>(values: T[]) {
  const byId = new Map(values.map((v) => [v.id, v]));
  if (byId.size !== values.length) throw Error('Duplicate review identifier.');
  return byId;
}

// Only the controller's trusted collectors may supply observations. Agent prose is never an observation.
export function assess(scope: ReviewScope, data: ReviewEvidence): Assessment['conclusion'] {
  const questions = unique(data.questions);
  const observations = unique(data.observations);
  unique(data.findings);
  const passed = new Set<string>();
  let failed = false;
  for (const item of data.observations) {
    const rule = questions.get(item.question);
    if (!rule || (item.method === 'source') !== (rule.kind === 'source'))
      throw Error('Evidence does not answer this question.');
    if (item.revision !== scope.head && item.revision !== scope.base) throw Error('Wrong evidence revision.');
    if (item.revision !== scope.head) continue;
    if (item.method === 'test' && !item.run) throw Error('Missing test execution reference.');
    if (item.verdict === 'failed') failed = true;
    else passed.add(item.question);
  }
  for (const report of data.findings) {
    for (const id of report.observations) {
      const item = observations.get(id);
      if (item?.verdict !== 'failed' || item.revision !== scope.head)
        throw Error('Finding requires a failed head observation.');
    }
  }
  if (failed) return 'failure';
  if (data.questions.some((q) => q.required && (q.gap || !passed.has(q.id)))) return 'action_required';
  return passed.size ? 'success' : 'neutral';
}

export function attribution(review: Assessment, id: string) {
  const head = review.observations.find((o) => o.id === id);
  if (!head || head.revision !== review.scope.head || head.verdict !== 'failed')
    throw Error('Expected a failed head observation.');
  if (review.questions.find((q) => q.id === head.question)?.baseAbsent) return 'no_comparable_base';
  if (head.method === 'source' || review.scope.base === review.scope.head) return 'unknown';
  const matches = review.observations.filter(
    (o) =>
      o.revision === review.scope.base &&
      o.question === head.question &&
      o.method === head.method &&
      o.assertion === head.assertion &&
      o.environment === head.environment &&
      o.inputs === head.inputs &&
      isDeepStrictEqual(o.actions, head.actions) &&
      o.evidence !== head.evidence &&
      o.run?.caseId === head.run?.caseId &&
      o.run?.version === head.run?.version &&
      (!head.run || head.run.id !== o.run?.id),
  );
  if (!matches.length) return 'unknown';
  if (matches.every((o) => o.verdict === 'passed')) return 'new_regression';
  return matches.every(
    (o) =>
      o.verdict === 'failed' &&
      (head.comparison ? o.comparison === head.comparison : !o.comparison && o.actual === head.actual),
  )
    ? 'pre_existing'
    : 'unknown';
}

export class AssessmentStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS qa_assessments (
        serial INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, binding TEXT NOT NULL,
        repository TEXT NOT NULL, pr INTEGER NOT NULL, request TEXT NOT NULL,
        document TEXT NOT NULL, UNIQUE(binding, repository, pr, request)
      );
      CREATE INDEX IF NOT EXISTS qa_history ON qa_assessments(binding, repository, pr, serial);
    `);
  }
  private transaction(action: () => Assessment) {
    if (this.db.isTransaction) return action();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private read(row?: Record<string, unknown>): Assessment | undefined {
    return row ? JSON.parse(String(row.document)) : undefined;
  }
  get(id: string) {
    return this.read(this.db.prepare('SELECT document FROM qa_assessments WHERE id=?').get(id));
  }
  latest(binding: string, repository: string, pr: number) {
    return this.read(
      this.db
        .prepare(
          'SELECT document FROM qa_assessments WHERE binding=? AND repository=? AND pr=? ORDER BY serial DESC LIMIT 1',
        )
        .get(binding, repository, pr),
    );
  }
  history(binding: string, repository: string, pr: number) {
    return this.db
      .prepare('SELECT document FROM qa_assessments WHERE binding=? AND repository=? AND pr=? ORDER BY serial DESC')
      .all(binding, repository, pr)
      .map((row) => this.read(row)!);
  }
  begin(input: ReviewScope, requestId: string): Assessment {
    const scope = scopeSchema.parse(input);
    const key = [scope.binding, scope.repository, scope.pr, text.parse(requestId)];
    return this.transaction(() => {
      const existing = this.read(
        this.db
          .prepare('SELECT document FROM qa_assessments WHERE binding=? AND repository=? AND pr=? AND request=?')
          .get(...key),
      );
      if (existing) {
        if (!isDeepStrictEqual(scope, existing.scope)) throw Error('Conflicting review request.');
        return existing;
      }
      const review: Assessment = {
        id: randomUUID(),
        scope,
        created: Date.now(),
        version: 0,
        questions: [],
        observations: [],
        findings: [],
        conclusion: 'action_required',
      };
      this.db
        .prepare('INSERT INTO qa_assessments(id,binding,repository,pr,request,document) VALUES(?,?,?,?,?,?)')
        .run(review.id, ...key, JSON.stringify(review));
      return review;
    });
  }
  save(id: string, expectedVersion: number, input: ReviewEvidence): Assessment {
    const data = evidenceSchema.parse(input);
    return this.transaction(() => {
      const before = this.get(id);
      if (!before) throw Error('Unknown assessment.');
      const { scope } = before;
      if (this.latest(scope.binding, scope.repository, scope.pr)?.id !== id) throw Error('Superseded assessment.');
      const review: Assessment = { ...before, ...data, conclusion: assess(scope, data) };
      if (before.version > 0 && isDeepStrictEqual(review, before)) return before;
      if (before.version !== expectedVersion) throw Error('Stale review version.');
      const questions = unique(data.questions);
      const observations = unique(data.observations);
      for (const { gap: _gap, ...q } of before.questions) {
        const next = questions.get(q.id);
        if (!next || !isDeepStrictEqual({ ...next, gap: undefined }, { ...q, gap: undefined }))
          throw Error('Changed requirement needs a new assessment.');
      }
      if (before.observations.some((o) => !isDeepStrictEqual(o, observations.get(o.id))))
        throw Error('Cannot replace recorded evidence.');
      const reports = unique(data.findings);
      if (before.findings.some((f) => !f.observations.every((id) => reports.get(f.id)?.observations.includes(id))))
        throw Error('Cannot remove a confirmed finding.');
      review.version++;
      this.db.prepare('UPDATE qa_assessments SET document=? WHERE id=?').run(JSON.stringify(review), id);
      return review;
    });
  }
}
