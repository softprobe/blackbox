import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Assessment, ReviewEvidence } from './qa-assessment.js';
import { digest } from './qa-hosting.js';
import type { Progress } from './qa-suite.js';
import { type FrozenCase, frozenVersion } from './regression-manifest.js';
import { safe } from './review-evidence.js';

export type StoredCase = FrozenCase & {
  status: 'unrun' | 'blocked' | 'pending' | 'running' | 'passed' | 'failed';
  run?: {
    id: string;
    step?: number;
    evidence: string;
    actual: string;
    expected: string;
    actions: string[];
    url?: string;
  };
  logs?: string[];
  steps?: { line: number; status: string }[];
  video?: string;
  mediaPath?: string;
  capture?: { session: string; trace: string };
};
export type SuiteResult = { evidence: ReviewEvidence; maintenance: string; proposal?: string };
type Snapshot = {
  id: string;
  scope: Assessment['scope'];
  cases: StoredCase[];
  manifest: string;
  result?: SuiteResult;
};
const signature = (items: FrozenCase[]) =>
  digest(JSON.stringify(items.map(({ id, version, selected }) => [id, version, selected])));
export class RegressionStore {
  private frames = new Map<string, Progress>();
  constructor(private db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS qa_regression_snapshots (assessment TEXT PRIMARY KEY, snapshot TEXT NOT NULL)');
  }
  begin(assessment: Assessment, items: FrozenCase[]): Snapshot {
    const snapshot: Snapshot = {
      id: assessment.id,
      scope: assessment.scope,
      manifest: signature(items),
      cases: items.map((item) => ({
        ...item,
        status: !item.selected ? 'unrun' : item.blocked ? 'blocked' : 'pending',
      })),
    };
    this.db.prepare('INSERT INTO qa_regression_snapshots VALUES (?,?)').run(snapshot.id, JSON.stringify(snapshot));
    return snapshot;
  }
  save(snapshot: Snapshot) {
    this.db
      .prepare('UPDATE qa_regression_snapshots SET snapshot=? WHERE assessment=?')
      .run(JSON.stringify(snapshot), snapshot.id);
  }
  private load(id: string): Snapshot | undefined {
    const row = this.db.prepare('SELECT snapshot FROM qa_regression_snapshots WHERE assessment=?').get(id);
    if (!row) return;
    const saved: Snapshot = JSON.parse(String(row.snapshot));
    if (
      saved.id !== id ||
      signature(saved.cases) !== saved.manifest ||
      saved.cases.some((item) => frozenVersion(item.files) !== item.version)
    )
      throw Error('Regression snapshot unavailable.');
    return saved;
  }
  result(id: string) {
    const existing = this.load(id);
    if (existing && !existing.result) throw Error('Regression request already started.');
    return existing?.result;
  }
  tested(id: string, scope: Assessment['scope']) {
    const snapshot = this.load(id);
    if (
      !snapshot?.result ||
      !isDeepStrictEqual({ ...scope, selection: snapshot.scope.selection }, snapshot.scope) ||
      (scope.selection === 'full' && snapshot.scope.selection !== 'full')
    )
      throw Error('Stale test proposal.');
    return { cases: snapshot.cases, evidence: snapshot.result.evidence };
  }
  replay(id: string, scope: Assessment['scope']): FrozenCase[] {
    const snapshot = this.load(id);
    if (
      !snapshot?.result ||
      snapshot.scope.binding !== scope.binding ||
      snapshot.scope.repository !== scope.repository ||
      snapshot.scope.pr !== scope.pr ||
      snapshot.scope.headRef !== scope.headRef ||
      snapshot.scope.baseRef !== scope.baseRef
    )
      throw Error('Replay requires the original authorized PR.');
    return snapshot.cases.map(
      ({ id, title, version, framework, files, change, reason, selected, blocked, replaces }) => ({
        id,
        title,
        version,
        framework,
        files,
        change,
        reason,
        selected,
        blocked,
        replaces,
      }),
    );
  }
  view(id: string, includeSource: boolean) {
    const snapshot = this.load(id);
    if (!snapshot) return;
    return {
      id,
      head: snapshot.scope.head,
      selection: snapshot.scope.selection,
      maintenance: snapshot.result?.maintenance ?? 'Verifying regression tests.',
      proposal: snapshot.result?.proposal,
      cases: snapshot.cases.map(({ mediaPath: _, capture: _capture, files, steps, logs, video, run, ...row }) => ({
        ...row,
        title: includeSource ? row.title : safe(row.title),
        reason: includeSource ? row.reason : safe(row.reason),
        run: run && { ...run, actions: includeSource ? run.actions : [], evidence: includeSource ? run.evidence : '' },
        ...(includeSource ? { files, steps, logs, video } : {}),
      })),
    };
  }
  capture(id: string, runId: string) {
    return this.load(id)?.cases.find((c) => c.run?.id === runId)?.capture;
  }
  media(id: string, runId: string) {
    return this.load(id)?.cases.find((c) => c.run?.id === runId)?.mediaPath;
  }
  preview(id: string, caseId: string, data?: Progress) {
    const key = JSON.stringify([id, caseId]);
    if (!data) this.frames.delete(key);
    else this.frames.set(key, { ...this.frames.get(key), ...data });
  }
  live(id: string, caseId: string) {
    const frame = this.frames.get(JSON.stringify([id, caseId]));
    if (frame) return { step: frame.step, frame: frame.frame, message: frame.message };
  }
}
