import { describe, expect, it } from "vitest";

import type { SpanDetail, SpanSummary, SessionSummary } from "./api";
import {
  childSessionsByTrace,
  classifyErrors,
  completionOf,
  defaultCollapsed,
  deriveRounds,
  detectRetries,
  extractError,
  finishReasonsOf,
  foldChildSessions,
  idleGaps,
  largestFencedBlock,
  promptDelta,
  sameMsg,
  slowest,
  splitTurns,
  subtractLength,
  ttftMs,
  turnTreeHasHit,
  unionLength,
  withTiming,
} from "./derive";

const T = (offsetMs: number) => new Date(1700000000000 + offsetMs).toISOString();

function span(
  id: string,
  parent: string | null,
  from: number,
  to: number,
  extra: Partial<SpanDetail> & { type?: string } = {},
): SpanDetail {
  const { type, ...rest } = extra;
  return {
    span_id: id,
    parent_span_id: parent,
    trace_id: "tr",
    name: id,
    span_type: type ?? "tool",
    start_time: T(from),
    end_time: T(to),
    status_code: "OK",
    ...rest,
  } as SpanDetail;
}

describe("unionLength", () => {
  it("对不相交区间求和", () => {
    expect(unionLength([[0, 10], [20, 30]])).toBe(20);
  });

  it("合并重叠区间而不是相加", () => {
    expect(unionLength([[0, 10], [5, 20]])).toBe(20);
    expect(unionLength([[0, 100], [10, 20]])).toBe(100);
  });

  it("多个并行工具高度重叠时不重复计数", () => {
    expect(unionLength([[0, 1000], [10, 990], [20, 980]])).toBe(1000);
  });

  it("空输入为 0", () => {
    expect(unionLength([])).toBe(0);
  });
});

describe("withTiming", () => {
  it("并行子 span 不会让自身时长变成负数", () => {
    // 两个子各约 1900ms 且互相重叠；把子时长相加会得到负的自身时长
    const timed = withTiming([
      span("p", null, 0, 4000, { type: "generation" }),
      span("a", "p", 100, 2000),
      span("b", "p", 150, 2050),
    ]);
    const parent = timed.find((s) => s.span_id === "p")!;
    expect(parent.selfMs).toBe(4000 - (2050 - 100));
    expect(parent.selfMs).toBeGreaterThan(0);
  });

  it("子 span 越出父区间时先夹取，结果非负", () => {
    // 时钟偏移或异步收尾会造成这种数据，线上并不罕见
    const timed = withTiming([span("p", null, 0, 1000), span("c", "p", 900, 5000)]);
    const parent = timed.find((s) => s.span_id === "p")!;
    expect(parent.selfMs).toBe(900);
    expect(parent.selfMs).toBeGreaterThanOrEqual(0);
  });

  it("叶子的自身时长等于总时长", () => {
    const timed = withTiming([span("only", null, 0, 1900)]);
    expect(timed[0].selfMs).toBe(1900);
  });
});

describe("classifyErrors", () => {
  const spans = [
    span("agent", null, 0, 1000, { type: "agent", status_code: "ERROR" }),
    span("gen", "agent", 10, 900, { type: "generation", status_code: "ERROR" }),
    span("tool", "gen", 20, 800, { status_code: "ERROR" }),
    span("ok", "agent", 850, 900),
  ];

  it("把错误源头标为 primary", () => {
    expect(classifyErrors(spans).get("tool")).toBe("primary");
  });

  it("把被下游染红的祖先标为 bubbled", () => {
    const m = classifyErrors(spans);
    expect(m.get("gen")).toBe("bubbled");
    expect(m.get("agent")).toBe("bubbled");
  });

  it("正常 span 没有错误分类", () => {
    expect(classifyErrors(spans).get("ok")).toBeNull();
  });

  it("自父 span(数据成环)不会无限递归爆栈", () => {
    // x.parent = x:descendantsOf 没有 seen 防御时会一直递归下去
    const cyclic = [span("x", "x", 0, 100, { status_code: "ERROR" }), span("y", "x", 10, 90)];
    const m = classifyErrors(cyclic);
    // 防御后 x 的后代集合不含 x 自己;唯一的后代 y 不是 ERROR
    expect(m.get("x")).toBe("primary");
    expect(m.get("y")).toBeNull();
  });

  it("二元互指环也能终止并给出分类", () => {
    const cyclic = [
      span("a", "b", 0, 100, { status_code: "ERROR" }),
      span("b", "a", 0, 100, { status_code: "ERROR" }),
    ];
    const m = classifyErrors(cyclic);
    expect(m.get("a")).toBe("bubbled");
    expect(m.get("b")).toBe("bubbled");
  });
});

