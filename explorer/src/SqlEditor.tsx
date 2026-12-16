import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
import { bracketMatching, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { ducklakeSqlSchema } from "./sqlSchema";

const sqlEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "var(--ink)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
    fontSize: "12.5px",
    lineHeight: "1.5",
    minHeight: "180px",
  },
  ".cm-content": { padding: "12px", caretColor: "var(--ink)" },
  ".cm-gutters": { display: "none" },
  ".cm-tooltip-autocomplete": {
    backgroundColor: "var(--surface)",
    color: "var(--ink)",
    border: "1px solid var(--border)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--surface-2)",
    color: "var(--ink)",
  },
});

export type SqlEditorHandle = {
  /** Insert at the caret. If the caret sits after a trailing LIMIT, insert before FROM. */
  insert: (snippet: string) => void;
  /** Replace the table name in the FROM clause (or insert `FROM name` when missing). */
  insertTable: (table: string) => void;
};

type SqlEditorProps = {
  value: string;
  onChange: (sql: string) => void;
  onRun: () => void;
};

function insertIntoSelectList(view: EditorView, snippet: string, fromClause: number) {
  const doc = view.state.doc.toString();
  const lineStart = doc.lastIndexOf("\n", fromClause - 1) + 1;
  const selectLine = doc.slice(lineStart, fromClause).trim();
  const text = selectLine.endsWith(",") ? `\n  ${snippet}` : `,\n  ${snippet}`;
  view.dispatch({
    changes: { from: fromClause, to: fromClause, insert: text },
    selection: { anchor: fromClause + text.length },
  });
  view.focus();
}

function insertAtCaret(view: EditorView, snippet: string) {
  const doc = view.state.doc.toString();
  const { from, to } = view.state.selection.main;
  if (from !== to) {
    view.dispatch({
      changes: { from, to, insert: snippet },
      selection: { anchor: from + snippet.length },
    });
    view.focus();
    return;
  }
  // Fresh load leaves the caret at 0; after edits it often sits past LIMIT.
  // Either spot turns a schema click into `LIMIT 500 scores` / leading junk.
  const fromClause = doc.search(/\nFROM\s+/i);
  const atEndAfterLimit = from === doc.length && /\nLIMIT\s+\d+\s*$/i.test(doc);
  if (fromClause >= 0 && (from === 0 || atEndAfterLimit)) {
    insertIntoSelectList(view, snippet, fromClause);
    return;
  }
  const before = from > 0 ? view.state.sliceDoc(from - 1, from) : "";
  const text = before !== "" && !/\s/.test(before) ? ` ${snippet}` : snippet;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
  });
  view.focus();
}

function replaceFromTable(view: EditorView, table: string) {
  const doc = view.state.doc.toString();
  const match = /\bFROM\s+([A-Za-z_][\w]*)/i.exec(doc);
  if (match && match.index != null) {
    const nameStart = match.index + match[0].length - match[1]!.length;
    const nameEnd = nameStart + match[1]!.length;
    view.dispatch({
      changes: { from: nameStart, to: nameEnd, insert: table },
      selection: { anchor: nameStart, head: nameStart + table.length },
    });
    view.focus();
    return;
  }
  insertAtCaret(view, `FROM ${table}`);
}

export const SqlEditor = forwardRef<SqlEditorHandle, SqlEditorProps>(function SqlEditor(
  { value, onChange, onRun },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRun);
  const initialSql = useRef(value);
  onChangeRef.current = onChange;
  onRunRef.current = onRun;

  useImperativeHandle(ref, () => ({
    insert(snippet: string) {
      const view = viewRef.current;
      if (!view) return;
      insertAtCaret(view, snippet);
    },
    insertTable(table: string) {
      const view = viewRef.current;
      if (!view) return;
      replaceFromTable(view, table);
    },
  }), []);

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialSql.current,
        extensions: [
          history(),
          bracketMatching(),
          autocompletion(),
          syntaxHighlighting(classHighlighter),
          sql({
            dialect: PostgreSQL,
            schema: ducklakeSqlSchema(),
            upperCaseKeywords: true,
          }),
          sqlEditorTheme,
          keymap.of([
            {
              key: "Mod-Enter",
              preventDefault: true,
              stopPropagation: true,
              run: () => {
                onRunRef.current();
                return true;
              },
            },
            ...completionKeymap,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onChangeRef.current(update.state.doc.toString());
          }),
          EditorView.contentAttributes.of({ "aria-label": "SQL", spellcheck: "false" }),
          EditorView.lineWrapping,
          placeholder("SELECT …"),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
  }, [value]);

  return <div ref={hostRef} className="sql-editor" />;
});
