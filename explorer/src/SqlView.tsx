import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ThemeProvider, createTheme } from "@mui/material/styles";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { ApiError, executeSqlQuery } from "./api";
import {
  exportRecords,
  readStoredSql,
  recordsToJsonl,
  resultToCsv,
  sqlCellText,
  visibleSqlResult,
  writeStoredSql,
  type SqlQueryResult,
  type SqlRun,
} from "./sqlQuery";

const sqlGridTheme = createTheme({
  palette: {
    mode: "light",
    background: { default: "#FBF9F4", paper: "#FBF9F4" },
    text: { primary: "#14130F", secondary: "#625D52" },
    divider: "#DBD5C7",
  },
  typography: {
    fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: 12,
  },
});

function downloadText(filename: string, contents: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function SqlResultGrid({ result }: { result: SqlQueryResult }) {
  const columns: GridColDef[] = result.columns.map((name, index) => ({
    field: `c${index}`,
    headerName: name,
    flex: 1,
    minWidth: 120,
  }));
  const rows = result.rows.map((row, id) => {
    const record: Record<string, string | number> = { id };
    result.columns.forEach((_, index) => {
      record[`c${index}`] = sqlCellText(row[index]);
    });
    return record;
  });
  return (
    <div className="sql-grid">
      <ThemeProvider theme={sqlGridTheme}>
        <DataGrid
          rows={rows}
          columns={columns}
          disableRowSelectionOnClick
          hideFooter
          density="compact"
          sx={{ border: "none", height: "100%" }}
        />
      </ThemeProvider>
    </div>
  );
}

export function SqlView() {
  const [sql, setSql] = useState(readStoredSql);
  const [run, setRun] = useState<SqlRun>({ status: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const visible = visibleSqlResult(run);
  const blank = sql.trim() === "";
  const canExport = visible != null && visible.columns.length > 0;

  useEffect(() => {
    writeStoredSql(sql);
  }, [sql]);

  useEffect(() => () => abortRef.current?.abort(), []);

  async function runQuery() {
    if (run.status === "running" || sql.trim() === "") return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const previous = visibleSqlResult(run);
    setRun({ status: "running", previous });
    try {
      const result = await executeSqlQuery(sql, controller.signal);
      if (controller.signal.aborted) return;
      setRun({ status: "ready", result });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.kind === "aborted") return;
      const message = err instanceof Error ? err.message : "Query failed";
      setRun({ status: "error", message, previous });
    }
  }

  function onKeyDown(event: ReactKeyboardEvent) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void runQuery();
    }
  }

  return (
    <div className="page sql-page" onKeyDown={onKeyDown}>
      <div className="page-head">
        <div>
          <h1>SQL</h1>
          <div className="page-sub">
            Run a DuckDB query on this workspace and export the rows as an eval dataset.
          </div>
        </div>
      </div>
      <textarea
        className="sql-editor"
        aria-label="SQL"
        spellCheck={false}
        value={sql}
        onChange={(event) => setSql(event.target.value)}
      />
      <div className="sql-toolbar">
        <button
          type="button"
          className="btn btn--primary"
          disabled={run.status === "running" || blank}
          onClick={() => void runQuery()}
        >
          Run
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canExport}
          onClick={() => {
            if (!visible) return;
            downloadText("eval-dataset.jsonl", recordsToJsonl(exportRecords(visible)), "application/x-ndjson");
          }}
        >
          Export JSONL
        </button>
        <button
          type="button"
          className="btn"
          disabled={!canExport}
          onClick={() => {
            if (!visible) return;
            downloadText("eval-dataset.csv", resultToCsv(visible), "text/csv;charset=utf-8");
          }}
        >
          Export CSV
        </button>
        <span className="sql-row-count">{visible?.rows.length ?? 0} rows</span>
      </div>
      {run.status === "error" ? (
        <div className="errbox" role="alert">
          <div className="errbox__t">{run.message}</div>
        </div>
      ) : null}
      {visible && visible.columns.length > 0 ? <SqlResultGrid result={visible} /> : null}
    </div>
  );
}