describe("detectRetries", () => {
  it("识别失败后重试并最终成功的一组", () => {
    const attrs = { "gen_ai.tool.name": "post", "sp.input": '{"a":1}' };
    const groups = detectRetries([
      span("p", null, 0, 5000, { type: "generation" }),
      span("r1", "p", 10, 1000, { status_code: "ERROR", attributes: attrs }),
      span("r2", "p", 1100, 2000, { status_code: "ERROR", attributes: attrs }),
      span("r3", "p", 2100, 3000, { attributes: attrs }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].spans).toHaveLength(3);
    expect(groups[0].failures).toBe(2);
    expect(groups[0].recovered).toBe(true);
    expect(groups[0].confidence).toBe("strong");
  });

  it("同名但入参不同、且从未失败的调用不算重试", () => {
    const groups = detectRetries([
      span("p", null, 0, 5000, { type: "generation" }),
      span("a", "p", 10, 100, {
        attributes: { "gen_ai.tool.name": "get", "sp.input": '{"id":1}' },
      }),
      span("b", "p", 200, 300, {
        attributes: { "gen_ai.tool.name": "get", "sp.input": '{"id":2}' },
      }),
    ]);
    expect(groups).toHaveLength(0);
  });

  it("只有 summary 时给出弱结论", () => {
    const bare = (id: string, from: number, to: number, err = false) =>
      ({
        span_id: id,
        parent_span_id: "p",
        trace_id: "tr",
        name: "post",
        span_type: "tool",
        start_time: T(from),
        end_time: T(to),
        status_code: err ? "ERROR" : "OK",
      }) as SpanSummary;
    const groups = detectRetries([
      { ...bare("p", 0, 5000), parent_span_id: null } as SpanSummary,
      bare("r1", 10, 1000, true),
      bare("r2", 1100, 2000),
    ]);
    expect(groups[0]?.confidence).toBe("weak");
  });
});

describe("defaultCollapsed", () => {
  const spans = [
    span("root", null, 0, 9000, { type: "agent" }),
    span("l1", "root", 10, 8000, { type: "chain" }),
    span("l2", "l1", 20, 7000, { type: "generation" }),
    span("l3", "l2", 30, 6000, { status_code: "ERROR" }),
    span("quiet", "l1", 7100, 7200, { type: "generation" }),
    span("quietkid", "quiet", 7110, 7150),
  ];

  it("通往原发错误的整条路径保持展开", () => {
    expect(defaultCollapsed(spans).has("l2")).toBe(false);
  });

  it("深处无错误的子树默认折叠", () => {
    expect(defaultCollapsed(spans).has("quiet")).toBe(true);
  });

  it("父链成环时不会死循环", () => {
    // a↔b 互指父:keepOpen / depthOf 的父链遍历没有 seen 防御会转不停
    const cyclic = [
      span("a", "b", 0, 1000, { type: "agent" }),
      span("b", "a", 0, 1000, { type: "chain" }),
      span("err", "b", 10, 100, { status_code: "ERROR" }),
    ];
    expect(() => defaultCollapsed(cyclic)).not.toThrow();
  });

  it("自父 span 的深度有限、不会死循环", () => {
    const cyclic = [span("x", "x", 0, 1000, { type: "agent" }), span("c", "x", 10, 100)];
    expect(() => defaultCollapsed(cyclic)).not.toThrow();
  });
});

describe("idleGaps 在真实的单根结构下", () => {
  it("父 span 罩住全程时，仍能找出子 span 之间的空闲", () => {
    // 这是真实 trace 的形状：一个 agent 根 span 从头覆盖到尾，
    // 子 span 之间有 2.45s 什么都没发生。
    // 拉平扫描时根 span 会把裂缝填满，结果恒为空 —— 那正是这个函数
    // 写好之后从未被渲染的原因。
    const timed = withTiming([
      span("root", null, 0, 5000),
      span("a", "root", 50, 750),
      span("b", "root", 3200, 4100),
      span("c", "root", 4200, 4950),
    ]);
    const gaps = idleGaps(timed);
    expect(gaps.length).toBeGreaterThan(0);
    const big = gaps.find((g) => g.durationMs > 2000);
    expect(big).toBeDefined();
    expect(big!.afterSpanId).toBe("a");
    expect(Math.round(big!.durationMs)).toBe(2450);
  });

  it("子 span 首尾贴合父 span 时没有空闲", () => {
    const timed = withTiming([
      span("root", null, 0, 1000),
      span("a", "root", 0, 500),
      span("b", "root", 500, 1000),
    ]);
    expect(idleGaps(timed)).toEqual([]);
  });
});

describe("idleGaps 与 slowest", () => {
  const timed = withTiming([span("a", null, 0, 1000), span("b", null, 5000, 6000)]);

  it("识别兄弟之间的空闲间隙", () => {
    const gaps = idleGaps(timed);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].durationMs).toBe(4000);
  });

  it("按自身耗时排序", () => {
    expect(slowest(timed, 1)[0].span_id).toBe("a");
  });
});

