import { useMemo } from "react";
import { ThemeProvider, createTheme } from "@mui/material/styles";
import { JsonViewer, defineDataType } from "@textea/json-viewer";
import DOMPurify from "dompurify";

import { Md } from "./Md";
import {
  looksLikeHtml,
  looksLikeMarkdown,
  parsePayload,
} from "./richPayload";

const jvTheme = createTheme({
  palette: { mode: "light" },
  typography: {
    fontFamily: "inherit",
    fontSize: 12,
  },
  shape: { borderRadius: 0 },
  components: {
    MuiPaper: {
      styleOverrides: {
        root: { borderRadius: 0 },
        rounded: { borderRadius: 0 },
      },
    },
  },
});

function SafeHtml({ src }: { src: string }) {
  const html = useMemo(
    () =>
      DOMPurify.sanitize(src, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ["script", "iframe", "object", "embed", "form"],
        FORBID_ATTR: ["onerror", "onload", "onclick", "style"],
      }),
    [src],
  );
  return <div className="rich-html" dangerouslySetInnerHTML={{ __html: html }} />;
}

const markdownLeafType = defineDataType<string>({
  is: (value) => typeof value === "string" && looksLikeMarkdown(value),
  Component: ({ value }) => <Md src={value} className="rich-leaf-md" />,
});

const htmlLeafType = defineDataType<string>({
  is: (value) =>
    typeof value === "string" && looksLikeHtml(value) && !looksLikeMarkdown(value),
  Component: ({ value }) => <SafeHtml src={value} />,
});

const VALUE_TYPES = [markdownLeafType, htmlLeafType];

function TextBody({ text }: { text: string }) {
  if (!text) return <span className="rich-empty">—</span>;
  if (looksLikeMarkdown(text)) return <Md src={text} />;
  if (looksLikeHtml(text)) return <SafeHtml src={text} />;
  return <pre className="rich-plain">{text}</pre>;
}

type Props = {
  content: string;
  /** Prefer prose layout (agent/user messages) even when content is plain text. */
  message?: boolean;
};

export function RichPayloadView({ content, message }: Props) {
  const parsed = useMemo(() => parsePayload(content ?? ""), [content]);

  if (parsed.kind === "json") {
    return (
      <div className="rich-payload rich-payload--json">
        <ThemeProvider theme={jvTheme}>
          <JsonViewer
            value={parsed.value}
            theme="light"
            valueTypes={VALUE_TYPES}
            displayDataTypes={false}
            displaySize
            enableClipboard
            rootName={false}
            defaultInspectDepth={2}
            quotesOnKeys={false}
            sx={{
              backgroundColor: "transparent",
              fontSize: 11.5,
              fontFamily: "var(--font-mono), ui-monospace, monospace",
              padding: 0,
              width: "100%",
              height: "auto",
              maxHeight: "none",
              overflow: "visible",
              borderRadius: 0,
              "&.MuiPaper-rounded": { borderRadius: 0 },
              "& .MuiPaper-root": { borderRadius: 0 },
            }}
          />
        </ThemeProvider>
      </div>
    );
  }

  return (
    <div className={`rich-payload${message ? " rich-payload--message" : ""}`}>
      <TextBody text={parsed.value} />
    </div>
  );
}
