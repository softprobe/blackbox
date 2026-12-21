/**
 * @vitest-environment happy-dom
 */
import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { forceParsing } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { createElement } from "react";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, executeSqlQuery } from "./api";
import { SqlView } from "./SqlView";
import { SQL_STORAGE_KEY, STARTER_SQL } from "./sqlQuery";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    executeSqlQuery: vi.fn(),
  };
});

const runQuery = vi.mocked(executeSqlQuery);

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

describe("SqlView editor", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: memoryStorage(),
    });
    runQuery.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  async function mount() {
    await act(async () => {
      root.render(createElement(SqlView));
    });
  }

  function buttonNamed(name: string): HTMLButtonElement {
    const found = [...host.querySelectorAll("button")].find((node) => node.textContent === name);
    if (!(found instanceof HTMLButtonElement)) throw new Error(`Missing button ${name}`);
    return found;
  }

  it("highlights the stored starter query and keeps Run, exports, and schema visible", async () => {
    await mount();
    const content = host.querySelector(".cm-content");
    expect(content?.textContent).toContain("FROM scores");
    expect(content?.textContent).toContain("INTERVAL 7 DAY");
    expect(content?.textContent).toContain("LIMIT 500");
    expect(host.querySelectorAll(".tok-keyword").length).toBeGreaterThan(0);
    expect(buttonNamed("Run").disabled).toBe(false);
    expect(buttonNamed("Export JSONL").disabled).toBe(true);
    expect(buttonNamed("Export CSV").disabled).toBe(true);
    expect(host.querySelector("[aria-label='Schema']")?.textContent).toContain("score_configs");
    const schemaTables = [...host.querySelectorAll(".sql-schema__table")].map((node) => node.textContent);
    expect(schemaTables.slice(0, 2)).toEqual(["scores", "score_configs"]);
    expect(localStorage.getItem(SQL_STORAGE_KEY)).toBe(STARTER_SQL);
    expect(host.querySelector(".sql-grid--empty")?.textContent).toContain("No results yet");
    expect(host.querySelector(".sql-empty-table")).not.toBeNull();
    expect(host.querySelector(".MuiDataGrid-root")).toBeNull();
  });

  it("inserts a schema column into the SELECT list when the caret is after LIMIT", async () => {
    await mount();
    const scores = [...host.querySelectorAll(".sql-schema__group")].find(
      (node) => node.querySelector(".sql-schema__table")?.textContent === "scores",
    );
    const column = [...(scores?.querySelectorAll(".sql-schema__col") ?? [])].find(
      (node) => node.querySelector("span")?.textContent === "session_id",
    );
    if (!(column instanceof HTMLButtonElement)) throw new Error("Missing session_id column");
    const content = host.querySelector(".cm-content");
    if (!content) throw new Error("missing SQL editor");
    const editor = EditorView.findFromDOM(content);
    if (!editor) throw new Error("missing editor view");
    await act(async () => {
      const end = editor.state.doc.length;
      editor.dispatch({ selection: { anchor: end } });
      column.click();
    });
    const text = editor.state.doc.toString();
    expect(text).toContain("scores.session_id");
    expect(text).toMatch(/scores\.session_id\s*\nFROM scores/i);
    expect(text).not.toMatch(/LIMIT\s+\d+\s+scores\.session_id/i);
    expect(localStorage.getItem(SQL_STORAGE_KEY)).toContain("scores.session_id");
  });

  it("replaces the FROM table when a schema table is clicked", async () => {
    await mount();
    const traces = [...host.querySelectorAll(".sql-schema__table")].find(
      (node) => node.textContent === "traces",
    );
    if (!(traces instanceof HTMLButtonElement)) throw new Error("Missing traces table");
    const content = host.querySelector(".cm-content");
    if (!content) throw new Error("missing SQL editor");
    const editor = EditorView.findFromDOM(content);
    if (!editor) throw new Error("missing editor view");
    await act(async () => {
      traces.click();
    });
    const text = editor.state.doc.toString();
    expect(text).toMatch(/\nFROM traces\b/i);
    expect(text).not.toMatch(/\nFROM scores\b/i);
  });

  it("shows the workspace message when the SQL API returns 403", async () => {
    runQuery.mockRejectedValue(
      new ApiError("shared-scope raw SQL is forbidden", "forbidden", 403, "POST", "/v1/query/sql"),
    );
    await mount();
    await act(async () => {
      buttonNamed("Run").click();
    });
    expect(host.querySelector("[role='alert']")?.textContent).toBe(
      "SQL is not available for your workspace.",
    );
    expect(host.textContent).not.toContain("shared-scope raw SQL is forbidden");
    expect(runQuery).toHaveBeenCalledWith(STARTER_SQL, expect.any(AbortSignal));
  });

  it("shows a normal query failure and ignores an aborted run", async () => {
    runQuery.mockRejectedValue(new Error("Parser Error: syntax error"));
    await mount();
    await act(async () => {
      buttonNamed("Run").click();
    });
    expect(host.querySelector("[role='alert']")?.textContent).toBe("Parser Error: syntax error");

    runQuery.mockRejectedValue(new ApiError("Request aborted", "aborted", null, "POST", "/v1/query/sql"));
    await act(async () => {
      root.unmount();
      root = createRoot(host);
      root.render(createElement(SqlView));
    });
    await act(async () => {
      buttonNamed("Run").click();
    });
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  it("completes columns from the open editor", async () => {
    await mount();
    const content = host.querySelector(".cm-content");
    if (!content) throw new Error("missing SQL editor");
    const editor = EditorView.findFromDOM(content);
    if (!editor) throw new Error("missing editor view");
    const insert = "\nSELECT * FROM scores.";
    await act(async () => {
      const from = editor.state.doc.length;
      editor.dispatch({
        changes: { from, insert },
        selection: { anchor: from + insert.length },
      });
      forceParsing(editor);
      startCompletion(editor);
      const start = Date.now();
      while (Date.now() - start < 500 && currentCompletions(editor.state).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    const labels = currentCompletions(editor.state).map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["session_id", "numeric_value"]));
    expect(labels).not.toContain("http_request_body");
  });

  it("runs the editor query on Cmd+Enter and Ctrl+Enter", async () => {
    runQuery.mockResolvedValue({ columns: ["n"], rows: [[1]], rowCount: 1 });
    await mount();
    const content = host.querySelector(".cm-content");
    if (!(content instanceof HTMLElement)) throw new Error("Missing SQL editor");
    await act(async () => {
      content.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    expect(runQuery).toHaveBeenCalledTimes(1);
    await act(async () => {
      content.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role='alert']")).toBeNull();
    expect(host.textContent).toContain("1 row");
  });
});