describe("extractError", () => {
  it("优先用 exception 事件", () => {
    const e = extractError(
      span("x", null, 0, 1, {
        status_code: "ERROR",
        events: [
          {
            name: "exception",
            attributes: { "exception.type": "HTTPError", "exception.message": "503" },
          },
        ],
      }),
    );
    expect(e?.type).toBe("HTTPError");
    expect(e?.source).toBe("exception-event");
  });

  it("没有异常事件时如实说明数据缺口，而不是编造错误文本", () => {
    const e = extractError(span("x", null, 0, 1, { status_code: "ERROR", events: [] }));
    expect(e?.source).toBe("status-code");
    expect(e?.type).toBeNull();
  });

  it("正常 span 没有错误", () => {
    expect(extractError(span("x", null, 0, 1, { events: [] }))).toBeNull();
  });
});

describe("subtractLength —— 时间构成带的互斥分解", () => {
  it("完全被覆盖时余量为 0", () => {
    expect(subtractLength([[10, 20]], [[0, 100]])).toBe(0);
  });

  it("不相交时原样返回", () => {
    expect(subtractLength([[0, 10]], [[20, 30]])).toBe(10);
  });

  it("挖掉中间一段", () => {
    expect(subtractLength([[0, 100]], [[40, 60]])).toBe(80);
  });

  it("多个洞、且洞之间有重叠", () => {
    expect(subtractLength([[0, 100]], [[10, 30], [20, 40], [80, 90]])).toBe(60);
  });

  it("被减区间自身重叠时不重复计数", () => {
    expect(subtractLength([[0, 50], [25, 75]], [[60, 100]])).toBe(60);
  });

  it("工具嵌在 generation 里 —— 三段加起来正好是总时长", () => {
    // 这是 181% 那个 bug 的形状：模型跑 0-100，其间调了两次工具，
    // 工具区间完全落在模型区间内。Model 100% + Tools 20% + Waiting 会
    // 超过 100%，除非 Tools 只算不与 Model 重叠的部分。
    const model: Array<[number, number]> = [[0, 100]];
    const tool: Array<[number, number]> = [[20, 30], [50, 60]];
    const total = 120;
    const m = unionLength(model);
    const t = subtractLength(tool, model);
    const busy = unionLength([...model, ...tool]);
    const idle = total - busy;
    expect(m).toBe(100);
    expect(t).toBe(0);
    expect(idle).toBe(20);
    expect(m + t + idle).toBe(total);
  });

  it("工具部分溢出模型区间时，只算溢出的那部分", () => {
    const model: Array<[number, number]> = [[0, 50]];
    const tool: Array<[number, number]> = [[40, 70]];
    const total = 100;
    const m = unionLength(model);
    const t = subtractLength(tool, model);
    const idle = total - unionLength([...model, ...tool]);
    expect(m).toBe(50);
    expect(t).toBe(20);
    expect(idle).toBe(30);
    expect(m + t + idle).toBe(total);
  });
});

/* ── 对话结构派生：sameMsg / deriveRounds / promptDelta / finishReasonsOf ── */

describe("sameMsg", () => {
  it("数组 content 做结构比较，而不是 String() 的 [object Object]", () => {
    const a = { role: "user", content: [{ type: "text", text: "hi" }] };
    const b = { role: "user", content: [{ type: "text", text: "hi" }] };
    // String(a.content) === String(b.content) 在这种形状下恰好相等，
    // 但下面这个 case 才是 bug 的本体：
    const c = { role: "user", content: [{ type: "text", text: "完全不同的内容" }] };
    expect(sameMsg(a, b)).toBe(true);
    // String() 比较会把两条不同的数组消息都压成 "[object Object]" 判成相同
    expect(sameMsg(a, c)).toBe(false);
  });

  it("role / name 不同则不同", () => {
    expect(sameMsg({ role: "user", content: "x" }, { role: "assistant", content: "x" })).toBe(false);
    expect(
      sameMsg({ role: "tool", name: "a", content: "x" }, { role: "tool", name: "b", content: "x" }),
    ).toBe(false);
  });

  it("undefined / null content 与空串不等价混淆", () => {
    expect(sameMsg({ role: "assistant" }, { role: "assistant" })).toBe(true);
    expect(sameMsg({ role: "assistant" }, { role: "assistant", content: "" })).toBe(false);
  });
});

describe("promptDelta", () => {
  const m = (role: string, content: unknown) => ({ role, content });

  it("上一轮为 null 时全部是新增", () => {
    const { common, added } = promptDelta(null, [m("user", "hi")]);
    expect(common).toBe(0);
    expect(added).toHaveLength(1);
  });

  it("最长公共前缀之后是新增尾部", () => {
    const prev = [m("system", "s"), m("user", "q"), m("assistant", "a")];
    const cur = [...prev, m("tool", "r"), m("user", "q2")];
    const { common, added } = promptDelta(prev, cur);
    expect(common).toBe(3);
    expect(added).toHaveLength(2);
  });

  it("前缀中间变了就只折到变化点之前", () => {
    const prev = [m("system", "s"), m("user", "q1")];
    const cur = [m("system", "s"), m("user", "q2")];
    expect(promptDelta(prev, cur).common).toBe(1);
  });
});

