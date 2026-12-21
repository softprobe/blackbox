/**
 * EN / CN 词典一致性闸门：同 key、同占位符、en 不含汉字。
 * 另扫 UI 源码里的字符串字面量，防止「；」这类中文标点溜进英文模式。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  detectLang,
  eachI18nEntry,
  roundsUnit,
  stepsUnit,
  tracesUnit,
  translate,
  unitLabel,
  type TKey,
} from "./i18n";
import { shellZh } from "./i18n/shell";
import { manageZh } from "./i18n/manage";
import { inspectZh } from "./i18n/inspect";
import { authZh } from "./i18n/auth";

const HAN = /[\u4e00-\u9fff]/;
const PH = /\{(\w+)\}/g;
const DIR = path.dirname(fileURLToPath(import.meta.url));

function placeholders(s: string): Set<string> {
  return new Set([...s.matchAll(PH)].map((m) => m[1]));
}

describe("i18n EN/CN consistency", () => {
  it("every key exists in both langs with matching placeholders; en has no Chinese", () => {
    let n = 0;
    eachI18nEntry((key, values) => {
      n += 1;
      expect(values.en, key).not.toMatch(HAN);
      expect([...placeholders(values.zh)].sort(), key).toEqual(
        [...placeholders(values.en)].sort(),
      );
    });
    expect(n).toBeGreaterThan(200);
  });

  it("modular dictionaries have disjoint keys with zero overwrites", () => {
    const modules = [
      ["shell", shellZh],
      ["manage", manageZh],
      ["inspect", inspectZh],
      ["auth", authZh],
    ] as const;
    const seen = new Map<string, string>();
    const collisions: string[] = [];
    for (const [modName, dict] of modules) {
      for (const key of Object.keys(dict)) {
        const prev = seen.get(key);
        if (prev) collisions.push(`${key} (${prev} & ${modName})`);
        else seen.set(key, modName);
      }
    }
    expect(collisions).toEqual([]);
  });

  it("unit helpers pick singular/plural for English and same glyph for Chinese", () => {
    const tEn = (key: TKey) => translate("en", key);
    const tZh = (key: TKey) => translate("zh", key);
    expect(roundsUnit(tEn, 1)).toBe("round");
    expect(roundsUnit(tEn, 3)).toBe("rounds");
    expect(roundsUnit(tZh, 1)).toBe("轮");
    expect(stepsUnit(tZh, 4)).toBe("步");
    expect(tracesUnit(tEn, 1)).toBe("trace");
    expect(tracesUnit(tEn, 2)).toBe("traces");
    expect(unitLabel(tEn, 1, "v62.stepsUnitOne", "v62.stepsUnit")).toBe("step");
  });

  it("traceMeta and streamTotal interpolate units without leftover braces or Chinese in en", () => {
    const tEn = (key: TKey, vars?: Record<string, string | number>) =>
      translate("en", key, vars);
    const meta = tEn("v62.traceMeta", {
      r: 1,
      s: 4,
      ru: roundsUnit(tEn, 1),
      su: stepsUnit(tEn, 4),
    });
    expect(meta).toBe("1 round · 4 steps");
    expect(meta).not.toMatch(/[{}]/);
    expect(meta).not.toMatch(HAN);
    expect(tEn("v62.streamTotal", { n: 1, ru: roundsUnit(tEn, 1) })).toBe("1 round");
    expect(tEn("v62.streamTotal", { n: 3, ru: roundsUnit(tEn, 3) })).toBe("3 rounds");
    expect(tEn("v62.capNoteJoin")).toBe("; ");
    expect(tEn("v62.capNoteJoin")).not.toMatch(HAN);

    const tZh = (key: TKey, vars?: Record<string, string | number>) =>
      translate("zh", key, vars);
    expect(
      tZh("v62.traceMeta", {
        r: 1,
        s: 4,
        ru: roundsUnit(tZh, 1),
        su: stepsUnit(tZh, 4),
      }),
    ).toBe("1 轮 · 4 步");
    expect(tZh("v62.streamTotal", { n: 1, ru: roundsUnit(tZh, 1) })).toBe("共 1 轮");
  });

  it("detectLang: storage wins; empty storage follows navigator language", () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    store.set("softprobe.explorer.lang.v1", "zh");
    expect(detectLang()).toBe("zh");
    store.set("softprobe.explorer.lang.v1", "en");
    expect(detectLang()).toBe("en");
    store.delete("softprobe.explorer.lang.v1");

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { language: "zh-CN", languages: ["zh-CN", "en"] },
    });
    expect(detectLang()).toBe("zh");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { language: "en-US", languages: ["en-US"] },
    });
    expect(detectLang()).toBe("en");
  });

  it("UI source string literals (non-comment) contain no Chinese punctuation/Han", () => {
    // 词典外硬编码中文是英文模式泄漏的主因（如曾把「；」写进 join）
    const roots = [DIR, path.join(DIR, "detail")];
    const files = roots.flatMap((d) =>
      fs.readdirSync(d)
        .filter((f) => /\.(tsx|ts)$/.test(f) && !f.includes("test") && f !== "i18n.ts")
        .map((f) => path.join(d, f)),
    );
    const strRe = /(["'`])(?:\\.|(?!\1).)*?\1/g;
    const offenders: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      let inBlock = false;
      for (let i = 0; i < lines.length; i++) {
        let line = lines[i]!;
        if (inBlock) {
          const end = line.indexOf("*/");
          if (end < 0) continue;
          line = line.slice(end + 2);
          inBlock = false;
        }
        while (line.includes("/*")) {
          const start = line.indexOf("/*");
          const end = line.indexOf("*/", start + 2);
          if (end < 0) {
            line = line.slice(0, start);
            inBlock = true;
            break;
          }
          line = line.slice(0, start) + line.slice(end + 2);
        }
        // strip // comments outside strings (approx)
        const code: string[] = [];
        let q: string | null = null;
        for (let j = 0; j < line.length; j++) {
          const c = line[j]!;
          if (q) {
            code.push(c);
            if (c === "\\" && j + 1 < line.length) {
              code.push(line[++j]!);
              continue;
            }
            if (c === q) q = null;
            continue;
          }
          if (c === '"' || c === "'" || c === "`") {
            q = c;
            code.push(c);
            continue;
          }
          if (c === "/" && line[j + 1] === "/") break;
          code.push(c);
        }
        const s = code.join("");
        for (const m of s.matchAll(strRe)) {
          if (HAN.test(m[0]!)) {
            // 语言切换按钮上的「中文」是语言名本身，允许
            if (m[0] === '"中文"' || m[0] === "'中文'") continue;
            offenders.push(`${path.relative(DIR, file)}:${i + 1}:${m[0]}`);
          }
        }
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
