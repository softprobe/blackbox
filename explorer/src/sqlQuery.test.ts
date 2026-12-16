import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { SqlView } from "./SqlView";
import {
  exportRecords,
  parseSqlQueryResult,
  recordsToCsv,
  recordsToJsonl,
  resultToCsv,
  sqlCellText,
  SQL_VARIANT_CAST_HINT,
  sqlFailureMessage,
} from "./sqlQuery";
import { DUCKLAKE_TABLES, ducklakeSqlSchema } from "./sqlSchema";

const lakeBody = {
  columns: ["session_id", "payload"],
  rows: [
    ["ses-1", { ok: true, tags: ["a"] }],
    ["ses-2", null],
  ],
  row_count: 40,
};

describe("parseSqlQueryResult", () => {
  it("accepts a TheLake body and maps row_count without using it as the row length", () => {
    const parsed = parseSqlQueryResult(lakeBody);
    expect(parsed).toEqual({
      columns: ["session_id", "payload"],
      rows: lakeBody.rows,
      rowCount: 40,
    });
    expect(parsed.rows).toHaveLength(2);
  });

  it("rejects a missing column, a non-array row, and a non-object body", () => {
    expect(() => parseSqlQueryResult({ rows: [], row_count: 0 })).toThrow();
    expect(() =>
      parseSqlQueryResult({ columns: ["id"], rows: [{ id: 1 }], row_count: 1 }),
    ).toThrow();
    expect(() => parseSqlQueryResult("select 1")).toThrow();
    expect(() => parseSqlQueryResult(null)).toThrow();
  });
});

describe("eval dataset export", () => {
  it("writes one JSON object per row and keeps nested values as JSON", () => {
    const records = exportRecords(parseSqlQueryResult(lakeBody));
    const lines = recordsToJsonl(records).split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      session_id: "ses-1",
      payload: { ok: true, tags: ["a"] },
    });
    expect(JSON.parse(lines[1] ?? "")).toEqual({ session_id: "ses-2", payload: null });
  });

  it("quotes commas, quotes, and newlines, and writes null as an empty field", () => {
    const csv = recordsToCsv([
      { note: "hello, world", quote: 'say "hi"', lines: "a\nb", empty: null },
    ]);
    expect(csv).toBe('note,quote,lines,empty\r\n"hello, world","say ""hi""","a\nb",');
    expect(resultToCsv({ columns: ["name", "name"], rows: [], rowCount: 0 })).toBe("name,name_2");
  });

  it("suffixes repeated column names in export records", () => {
    expect(
      exportRecords({
        columns: ["name", "name", "name"],
        rows: [["a", "b", "c"]],
        rowCount: 1,
      }),
    ).toEqual([{ name: "a", name_2: "b", name_3: "c" }]);
  });
});

describe("sql cell text", () => {
  it("renders objects and arrays as JSON and leaves null blank", () => {
    expect(sqlCellText({ a: 1 })).toBe('{"a":1}');
    expect(sqlCellText([1, "b"])).toBe('[1,"b"]');
    expect(sqlCellText(null)).toBe("");
    expect(sqlCellText(undefined)).toBe("");
    expect(sqlCellText("ok")).toBe("ok");
  });
});

describe("sqlFailureMessage", () => {
  it("replaces a forbidden SQL response with the workspace message", () => {
    const forbidden = new ApiError(
      "shared-scope raw SQL is forbidden",
      "forbidden",
      403,
      "POST",
      "/v1/query/sql",
    );
    expect(sqlFailureMessage(forbidden)).toBe("SQL is not available for your workspace.");
    expect(sqlFailureMessage({ status: 403, kind: "server" })).toBe(
      "SQL is not available for your workspace.",
    );
    expect(sqlFailureMessage({ kind: "forbidden", status: 401 })).toBe(
      "SQL is not available for your workspace.",
    );
  });

  it("keeps other query failures", () => {
    expect(sqlFailureMessage(new Error("syntax error"))).toBe("syntax error");
    expect(sqlFailureMessage("nope")).toBe("Query failed");
  });

  it("adds a CAST hint when duckdb-rs cannot decode VARIANT result columns", () => {
    const raw =
      "Query execution failed: Conversion error from type Variant at index: 11, decoding Variant columns is not supported";
    const message = sqlFailureMessage(new Error(raw));
    expect(message).toContain(raw);
    expect(message).toContain(SQL_VARIANT_CAST_HINT);
    expect(message).toContain("CAST(col AS JSON)");
  });
});

describe("DuckLake schema helper", () => {
  it("lists scores, score_configs, traces, and logs with the starter score columns", () => {
    expect(DUCKLAKE_TABLES.map((table) => table.name)).toEqual([
      "scores",
      "score_configs",
      "traces",
      "logs",
    ]);
    const scores = ducklakeSqlSchema().scores ?? [];
    expect(scores).toEqual(expect.arrayContaining([
      "session_id",
      "trace_id",
      "span_id",
      "name",
      "data_type",
      "numeric_value",
      "string_value",
      "boolean_value",
      "source",
      "comment",
      "timestamp",
    ]));
  });
});

describe("SqlView", () => {
  it("shows the SQL heading, Run, exports, and the schema before a run", () => {
    const html = renderToStaticMarkup(createElement(SqlView));
    expect(html).toContain("<h1>SQL</h1>");
    expect(html).toContain(">Run<");
    expect(html).toContain("Export JSONL");
    expect(html).toContain("Export CSV");
    expect(html).toContain("aria-label=\"Schema\"");
    expect(html).toContain("traces");
    expect(html).toContain("logs");
    expect(html).toContain(">scores<");
    expect(html).toContain("score_configs");
    expect(html).toContain("session_id");
    expect(html).toContain("numeric_value");
    expect(html).toContain("No results yet");
    expect(html).toContain("sql-empty-table");
    expect(html).not.toContain("MuiDataGrid");
  });
});