describe("deriveRounds", () => {
  const gen = (id: string, from: number, to: number) =>
    span(id, null, from, to, { type: "generation" });

  it("没有 generation 时返回 null", () => {
    expect(deriveRounds([span("t", null, 0, 100)], new Map())).toBeNull();
  });

  it("parent_span_id 直接指向 generation 时优先用它", () => {
    const g1 = gen("g1", 0, 1000);
    const g2 = gen("g2", 5000, 6000);
    // 时间上离 g1 更近，但 parent 指向 g2 —— 父子关系是事实，时间是猜
    const tool = span("tool", "g2", 900, 1500);
    const rounds = deriveRounds([g1, g2, tool], new Map())!;
    expect(rounds).toHaveLength(2);
    expect(rounds[1].acts.map((s) => s.span_id)).toEqual(["tool"]);
    expect(rounds[0].acts).toHaveLength(0);
    expect(rounds[1].inferred).toBe(false);
  });

  it("gen_ai.tool.call.id 对上 completion 的 tool_calls 时按 call id 归属", () => {
    const g1 = gen("g1", 0, 1000);
    const g2 = gen("g2", 5000, 6000);
    // tool 的 parent 指向别处（不是任何 generation）
    const tool = span("tool", "other-parent", 5500, 5800, {
      attributes: { "gen_ai.tool.call.id": "call_1" },
    });
    const details = new Map<string, SpanDetail>([
      ["tool", tool],
      [
        "g2",
        {
          ...g2,
          events: [
            {
              name: "gen_ai.content.completion",
              attributes: {
                content: JSON.stringify([{ content: null, tool_calls: [{ id: "call_1", name: "bash" }] }]),
              },
            },
          ],
        } as SpanDetail,
      ],
    ]);
    const rounds = deriveRounds([g1, g2, tool], details)!;
    expect(rounds[1].acts.map((s) => s.span_id)).toEqual(["tool"]);
    expect(rounds[1].inferred).toBe(false);
  });

  it("两级事实都落空时按时间就近归属，并标 inferred", () => {
    const g1 = gen("g1", 0, 1000);
    const g2 = gen("g2", 5000, 6000);
    const orphan = span("orphan", null, 5500, 5600); // 无 parent、无 call id
    const rounds = deriveRounds([g1, g2, orphan], new Map())!;
    expect(rounds[1].acts.map((s) => s.span_id)).toEqual(["orphan"]);
    expect(rounds[1].inferred).toBe(true);
    expect(rounds[0].inferred).toBe(false);
  });

  it("毫秒级时间戳打平时不会全部塌进第 0 轮", () => {
    // 真实后端是微秒精度，Date.parse 截到毫秒后两个 gen 时间戳相同；
    // 严格小于的比较会让所有 act 塌进第 0 轮（<= 取后出现的那个）
    const g1 = gen("g1", 0, 1000);
    const g2 = gen("g2", 0, 1000); // 与 g1 同时
    const orphan = span("orphan", null, 0, 100);
    const rounds = deriveRounds([g1, g2, orphan], new Map())!;
    expect(rounds[1].acts.map((s) => s.span_id)).toEqual(["orphan"]);
  });

  it("agent 根 span 不参与归属", () => {
    const root = span("root", null, 0, 9000, { type: "agent" });
    const g1 = gen("g1", 0, 1000);
    const rounds = deriveRounds([root, g1], new Map())!;
    expect(rounds).toHaveLength(1);
    expect(rounds[0].acts).toHaveLength(0);
  });

  it("推理 event 归属到所在轮", () => {
    const g1 = gen("g1", 0, 1000);
    const think = span("session.next.reasoning", "g1", 10, 900, { type: "event" });
    const rounds = deriveRounds([g1, think], new Map())!;
    expect(rounds[0].acts.map((s) => s.span_id)).toEqual(["session.next.reasoning"]);
  });
});

