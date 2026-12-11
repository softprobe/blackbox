import { describe, expect, it } from "vitest";

import type { SpanSummary } from "../api";
import type { ErrorKind } from "../derive";
import {
  buildSegments,
  genTok,
  gutPath,
  rootBuckets,
  roundOfSpan,
  segEndMs,
  segNavStats,
  segRoundTotal,
} from "./shared";

const T = (offsetMs: number) => new Date(1700000000000 + offsetMs).toISOString();

function span(id: string, traceId: string, from: number): SpanSummary {
  return {
    span_id: id,
    trace_id: traceId,
    name: id,
    span_type: "event",
    start_time: T(from),
    end_time: T(from + 100),
  };
}

describe("buildSegments", () => {
  it("段落按最早 span 的开始时间升序 —— 后端新到旧返回时碎片 trace 不顶掉主对话", () => {
    const segs = buildSegments(
      [
        span("late", "tr-late", 3000),
        span("early", "tr-early", 1000),
        span("mid", "tr-mid", 2000),
      ],
      new Map(),
    );
    expect(segs.map((s) => s.traceId)).toEqual(["tr-early", "tr-mid", "tr-late"]);
  });

  it("段内 span 按开始时间排序", () => {
    const segs = buildSegments(
      [span("b", "tr", 2000), span("a", "tr", 1000)],
      new Map(),
    );
    expect(segs[0]!.spans.map((s) => s.span_id)).toEqual(["a", "b"]);
  });
});

/* 带子 agent 的形态:父 turn 下 g1 发起 task,子 turn 根复用同一 trace */
function tspan(
  id: string,
  parent: string | null,
  from: number,
  type: string,
): SpanSummary {
  return {
    span_id: id,
    parent_span_id: parent,
    trace_id: "tr",
    name: id,
    span_type: type,
    start_time: T(from),
    end_time: T(from + 100),
  };
}

const tree = () => [
  tspan("agent", null, 0, "agent"),
  tspan("g1", "agent", 100, "generation"),
  tspan("g2", "agent", 5000, "generation"),
  tspan("task", "g1", 1100, "tool"),
  tspan("cagent", "task", 1200, "agent"),
  tspan("cg1", "cagent", 1300, "generation"),
];

describe("buildSegments 的子 turn", () => {
  it("顶层轮次不含子 turn 的 generation,子 turn 挂在 dispatch task 下", () => {
    const segs = buildSegments(tree(), new Map());
    expect(segs[0]!.rounds!.map((r) => r.gen.span_id)).toEqual(["g1", "g2"]);
    expect(segs[0]!.topAgents.map((a) => a.span_id)).toEqual(["agent"]);
    const child = segs[0]!.childTurns.get("task")!;
    expect(child.root.span_id).toBe("cagent");
    expect(child.rounds!.map((r) => r.gen.span_id)).toEqual(["cg1"]);
    expect(segRoundTotal(segs[0]!)).toBe(3);
  });

  it("roundOfSpan 覆盖子 turn 的轮:childOf 指向 dispatch,编号是子内部的", () => {
    const segs = buildSegments(tree(), new Map());
    const m = roundOfSpan(segs);
    const top = m.get("g1")!;
    expect(top.round.index).toBe(1);
    expect(top.childOf).toBeNull();
    const sub = m.get("cg1")!;
    expect(sub.round.index).toBe(1); // 子 turn 内独立编号
    expect(sub.childOf?.span_id).toBe("task");
    expect(sub.rounds.map((r) => r.gen.span_id)).toEqual(["cg1"]);
  });
});

/* ── 左栏树形导航的纯计算 ─────────────────────────────────────────────── */

describe("gutPath", () => {
  it("depth 0(根行)没有树线槽", () => {
    expect(gutPath(0, [], true)).toBe("");
  });

  it("首层行:非末行竖线贯通整行 + 横钩,末行 └ 只到行中", () => {
    expect(gutPath(1, [], false)).toBe("M6 0V28M6 14H16");
    expect(gutPath(1, [], true)).toBe("M6 0V14M6 14H16");
  });

  it("第二层:父层有后续兄弟时竖线贯通(最外层线不断),否则留空", () => {
    // 父轮不是最后一轮 → 子步行也要画第 1 层竖线,把轮与轮连起来
    expect(gutPath(2, [true], false)).toBe("M6 0V28 M22 0V28M22 14H32");
    // 父轮是最后一轮 → 第 1 层竖线到此为止,只画本层的钩
    expect(gutPath(2, [false], true)).toBe("M22 0V14M22 14H32");
  });

  it("第三层:逐层按 cont 贯通,与祖先是否为末行一一对应", () => {
    expect(gutPath(3, [true, true], false)).toBe(
      "M6 0V28 M22 0V28 M38 0V28M38 14H48",
    );
    expect(gutPath(3, [false, true], true)).toBe("M22 0V28 M38 0V14M38 14H48");
  });
});

