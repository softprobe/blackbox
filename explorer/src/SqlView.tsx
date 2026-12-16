import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ThemeProvider, createTheme } from "@mui/material/styles";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { ApiError, executeSqlQuery } from "./api";
import { useT } from "./i18n";
import { SqlEditor, type SqlEditorHandle } from "./SqlEditor";
import {
  exportRecords,
  readStoredSql,
  recordsToJsonl,
  resultToCsv,
  sqlCellText,
  sqlFailureMessage,
  visibleSqlResult,
  writeStoredSql,
  type SqlQueryResult,
  type SqlRun,
} from "./sqlQuery";
import { DUCKLAKE_TABLES } from "./sqlSchema";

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

const SQL_PAGE_SIZE_OPTIONS = [25, 50, 100, 250] as const;
const SQL_DEFAULT_PAGE_SIZE = 50;

const SQL_EMPTY_COLUMNS = ["column_a", "column_b", "column_c", "column_d"] as const;
const SQL_EMPTY_ROW_COUNT = 8;

function SqlResultEmpty() {
  const t = useT();
  return (
    <div className="sql-grid sql-grid--empty" aria-label={t("sql.resultsAria")}>
      <table className="sql-empty-table">
        <thead>
          <tr>
            {SQL_EMPTY_COLUMNS.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: SQL_EMPTY_ROW_COUNT }, (_, row) => (
            <tr key={row}>
              {SQL_EMPTY_COLUMNS.map((name) => (
                <td key={`${row}-${name}`} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="sql-empty-table__msg">
        <b>{t("sql.emptyTitle")}</b>
        <span>{t("sql.emptySub")}</span>
      </div>
    </div>
  );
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
          key={`${result.columns.join("\0")}:${result.rows.length}`}
          rows={rows}
          columns={columns}
          disableRowSelectionOnClick
          density="compact"
          pagination
          pageSizeOptions={[...SQL_PAGE_SIZE_OPTIONS]}
          initialState={{
            pagination: {
              paginationModel: { page: 0, pageSize: SQL_DEFAULT_PAGE_SIZE },
            },
          }}
          showCellVerticalBorder
          showColumnVerticalBorder
          sx={{
            height: "100%",
            border: "1px solid",
            borderColor: "divider",
            "& .MuiDataGrid-columnHeaders": {
              borderBottom: "1px solid",
              borderColor: "divider",
              backgroundColor: "background.paper",
            },
            "& .MuiDataGrid-cell": {
              borderColor: "divider",
            },
            "& .MuiDataGrid-footerContainer": {
              borderTop: "1px solid",
              borderColor: "divider",
            },
          }}
        />
      </ThemeProvider>
    </div>
  );
}

export function SqlView() {
  const t = useT();
  const [sql, setSql] = useState(readStoredSql);
  const [run, setRun] = useState<SqlRun>({ status: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const editorRef = useRef<SqlEditorHandle>(null);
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
      setRun({ status: "error", message: sqlFailureMessage(err), previous });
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
          <h1>{t("sql.title")}</h1>
          <div className="page-sub">
            {t("sql.sub")}
          </div>
        </div>
      </div>
      <div className="sql-work">
        <SqlEditor ref={editorRef} value={sql} onChange={setSql} onRun={() => void runQuery()} />
        <aside className="sql-schema" aria-label={t("sql.schema")}>
          <div className="sql-schema__title">{t("sql.schema")}</div>
          <p className="sql-schema__hint">
            {t("sql.schemaHint")}
          </p>
          {DUCKLAKE_TABLES.map((table) => (
            <div key={table.name} className="sql-schema__group">
              <button
                type="button"
                className="sql-schema__table"
                onClick={() => editorRef.current?.insertTable(table.name)}
              >
                {table.name}
              </button>
              {table.columns.map((column) => (
                <button
                  key={column.name}
                  type="button"
                  className="sql-schema__col"
                  onClick={() => editorRef.current?.insert(`${table.name}.${column.name}`)}
                >
                  <span>{column.name}</span>
                  <span className="sql-schema__type">{column.type}</span>
                </button>
              ))}
            </div>
          ))}
        </aside>
      </div>
      <div className="sql-toolbar">
        <button
          type="button"
          className="btn btn--primary"
          disabled={run.status === "running" || blank}
          onClick={() => void runQuery()}
        >
          {t("sql.run")}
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
          {t("sql.exportJsonl")}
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
          {t("sql.exportCsv")}
        </button>
        <span className="sql-row-count">
          {visible
            ? visible.rows.length === 1
              ? t("sql.rowSingle", { n: visible.rows.length.toLocaleString() })
              : t("sql.rowsCount", { n: visible.rows.length.toLocaleString() })
            : t("sql.rowsCount", { n: 0 })}
        </span>
      </div>
      {run.status === "error" ? (
        <div className="errbox" role="alert">
          {run.message.split("\n\n").map((part, index) => (
            <div key={index} className={index === 0 ? "errbox__t" : "errbox__hint"}>
              {part}
            </div>
          ))}
        </div>
      ) : null}
      {visible && visible.columns.length > 0 ? (
        <SqlResultGrid result={visible} />
      ) : (
        <SqlResultEmpty />
      )}
    </div>
  );
}
