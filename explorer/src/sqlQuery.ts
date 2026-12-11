export const STARTER_SQL = `SELECT
  session_id,
  trace_id,
  span_id,
  name,
  data_type,
  numeric_value,
  string_value,
  boolean_value,
  source,
  comment,
  timestamp
FROM scores
WHERE timestamp >= now() - INTERVAL 7 DAY
  AND timestamp < now()
ORDER BY timestamp DESC
LIMIT 500`;

export const SQL_STORAGE_KEY = "softprobe.explorer.sql.v1";

export type SqlQueryResult = {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
};

export type SqlRun =
  | { status: "idle" }
  | { status: "running"; previous: SqlQueryResult | null }
  | { status: "ready"; result: SqlQueryResult }
  | { status: "error"; message: string; previous: SqlQueryResult | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRowMatrix(value: unknown): value is unknown[][] {
  return Array.isArray(value) && value.every((row) => Array.isArray(row));
}

export function parseSqlQueryResult(body: unknown): SqlQueryResult {
  if (!isRecord(body)) throw new Error("SQL response must be an object");
  const { columns, rows, row_count: rowCount } = body;
  if (!isStringArray(columns)) throw new Error("SQL response columns must be an array of strings");
  if (!isRowMatrix(rows)) throw new Error("SQL response rows must be arrays");
  if (typeof rowCount !== "number" || !Number.isFinite(rowCount)) {
    throw new Error("SQL response row_count must be a number");
  }
  return { columns, rows, rowCount };
}

export function visibleSqlResult(run: SqlRun): SqlQueryResult | null {
  switch (run.status) {
    case "idle":
      return null;
    case "ready":
      return run.result;
    case "running":
    case "error":
      return run.previous;
    default: {
      const exhaustive: never = run;
      return exhaustive;
    }
  }
}

function browserLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredSql(): string {
  try {
    return browserLocalStorage()?.getItem(SQL_STORAGE_KEY) ?? STARTER_SQL;
  } catch {
    return STARTER_SQL;
  }
}

export function writeStoredSql(sql: string): void {
  try {
    browserLocalStorage()?.setItem(SQL_STORAGE_KEY, sql);
  } catch {
    /* optional preference */
  }
}

function exportColumnNames(columns: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  });
}

export function exportRecords(result: SqlQueryResult): Record<string, unknown>[] {
  const names = exportColumnNames(result.columns);
  return result.rows.map((row) => {
    const record: Record<string, unknown> = {};
    names.forEach((name, index) => {
      const value = row[index];
      record[name] = value === undefined ? null : value;
    });
    return record;
  });
}

export function recordsToJsonl(records: readonly Record<string, unknown>[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n");
}

function csvField(value: unknown): string {
  if (value == null) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function recordsToCsv(records: readonly Record<string, unknown>[]): string {
  if (records.length === 0) return "";
  const headers = Object.keys(records[0] ?? {});
  const lines = [
    headers.map((header) => csvField(header)).join(","),
    ...records.map((record) => headers.map((header) => csvField(record[header])).join(",")),
  ];
  return lines.join("\r\n");
}

export function resultToCsv(result: SqlQueryResult): string {
  const records = exportRecords(result);
  if (records.length > 0) return recordsToCsv(records);
  return exportColumnNames(result.columns).map((name) => csvField(name)).join(",");
}

export function sqlCellText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