describe("genTok", () => {
  it("k 缩写 in→out,无空格无合计", () => {
    expect(genTok(17634, 46)).toBe("17.6k→46");
    expect(genTok(176797, 1546)).toBe("176.8k→1.5k");
    expect(genTok(1234567, 46)).toBe("1.23M→46");
  });

  it("两侧都缺为 null;缺侧如实 —", () => {
    expect(genTok(null, null)).toBeNull();
    expect(genTok(undefined, undefined)).toBeNull();
    expect(genTok(null, 46)).toBe("—→46");
    expect(genTok(17634)).toBe("17.6k→—");
  });
});

describe("rootBuckets —— 多顶层根时行按 parent 链挂回所属根", () => {
  // 两个无父 agent 都是顶层根(重复 dispatch 降级 / 丢 task span 的回退形态)
  const twoRoots = () => [
    tspan("a1", null, 0, "agent"),
    tspan("g1", "a1", 100, "generation"),
    tspan("a2", null, 2000, "agent"),
    tspan("g2", "a2", 2100, "generation"),
  ];

  it("每轮的 GEN 挂回自己的根,不再整列堆到最后一个根下", () => {
    const seg = buildSegments(twoRoots(), new Map())[0]!;
    expect(seg.topAgents.map((a) => a.span_id)).toEqual(["a1", "a2"]);
    const rows = [{ spanId: "g1" }, { spanId: "g2" }];
    const b = rootBuckets(seg, rows);
    expect(b.get("a1")!.map((r) => r.spanId)).toEqual(["g1"]);
    expect(b.get("a2")!.map((r) => r.spanId)).toEqual(["g2"]);
  });

  it("孤儿(span 不在集合)与终点行(无 spanId)兜底挂最后一个根", () => {
    const seg = buildSegments(twoRoots(), new Map())[0]!;
    const rows = [{ spanId: "g1" }, { spanId: "ghost" }, {}];
    const b = rootBuckets(seg, rows);
    expect(b.get("a1")!.map((r) => r.spanId)).toEqual(["g1"]);
    expect(b.get("a2")!.map((r) => r.spanId)).toEqual(["ghost", undefined]);
  });
});

describe("segEndMs", () => {
  it("取所有 span 里最大的 end_time;缺 end_time 的不参与", () => {
    const segs = buildSegments([
      { ...span("a", "tr", 100), end_time: T(400) },
      { ...span("b", "tr", 200), end_time: T(900) },
      { ...span("c", "tr", 300), end_time: null },
    ], new Map());
    expect(segEndMs(segs[0]!)).toBe(Date.parse(T(900)));
  });

  it("全部缺 end_time 时为 null —— 终点行如实缺位,不编时间", () => {
    const segs = buildSegments([{ ...span("a", "tr", 100), end_time: null }], new Map());
    expect(segEndMs(segs[0]!)).toBeNull();
  });
});

describe("segNavStats", () => {
  const gen = (id: string, from: number, model: string | null, input: number | null) => ({
    ...tspan(id, "agent", from, "generation"),
    model_name: model,
    input_tokens: input,
  });

  it("众数模型按出现次数取胜,首末轮 input 按时间序取", () => {
    const segs = buildSegments([
      tspan("agent", null, 0, "agent"),
      gen("g1", 100, "big-pickle", 17700),
      gen("g2", 200, "kimi-for-coding", 20000),
      gen("g3", 300, "big-pickle", 55700),
    ], new Map());
    const st = segNavStats(segs[0]!, new Map());
    expect(st.mainModel).toBe("big-pickle");
    expect(st.firstIn).toBe(17700);
    expect(st.lastIn).toBe(55700);
    expect(st.rounds).toBe(3);
    expect(st.steps).toBe(4);
    expect(st.fails).toBe(0);
  });

  it("模型并列时先达到该次数的赢;无 generation 时模型与 tok 均为 null", () => {
    const tied = buildSegments([
      tspan("agent", null, 0, "agent"),
      gen("g1", 100, "a-model", 100),
      gen("g2", 200, "b-model", 200),
    ], new Map());
    expect(segNavStats(tied[0]!, new Map()).mainModel).toBe("a-model");
    const noGen = buildSegments([tspan("agent", null, 0, "agent")], new Map());
    const st = segNavStats(noGen[0]!, new Map());
    expect(st.mainModel).toBeNull();
    expect(st.firstIn).toBeNull();
    expect(st.lastIn).toBeNull();
    expect(st.rounds).toBe(0);
  });

  it("fails 只数原发错误(primary),冒泡的不进红 pill", () => {
    const segs = buildSegments([
      tspan("agent", null, 0, "agent"),
      gen("g1", 100, "m", 1),
      tspan("tool", "g1", 110, "tool"),
    ], new Map());
    const errKind = new Map<string, ErrorKind>([
      ["agent", "bubbled"],
      ["g1", "bubbled"],
      ["tool", "primary"],
    ]);
    expect(segNavStats(segs[0]!, errKind).fails).toBe(1);
  });
});