describe("splitTurns —— 一个 trace 里的多棵 turn 树", () => {
  // 形态:父 turn(agent)下 g1 发起 task 派遣 → 子 turn 根(cagent,
  // parent=task)下 cg1/cg2 —— 采集侧已让子 agent 复用父 trace
  const base = () => [
    span("agent", null, 0, 10000, { type: "agent" }),
    span("g1", "agent", 100, 1000, { type: "generation" }),
    span("g2", "agent", 5000, 9000, { type: "generation" }),
    span("task", "g1", 1100, 8000, {
      attributes: { "gen_ai.tool.name": "task" },
    }),
    span("cagent", "task", 1200, 7000, { type: "agent" }),
    span("cg1", "cagent", 1300, 3000, { type: "generation" }),
    span("cg2", "cagent", 3500, 6000, { type: "generation" }),
    span("ctool", "cg1", 1400, 2000),
  ];

  it("子 turn 的 generation 不进顶层轮次池,顶层编号不含子的", () => {
    const s = splitTurns(base(), new Map());
    expect(s.top.map((a) => a.span_id)).toEqual(["agent"]);
    const topRounds = deriveRounds(s.topSpans, new Map())!;
    expect(topRounds.map((r) => r.gen.span_id)).toEqual(["g1", "g2"]);
    // 派遣用的 task span 仍在顶层轮次里(归 g1)
    expect(topRounds[0]!.acts.map((a) => a.span_id)).toContain("task");
    expect(s.topSpans.map((x) => x.span_id)).not.toContain("cg1");
  });

  it("子 turn 挂在 dispatch task 下,轮次 1-based 独立编号", () => {
    const s = splitTurns(base(), new Map());
    const child = s.children.get("task")!;
    expect(child.root.span_id).toBe("cagent");
    expect(child.dispatch.span_id).toBe("task");
    expect(child.rounds!.map((r) => r.gen.span_id)).toEqual(["cg1", "cg2"]);
    expect(child.rounds![0]!.index).toBe(1);
    expect(child.rounds![0]!.acts.map((a) => a.span_id)).toEqual(["ctool"]);
  });

  it("孙 turn 不归父也不归子,挂在自己的 dispatch 下", () => {
    const spans = [
      ...base(),
      span("gtask", "cg1", 1500, 4000),
      span("gagent", "gtask", 1600, 3900, { type: "agent" }),
      span("gg1", "gagent", 1700, 2500, { type: "generation" }),
    ];
    const s = splitTurns(spans, new Map());
    const child = s.children.get("task")!;
    // 孙的子树从子的 span 池里扣掉了,但孙的 dispatch 仍是子的 act
    expect(child.spans.map((x) => x.span_id)).toContain("gtask");
    expect(child.spans.map((x) => x.span_id)).not.toContain("gagent");
    expect(child.spans.map((x) => x.span_id)).not.toContain("gg1");
    expect(s.topSpans.map((x) => x.span_id)).not.toContain("gg1");
    expect(s.children.get("gtask")!.rounds!.map((r) => r.gen.span_id)).toEqual(["gg1"]);
  });

  // 三级树:父 turn → task → 子 turn(cagent) → gtask → 孙 turn(gagent,gg1)
  const threeLevel = () => [
    ...base(),
    span("gtask", "cg1", 1500, 4000),
    span("gagent", "gtask", 1600, 3900, { type: "agent" }),
    span("gg1", "gagent", 1700, 2500, { type: "generation" }),
  ];

  it("subtreeIds 覆盖整棵后代树(含孙 turn 子树),spans 只到本 turn 直属", () => {
    const s = splitTurns(threeLevel(), new Map());
    const child = s.children.get("task")!;
    // spans 不含孙的子树(上面已断言),但选中揭示要覆盖整棵树 —— 深链/错误
    // 链接跳进孙 turn 里的 span 时,子 turn 的自动展开判定靠 subtreeIds
    expect(child.subtreeIds.has("cagent")).toBe(true);
    expect(child.subtreeIds.has("gtask")).toBe(true);
    expect(child.subtreeIds.has("gagent")).toBe(true);
    expect(child.subtreeIds.has("gg1")).toBe(true);
    expect(child.subtreeIds.has("g1")).toBe(false); // 顶层轮次不在子树里
  });

  it("turnTreeHasHit: 命中只落在子 turn / 孙 turn 内容里也算中", () => {
    const s = splitTurns(threeLevel(), new Map());
    const child = s.children.get("task")!;
    // nav 搜索遍历靠它把命中子 turn 的行揭示出来 —— 只遍历顶层轮次时
    // 这类查询会假报「没有匹配」
    expect(turnTreeHasHit(child, s.children, new Set(["ctool"]))).toBe(true);
    expect(turnTreeHasHit(child, s.children, new Set(["gg1"]))).toBe(true);
    expect(turnTreeHasHit(child, s.children, new Set(["g1"]))).toBe(false);
    expect(turnTreeHasHit(child, s.children, new Set(["zzz"]))).toBe(false);
  });

  it("parent 链断在集合外的 agent 按顶层处理(旧数据:子 turn 是独立 trace)", () => {
    const s = splitTurns(
      [
        span("lone", "task-不在这个集合里", 0, 5000, { type: "agent" }),
        span("g1", "lone", 100, 900, { type: "generation" }),
      ],
      new Map(),
    );
    expect(s.top.map((a) => a.span_id)).toEqual(["lone"]);
    expect(s.children.size).toBe(0);
    expect(s.topSpans.map((x) => x.span_id).sort()).toEqual(["g1", "lone"]);
  });

  it("没有 agent 时整个集合是一个池(碎片 trace 兜底,与拆分前一致)", () => {
    const spans = [
      span("g1", null, 0, 100, { type: "generation" }),
      span("t", "g1", 10, 90),
    ];
    const s = splitTurns(spans, new Map());
    expect(s.top).toEqual([]);
    expect(s.topSpans).toHaveLength(2);
  });

  it("沾不上任何 agent 的孤儿 span 并进最早的顶层 turn,不丢", () => {
    const s = splitTurns([...base(), span("orphan", null, 9500, 9800)], new Map());
    expect(s.topSpans.map((x) => x.span_id)).toContain("orphan");
  });

  it("全部 agent 互成派遣环时 top 为空,孤儿兜底进最早的 agent,不抛 TypeError", () => {
    // a1 经 t2 挂在 a2 下、a2 经 t1 挂在 a1 下 —— 两边都有 agent 祖先,
    // top 为空;旧代码 owner = top[0]! 是 undefined,own.get 直接抛 TypeError
    const s = splitTurns(
      [
        span("a1", "t2", 0, 5000, { type: "agent" }),
        span("t1", "a1", 100, 4000),
        span("a2", "t1", 200, 3000, { type: "agent" }),
        span("t2", "a2", 300, 2000),
        span("orphan", null, 4500, 4800),
      ],
      new Map(),
    );
    expect(s.top).toEqual([]);
    // agents 按时间序,a1 最早 —— 孤儿并进 a1 所在的子 turn 组
    expect(s.children.get("t2")!.spans.map((x) => x.span_id)).toContain("orphan");
  });

  it("同一次 task 派遣挂了两个子根:后来的退化为顶层 turn,子树不丢", () => {
    // children 以 dispatch.span_id 为 key,直接 set 会让后一棵子树静默消失
    const s = splitTurns(
      [
        span("agent", null, 0, 10000, { type: "agent" }),
        span("g1", "agent", 100, 9000, { type: "generation" }),
        span("task", "g1", 1000, 8000),
        span("c1", "task", 1100, 4000, { type: "agent" }),
        span("cg1", "c1", 1200, 3000, { type: "generation" }),
        span("c2", "task", 4500, 7000, { type: "agent" }),
        span("cg2", "c2", 4600, 6000, { type: "generation" }),
      ],
      new Map(),
    );
    expect(s.children.get("task")!.root.span_id).toBe("c1");
    expect(s.top.map((a) => a.span_id)).toEqual(["agent", "c2"]);
    expect(s.topSpans.map((x) => x.span_id)).toContain("cg2");
  });
});

