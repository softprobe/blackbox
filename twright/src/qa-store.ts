import { DatabaseSync } from 'node:sqlite';
import { AssessmentStore } from './qa-assessment.js';

export class QaStore {
  readonly db: DatabaseSync;
  readonly assessments: AssessmentStore;
  constructor(path: string) {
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
    this.assessments = new AssessmentStore(this.db);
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
