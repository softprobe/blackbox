import { DatabaseSync } from 'node:sqlite';
import { AssessmentStore } from './qa-assessment.js';

export type PublishedFailure = { id: string; pr: number; comment: number; scenario: number; attempt: number };

type DashboardScope = { origin: string; workspaceId: string; repository: string };

export class QaStore {
  readonly db: DatabaseSync;
  readonly assessments: AssessmentStore;
  constructor(path: string, scope?: DashboardScope) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (
        name TEXT PRIMARY KEY, value BLOB NOT NULL, metadata TEXT, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS expiry ON records(expires);
    `);
    try {
      this.checkScope(scope);
      this.assessments = new AssessmentStore(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private checkScope(scope?: DashboardScope) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS dashboard_scope (
      id INTEGER PRIMARY KEY CHECK (id = 1), origin TEXT NOT NULL, workspace TEXT NOT NULL, repository TEXT NOT NULL
    )`);
    if (scope) {
      const otherReports = this.db
        .prepare(
          "SELECT 1 FROM records WHERE name LIKE 'run:%' AND json_extract(value, '$.repository') IS NOT ? LIMIT 1",
        )
        .get(scope.repository);
      const jobs = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='jobs'").get();
      const otherJobs =
        jobs &&
        this.db
          .prepare("SELECT 1 FROM jobs WHERE json_extract(details, '$.repository') IS NOT ? LIMIT 1")
          .get(scope.repository);
      if (otherReports || otherJobs) throw Error('Cannot assign another repository’s data to this workspace.');
      this.db
        .prepare('INSERT OR IGNORE INTO dashboard_scope VALUES(1, ?, ?, ?)')
        .run(scope.origin, scope.workspaceId, scope.repository);
    }
    const row = this.db.prepare('SELECT * FROM dashboard_scope WHERE id=1').get();
    if (
      row &&
      (!scope ||
        scope.origin !== row.origin ||
        scope.workspaceId !== row.workspace ||
        scope.repository !== row.repository)
    )
      throw Error('The private dashboard belongs to another Blackbox workspace or repository.');
  }

  // A test proposal may already have run the affected behavior against its application base.
  publishedFailure(repository: string, head: string): PublishedFailure | undefined {
    const row = this.db
      .prepare(`SELECT json_extract(report.value, '$.id') AS id,
        json_extract(report.value,'$.pr') AS pr, json_extract(report.value,'$.comment') AS comment,
        scenario.key+1 AS scenario, execution.key+1 AS attempt
      FROM records AS report, json_each(report.value,'$.cases') AS scenario,
           json_each(scenario.value,'$.runs') AS execution
      WHERE report.name LIKE 'run:%' AND report.expires > ?
        AND json_extract(report.value, '$.repository') = ?
        AND json_extract(report.value, '$.comment') > 0
        AND json_extract(scenario.value, '$.origin') LIKE 'twright/regressions/%'
        AND json_extract(scenario.value, '$.failed') = 1
        AND json_extract(execution.value, '$.base') = ?
        AND json_extract(execution.value, '$.matched') = 0
      ORDER BY report.expires DESC LIMIT 1`)
      .get(Date.now(), repository, head);
    if (
      !row ||
      typeof row.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(row.id) ||
      ![row.pr, row.comment, row.scenario, row.attempt].every((n) => Number.isSafeInteger(n) && Number(n) > 0)
    )
      return;
    return {
      id: row.id,
      pr: Number(row.pr),
      comment: Number(row.comment),
      scenario: Number(row.scenario),
      attempt: Number(row.attempt),
    };
  }

  hasRecording(repository: string, video: string) {
    return !!this.db
      .prepare(`SELECT 1 FROM records AS report,
        json_each(report.value, '$.cases') AS scenario,
        json_each(scenario.value, '$.runs') AS execution
      WHERE report.name LIKE 'run:%' AND report.expires > ?
        AND json_extract(report.value, '$.repository') = ?
        AND json_extract(execution.value, '$.video') = ?
      LIMIT 1`)
      .get(Date.now(), repository, video);
  }

  put(name: string, value: string | ArrayBuffer, options: { expirationTtl: number; metadata?: unknown }) {
    this.db
      .prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)')
      .run(
        name,
        typeof value === 'string' ? value : new Uint8Array(value),
        options.metadata ? JSON.stringify(options.metadata) : null,
        Date.now() + options.expirationTtl * 1000,
      );
  }

  get(name: string) {
    const record = this.db.prepare('SELECT value FROM records WHERE name=? AND expires>?').get(name, Date.now());
    return record?.value ?? null;
  }

  delete(name: string) {
    this.db.prepare('DELETE FROM records WHERE name=?').run(name);
  }

  list({ prefix }: { prefix: string }) {
    return {
      keys: this.db
        .prepare('SELECT name, metadata FROM records WHERE name LIKE ? AND expires>?')
        .all(prefix + '%', Date.now())
        .map(({ name, metadata }) => ({ name, metadata: JSON.parse(String(metadata)) })),
    };
  }

  purge() {
    this.db.prepare('DELETE FROM records WHERE expires<=?').run(Date.now());
  }
}
