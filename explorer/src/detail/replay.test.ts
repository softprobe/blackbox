import { describe, expect, it } from "vitest";

import { finalGapView } from "./ReplayPane";

/**
 * 流末尾兜底块的渲染闸门：details 按 trace 渐进加载，最后一轮的
 * completion 没到手时 completionOf(undefined) 会把「没采到」和「还没
 * 拿到」合并 —— 修复前 kind='reasoning' 分支没有 allGenLoaded 闸门，
 * 空窗期把早前 trace 的推理正文当最终结论渲染。
 */
describe("finalGapView —— 未加载完,推理兜底不许上屏", () => {
  it("没有缺口(最后一轮有 completion)不渲染任何兜底", () => {
    expect(finalGapView(null, true)).toBeNull();
    expect(finalGapView(null, false)).toBeNull();
  });

  it("加载完:按缺口种类渲染 reasoning / none", () => {
    expect(finalGapView({ kind: "reasoning" }, true)).toBe("reasoning");
    expect(finalGapView({ kind: "none" }, true)).toBe("none");
  });

  it("未加载完:两个分支都先显示加载占位,不抢跑", () => {
    expect(finalGapView({ kind: "reasoning" }, false)).toBe("loading");
    expect(finalGapView({ kind: "none" }, false)).toBe("loading");
  });
});
