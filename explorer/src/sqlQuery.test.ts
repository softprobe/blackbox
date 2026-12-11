import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SqlView } from "./SqlView";
import {
  exportRecords,
  parseSqlQueryResult,
  recordsToCsv,
  recordsToJsonl,
  resultToCsv,
  sqlCellText,
} from "./sqlQuery";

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

describe("SqlView", () => {
  it("shows the SQL heading, Run, and the starter query before a run", () => {
    const html = renderToStaticMarkup(createElement(SqlView));
    expect(html).toContain("<h1>SQL</h1>");
    expect(html).toContain(">Run<");
    expect(html).toContain("FROM scores");
    expect(html).toContain("INTERVAL 7 DAY");
    expect(html).toContain("LIMIT 500");
    expect(html).not.toContain("MuiDataGrid");
  });
});