describe("childSessionsByTrace —— 识别子 agent 会话", () => {
  // 形态与线上一致：父 turn(agent,ses_p)下 task 派遣子 turn
  // (cagent,ses_c),子树全部盖 ses_c,共享同一条 trace
  const base = () => [
    span("agent", null, 0, 10000, { type: "agent", session_id: "ses_p" }),
    span("g1", "agent", 100, 1000, { type: "generation", session_id: "ses_p" }),
    span("task", "g1", 1100, 8000, { session_id: "ses_p" }),
    span("cagent", "task", 1200, 7000, { type: "agent", session_id: "ses_c" }),
    span("cg1", "cagent", 1300, 3000, { type: "generation", session_id: "ses_c" }),
  ];

  it("一条 trace 两个 session:拥有根 span 的是主会话", () => {
    expect(childSessionsByTrace(base())).toEqual(new Map([["ses_c", "ses_p"]]));
  });

  it("每条 trace 只有一个 session 时不产生映射", () => {
    const obs = base().map((s) => ({ ...s, session_id: "ses_p" }));
    expect(childSessionsByTrace(obs).size).toBe(0);
  });

  it("多个 session 各自有根 = 两个独立会话共用 trace,不猜,不折", () => {
    const obs = [
      span("a1", null, 0, 100, { type: "agent", session_id: "ses_p" }),
      span("a2", null, 200, 300, { type: "agent", session_id: "ses_c" }),
    ];
    expect(childSessionsByTrace(obs).size).toBe(0);
  });

  it("根落在窗口外:parent 断点算根候选,主从仍可判定", () => {
    // 窗口截断了 trace 头:父的 span 的 parent 不在集合里(断点),
    // 子的 cagent 的 parent(task)在集合里 —— 主仍是 ses_p
    const obs = [
      span("g1", "agent-不在集合里", 100, 1000, { type: "generation", session_id: "ses_p" }),
      span("task", "g1", 1100, 8000, { session_id: "ses_p" }),
      span("cagent", "task", 1200, 7000, { type: "agent", session_id: "ses_c" }),
    ];
    expect(childSessionsByTrace(obs)).toEqual(new Map([["ses_c", "ses_p"]]));
  });

  it("没盖 session 的 span 也参与 parent 判定,不会被误判成根", () => {
    const obs = [
      span("agent", null, 0, 10000, { type: "agent", session_id: "ses_p" }),
      span("task", "agent", 1100, 8000), // 采集缺口:task 没盖 session_id
      span("cagent", "task", 1200, 7000, { type: "agent", session_id: "ses_c" }),
    ];
    expect(childSessionsByTrace(obs)).toEqual(new Map([["ses_c", "ses_p"]]));
  });
});

