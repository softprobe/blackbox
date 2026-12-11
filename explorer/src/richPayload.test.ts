import { describe, expect, it } from "vitest";

import {
  looksLikeHtml,
  looksLikeMarkdown,
  parsePayload,
} from "./richPayload";

describe("looksLikeMarkdown", () => {
  it("detects headings and bold used in agent answers", () => {
    const src = `I traced this end-to-end.

## Summary

The Agent does **not** get config pushed.`;
    expect(looksLikeMarkdown(src)).toBe(true);
  });

  it("rejects short plain paths", () => {
    expect(looksLikeMarkdown('{"filePath":"D:\\\\a\\\\b.java"}')).toBe(false);
    expect(looksLikeMarkdown("hello")).toBe(false);
  });
});

describe("looksLikeHtml", () => {
  it("detects real HTML fragments", () => {
    expect(looksLikeHtml("<div><p>Hello</p></div>")).toBe(true);
  });

  it("rejects agent angle-bracket tags", () => {
    expect(looksLikeHtml("<path>D:\\Glin\\softprobe</path>")).toBe(false);
    expect(looksLikeHtml("<file>00001| package io.softprobe</file>")).toBe(false);
  });
});

describe("parsePayload", () => {
  it("parses JSON objects and arrays", () => {
    expect(parsePayload('{"a":1}')).toEqual({ kind: "json", value: { a: 1 } });
    expect(parsePayload("[1,2]")).toEqual({ kind: "json", value: [1, 2] });
  });

  it("keeps markdown as text", () => {
    const md = "## Summary\n\nThe Agent does **not** push.";
    expect(parsePayload(md)).toEqual({ kind: "text", value: md });
  });

  it("falls back when braces are not JSON", () => {
    expect(parsePayload("{not json")).toEqual({ kind: "text", value: "{not json" });
  });
});
