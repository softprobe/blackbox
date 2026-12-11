/**
 * 模型输出的 markdown 渲染。
 *
 * 之前这里是裸文本 —— 模型答案里的 `## 标题`、`**加粗**`、反引号、`---`
 * 全部以字面量糊在屏幕上，五行灰字挤成一坨没人读得下去。那是这一页
 * 最丑的东西，也是最好修的。
 *
 * 两道安全线，缺一不可：
 *
 * 1. HTML 一律转义：模型输出是**文本**，不是要执行的标记。真实数据里就有
 *    `output=<file> 00001| package io.softprobe…` 这种内容，把它当标签解析
 *    既是渲染错误也是 XSS 入口。转义之后 `<file>` 原样显示，正是想要的。
 * 2. URL 协议白名单：marked 不消毒 href —— [click](javascript:alert(1))
 *    会渲染出可执行的 <a href="javascript:…">。模型输出是不可信文本，而
 *    API token 就躺在 localStorage 里，一个 javascript: 链接就够把它送走。
 *    link 与 image 两个 renderer 都过 safeHref，非 http(s)/mailto/相对路径
 *    一律剥成纯文本。
 */

import { useMemo, useState } from "react";
import { Marked } from "marked";

import { useT } from "./i18n";

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

/**
 * href / src 的协议白名单。
 *
 * 只允许 http(s) / mailto / 锚点 / 相对路径；javascript:、data:、vbscript:
 * 等一律返回 null（渲染方据此剥成纯文本）。`new URL` 负责解析，不自己写
 * 正则 —— "java\tscript:" 这类变形由解析器兜住。
 */
export function safeHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const u = raw.trim();
  if (!u) return null;
  // 协议相对 URL(//evil.com 继承当前协议跳外站)不是「相对路径」,
  // 解析器会按当前协议放行它 —— 必须在解析前显式拒绝
  if (u.startsWith("//")) return null;
  // 锚点与相对路径没有协议可言，放行
  if (
    u.startsWith("#") ||
    u.startsWith("/") ||
    u.startsWith("./") ||
    u.startsWith("../")
  ) {
    return u;
  }
  try {
    const proto = new URL(u, "https://placeholder.invalid").protocol;
    return proto === "http:" || proto === "https:" || proto === "mailto:" ? u : null;
  } catch {
    return null;
  }
}

/** marked 的 renderer this 指向内部 _Renderer；我们只要 parseInline，
    用宽松声明 + 内部收窄，不与 marked 的泛型签名缠类型 */
const parseInline = (self: unknown, tokens: unknown[] | undefined): string =>
  (self as { parser: { parseInline: (t: unknown[]) => string } }).parser.parseInline(
    tokens ?? [],
  );

const md = new Marked({ gfm: true, breaks: true });
md.use({
  renderer: {
    html: (t: { raw?: string }) => esc(t.raw ?? ""),
    link(
      this: unknown,
      t: { href?: string | null; title?: string | null; tokens?: unknown[] },
    ): string {
      const text = parseInline(this, t.tokens);
      const href = safeHref(t.href);
      // 协议被拒：保留链接文字本身，剥掉可执行的 href
      if (!href) return text;
      const title = t.title ? ` title="${esc(t.title)}"` : "";
      return `<a href="${esc(href)}"${title} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
    image(
      this: unknown,
      t: { href?: string | null; title?: string | null; text?: string },
    ): string {
      const href = safeHref(t.href);
      const alt = esc(t.text ?? "");
      if (!href) return alt;
      const title = t.title ? ` title="${esc(t.title)}"` : "";
      return `<img src="${esc(href)}" alt="${alt}"${title}>`;
    },
  },
});

export function Md({ src, className }: { src: string; className?: string }) {
  const html = useMemo(() => md.parse(src, { async: false }) as string, [src]);
  return (
    <div className={`md${className ? ` ${className}` : ""}`}
      dangerouslySetInnerHTML={{ __html: html }} />
  );
}

/** 折叠容器：默认钳制到 n 行，超出才给展开按钮。
 *
 *  钳制用 CSS line-clamp 而不是按字符截断 —— 截断点由实际列宽决定，
 *  不是猜出来的字符数；展开时只是去掉钳制，正文不重排。
 *
 *  「超出才给按钮」要用测量，不能用字数猜：渲染后的 markdown 里一个
 *  ## 标题占的高度和一行正文不一样。 */
export function Clamp({
  lines, children, chars,
}: {
  lines: number;
  children: React.ReactNode;
  /** 展开按钮上写清全文多长 —— 决定「要不要点」的是篇幅，不是好奇心 */
  chars?: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);

  return (
    <div className="clamp">
      <div
        className={`clamp__b${open ? " is-open" : ""}`}
        style={open ? undefined : ({ ["--lines" as string]: String(lines) })}
        ref={(el) => {
          if (el) setOver(el.scrollHeight - el.clientHeight > 4);
        }}
      >
        {children}
      </div>
      {over || open ? (
        <button className="clamp__t" onClick={() => setOpen(!open)}>
          {open
            ? t("md.collapse")
            : chars
              ? t("md.expandN", { n: chars.toLocaleString() })
              : t("md.expand")}
        </button>
      ) : null}
    </div>
  );
}