describe("foldChildSessions —— 子会话折进主会话行", () => {
  function sess(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
    return {
      session_id: id,
      start_time: T(0),
      end_time: T(1000),
      trace_count: 1,
      span_count: 10,
      error_count: 1,
      total_tokens: 100,
      total_cost: 0.01,
      agent_name: "opencode.turn",
      user_ids: ["u1"],
      models: ["m1"],
      ...extra,
    };
  }

  it("计数相加、end_time 取晚、模型/用户取并集、trace_count 保持父值", () => {
    const child = sess("ses_c", {
      span_count: 5,
      error_count: 2,
      total_tokens: 50,
      total_cost: 0.02,
      end_time: T(2000),
      user_ids: ["u2"],
      models: ["m2"],
    });
    const out = foldChildSessions(
      [sess("ses_p"), child],
      new Map([["ses_c", "ses_p"]]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      session_id: "ses_p",
      span_count: 15,
      error_count: 3,
      total_tokens: 150,
      total_cost: 0.03,
      end_time: T(2000),
      trace_count: 1,
      user_ids: ["u1", "u2"],
      models: ["m1", "m2"],
      folded_ids: ["ses_c"],
    });
  });

  it("主行不在 items 里时子行原样保留(翻页拆开/筛选滤掉),不藏数据", () => {
    const child = sess("ses_c");
    const out = foldChildSessions([child], new Map([["ses_c", "ses_p"]]));
    expect(out).toEqual([child]);
  });

  it("幂等:翻页重折不会重复计数,只丢掉重复出现的子行", () => {
    const first = foldChildSessions(
      [sess("ses_p"), sess("ses_c")],
      new Map([["ses_c", "ses_p"]]),
    );
    // 模拟翻页:已折叠的父行 + 子行因分页边界再次出现
    const second = foldChildSessions(
      [...first, sess("ses_c")],
      new Map([["ses_c", "ses_p"]]),
    );
    expect(second).toEqual(first);
    expect(second[0]!.span_count).toBe(20);
  });

  it("childOf 为空时原样返回", () => {
    const items = [sess("ses_p")];
    expect(foldChildSessions(items, new Map())).toBe(items);
  });

  it("跨 trace 的链(孙→子→父):孙折进最终根,计数不随子行丢失", () => {
    // 旧实现把孙折进 byId 里的原始子行;子行随后自己也被折走、从列表
    // filter 掉,孙已并入的 steps/tokens 随之静默消失
    const out = foldChildSessions(
      [sess("ses_p"), sess("ses_c"), sess("ses_g")],
      new Map([["ses_g", "ses_c"], ["ses_c", "ses_p"]]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.session_id).toBe("ses_p");
    expect(out[0]!.span_count).toBe(30);
    expect(out[0]!.total_tokens).toBe(300);
    expect(out[0]!.folded_ids).toEqual(["ses_c", "ses_g"]);
  });

  it("链的最终根不在列表里:折进留在列表里的最高祖先,不藏数据", () => {
    const out = foldChildSessions(
      [sess("ses_c"), sess("ses_g")],
      new Map([["ses_g", "ses_c"], ["ses_c", "ses_p"]]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.session_id).toBe("ses_c");
    expect(out[0]!.span_count).toBe(20);
  });

  it("childOf 成环时判定不出根,宁可不折也不藏数据", () => {
    const items = [sess("ses_a"), sess("ses_b")];
    const out = foldChildSessions(
      items,
      new Map([["ses_a", "ses_b"], ["ses_b", "ses_a"]]),
    );
    expect(out).toEqual(items);
  });

  it("客户端聚合路径(有 trace_ids):trace_count 按并集回填", () => {
    // 旧实现 trace_ids 取了并集、trace_count 却保持父值,并集更大时列表少报
    const parent = sess("ses_p", { trace_count: 1, trace_ids: ["t1"] });
    const child = sess("ses_c", { trace_count: 2, trace_ids: ["t1", "t2"] });
    const out = foldChildSessions([parent, child], new Map([["ses_c", "ses_p"]]));
    expect(out[0]!.trace_ids).toEqual(["t1", "t2"]);
    expect(out[0]!.trace_count).toBe(2);
  });

  it("服务端路径(无 trace_ids):trace_count 保持主会话值", () => {
    const out = foldChildSessions(
      [sess("ses_p"), sess("ses_c")],
      new Map([["ses_c", "ses_p"]]),
    );
    expect(out[0]!.trace_count).toBe(1);
  });
});

describe("finishReasonsOf", () => {
  it("解析 JSON 编码的字符串数组", () => {
    expect(finishReasonsOf({ "gen_ai.response.finish_reasons": '["length"]' })).toEqual(["length"]);
  });

  it("裸字符串兜底", () => {
    expect(finishReasonsOf({ "gen_ai.response.finish_reasons": "length" })).toEqual(["length"]);
  });

  it("缺失 / 非法 JSON 不抛错", () => {
    expect(finishReasonsOf(undefined)).toEqual([]);
    expect(finishReasonsOf({ "gen_ai.response.finish_reasons": "{broken" })).toEqual(["{broken"]);
  });
});

/* ── completionOf / ttftMs / deriveRounds 排序契约 ── */

describe("completionOf", () => {
  const genDetail = (completion: unknown, spOutput?: string): SpanDetail =>
    ({
      ...span("g", null, 0, 1000, { type: "generation" }),
      attributes: spOutput ? { "sp.output": spOutput } : {},
      events: [
        {
          name: "gen_ai.content.completion",
          attributes: { content: JSON.stringify([completion]) },
        },
      ],
    }) as SpanDetail;

  it("content 为 null 的工具调用轮：text 必须是 null，调用走 calls（不许把整条消息 JSON 当答案）", () => {
    const c = completionOf(
      genDetail({ content: null, tool_calls: [{ id: "c1", name: "bash" }, { id: "c2", name: "sp_read" }] }),
    );
    expect(c.text).toBeNull();
    expect(c.calls.map((x) => x.name)).toEqual(["bash", "sp_read"]);
    expect(c.err).toBe(false);
  });

  it("OpenCode 风格 {text} 形状取出正文", () => {
    const c = completionOf(genDetail({ text: "我来帮你诊断…" }));
    expect(c.text).toBe("我来帮你诊断…");
    expect(c.calls).toEqual([]);
  });

  it("sp.output 里的 error 形状如实给出错误本体", () => {
    const c = completionOf(
      genDetail({ content: null, tool_calls: [] }, '{"error":{"type":"Error","message":"Aborted"}}'),
    );
    expect(c.text).toBe("Error: Aborted");
    expect(c.err).toBe(true);
  });

  it("没有详情时全部为空", () => {
    expect(completionOf(undefined)).toEqual({ text: null, calls: [], err: false });
  });
});

describe("ttftMs", () => {
  it("RFC3339 字符串与 span 起点相减（Number() 会算出 NaN）", () => {
    const s = span("g", null, 0, 1000, { type: "generation" });
    const attrs = {
      "sp.generation.completion_start_time": new Date(1700000000000 + 410).toISOString(),
    };
    expect(ttftMs(s, attrs)).toBe(410);
  });

  it("缺失 / 非法 / 负值都返回 null，绝不渲染 NaN", () => {
    const s = span("g", null, 0, 1000, { type: "generation" });
    expect(ttftMs(s, undefined)).toBeNull();
    expect(ttftMs(s, {})).toBeNull();
    expect(ttftMs(s, { "sp.generation.completion_start_time": "not-a-date" })).toBeNull();
    // 时钟偏移导致 completion_start_time 早于 span 起点
    expect(
      ttftMs(s, {
        "sp.generation.completion_start_time": new Date(1700000000000 - 5000).toISOString(),
      }),
    ).toBeNull();
  });
});

describe("deriveRounds 排序契约", () => {
  it("gens 按 start_time 排序，调用方给的顺序不影响轮次号", () => {
    const g2 = span("g2", null, 5000, 6000, { type: "generation" });
    const g1 = span("g1", null, 0, 1000, { type: "generation" });
    const rounds = deriveRounds([g2, g1], new Map())!;
    expect(rounds.map((r) => r.gen.span_id)).toEqual(["g1", "g2"]);
    expect(rounds[0].index).toBe(1);
    expect(rounds[1].index).toBe(2);
  });
});

describe("largestFencedBlock", () => {
  it("有围栏块时取块内正文，剥掉元叙述", () => {
    const t = '我现在需要原样输出：\n\n```\n[结论] 正文内容\n```\n\n用中文输出。';
    expect(largestFencedBlock(t)).toBe("[结论] 正文内容");
  });
  it("多个围栏块取最长的一块", () => {
    const t = "```\n短\n```\n中间话\n```\n更长的那一块正文\n```";
    expect(largestFencedBlock(t)).toBe("更长的那一块正文");
  });
  it("没有围栏块原样返回，不静默丢内容", () => {
    expect(largestFencedBlock("就一段普通推理")).toBe("就一段普通推理");
  });
  it("空块不参选", () => {
    const t = "```\n\n```\n```\n有内容\n```";
    expect(largestFencedBlock(t)).toBe("有内容");
  });
});
