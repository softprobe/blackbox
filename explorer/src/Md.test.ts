import { describe, expect, it } from "vitest";

import { safeHref } from "./Md";

/**
 * Md 的 XSS 防线：模型输出是不可信文本，marked 不消毒 href。
 * [click](javascript:alert(1)) 在修复前会渲染出可执行的 <a href="javascript:…">，
 * 而 API token 就躺在 localStorage 里。
 */
describe("safeHref —— URL 协议白名单", () => {
  it("javascript: 一律拒绝", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("  javascript:alert(document.cookie)")).toBeNull();
    expect(safeHref("JavaScript:alert(1)")).toBeNull();
  });

  it("data: / vbscript: / file: 拒绝", () => {
    expect(safeHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHref("vbscript:msgbox(1)")).toBeNull();
    expect(safeHref("file:///etc/passwd")).toBeNull();
  });

  it("http(s) 与 mailto 放行", () => {
    expect(safeHref("https://example.com/x?y=1")).toBe("https://example.com/x?y=1");
    expect(safeHref("http://localhost:8080")).toBe("http://localhost:8080");
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
  });

  it("锚点与相对路径放行", () => {
    expect(safeHref("#section")).toBe("#section");
    expect(safeHref("/docs/a")).toBe("/docs/a");
    expect(safeHref("./rel")).toBe("./rel");
    expect(safeHref("../up")).toBe("../up");
  });

  it("协议相对 URL(//host)不是相对路径,拒绝", () => {
    expect(safeHref("//evil.com/x")).toBeNull();
    expect(safeHref("//evil.com")).toBeNull();
    expect(safeHref(" //evil.com ")).toBeNull();
    // 三个斜杠同样不是合法相对路径
    expect(safeHref("///evil.com")).toBeNull();
  });

  it("空值与非法输入返回 null", () => {
    expect(safeHref(null)).toBeNull();
    expect(safeHref(undefined)).toBeNull();
    expect(safeHref("")).toBeNull();
    expect(safeHref("   ")).toBeNull();
  });
});
