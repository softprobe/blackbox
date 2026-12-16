/**
 * 轻量 i18n：中文 / English。
 *
 * 设计文档（list-and-shell.md）以中文撰写且部分文案是硬性规定（如表头的
 * 中英混排、结果列的 "3 errors"/"OK"）—— zh 模式严格保留这些文案；
 * en 模式把中文 chrome 翻成英文，技术标识（session id、span 名、模型名、
 * span_id 等字段名）两种语言都不动。
 *
 * 默认语言：localStorage 优先；否则跟浏览器语言（zh* → zh，其余 → en）。
 * index.html 写 lang="en"，不能再无条件默认 zh，否则英文环境首屏全是中文。
 * 两种语言共用同一套 key 与占位符，禁止 en 回落出中文句子。
 */

import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { authEn, authZh } from "./i18n/auth";
import { inspectEn, inspectZh } from "./i18n/inspect";
import { manageEn, manageZh } from "./i18n/manage";
import { shellEn, shellZh } from "./i18n/shell";

export type Lang = "zh" | "en";

const LANG_KEY = "softprobe.explorer.lang.v1";

/** localStorage → browser language → en（与 <html lang="en"> 对齐） */
export function detectLang(): Lang {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(LANG_KEY);
      if (stored === "en" || stored === "zh") return stored;
    }
  } catch {
    /* 隐私模式读不了就走浏览器语言 */
  }
  const nav =
    typeof navigator !== "undefined"
      ? (navigator.languages?.[0] ?? navigator.language ?? "")
      : "";
  return nav.toLowerCase().startsWith("zh") ? "zh" : "en";
}

const zh = {
  // ── 时间 ─────────────────────────────────────────────
  "time.justNow": "刚刚",
  "time.minAgo": "{n} 分钟前",
  "time.hourAgo": "{n} 小时前",
  "time.dayAgo": "{n} 天前",

  // ── 壳 / 顶栏 ─────────────────────────────────────────
  "shell.view": "Sessions",
  "shell.keys": "快捷键（?）",
  "nav.settings": "设置",
  "set.title": "设置",
  "set.appearance": "外观",
  "set.theme": "主题",
  "set.themeHint": "「跟随系统」会随操作系统的深浅色自动切换",
  "set.light": "浅色",
  "set.dark": "深色",
  "set.system": "跟随系统",
  "set.lang": "语言",
  "set.density": "表格密度",
  "set.densityHint": "紧凑模式一屏多约 6 行",
  "set.comfortable": "标准",
  "set.compact": "紧凑",
  "set.keysHint": "也可以随时按 ? 呼出",
  "set.keysOpen": "查看",

  // ── 错误态（toUiError）────────────────────────────────
  "err.queryFailed": "查询失败",
  "err.auth": "令牌无效或已过期",
  "err.forbidden": "该令牌无权访问此租户",
  "err.notFound": "没有找到对应数据",
  "err.rateLimited": "请求过于频繁，请稍后重试",
  "err.timeout": "请求超时",
  "err.timeoutHint": "试试收窄时间范围",
  "err.network": "无法连接到服务",
  "err.networkDetail": "可能是服务不可达、网络中断，或跨域被拦。浏览器不会区分这几种情况。",
  "err.server": "服务返回 {status}",
  "err.retry": "重试",
  "err.keptResults": "下方仍是上一次成功的 {n} 条结果",
  "err.dismiss": "忽略",
  "err.truncated": "结果已达单次查询上限，下面显示的不是全部。请收窄时间范围或加上筛选条件。",
  "err.backToList": "返回列表",
  "err.details": "请求详情",
  "err.descNotFoundPre": "「",
  "err.descNotFoundPost": "」不在当前时间范围内，或 ID 有误。",
  "err.descNotFoundGeneric": "对应数据不存在，可能不在当前查询的时间范围内。",
  "err.descAuth": "登录状态可能已过期。请退出后重新登录。",
  "err.descForbidden": "该账号无权访问此工作区。请选择其他工作区，或联系管理员添加权限。",
  "err.signInAgain": "重新登录",
  "err.descRetryable": "这通常是临时问题，直接重试即可；反复出现请检查服务状态。",

  // ── 导航 / 空态 / 骨架 ────────────────────────────────
  "nav.backTitle": "返回列表",
  "empty.loading": "正在查询",
  "empty.none": "这个时间范围内没有 session。",
  "empty.noneHint": "试试放宽时间范围，或清掉 Session ID / Model 等筛选条件。",
  "empty.widen": "放宽到最近 30 天",
  "empty.start": "选择时间范围后点「查询」开始。",
  "empty.startHint": "默认查询最近 7 天。",
  "skel.trace": "正在加载 trace",
  "skel.session": "正在加载会话",

  // ── 快捷键面板 ────────────────────────────────────────
  "keys.title": "快捷键",
  "keys.cmdk": "命令面板 · 按 ID 直达",
  "keys.move": "列表上下移动",
  "keys.homeEnd": "跳到首行 / 末行",
  "keys.open": "打开选中项",
  "keys.this": "本面板",
  "keys.esc": "逐级关闭",

  // ── 详情页头（session / trace）─────────────────────────
  "common.okTitle": "没有 status_code=ERROR 的步骤。不代表回答正确 —— 质量判断属于 score。",
  "common.copied": "已复制",
  "common.copyFailed": "复制失败",
  "sd.noObs": "这个 session 没有 span。",
  "trace.summary": "{n} 个 span · {d} · tokens {t}",

  // ── trace 旧视图的 drawer ─────────────────────────────
  "drawer.select": "选择一个 span。",
  "drawer.name": "名称",
  "drawer.type": "类型",
  "drawer.model": "模型",
  "drawer.duration": "耗时",
  "drawer.input": "输入",
  "drawer.output": "输出",
  // 加载失败必须说出来：空的 Attributes / Events 和「这一步确实没有内容」
  // 长得一模一样 —— 2026-08-03 事故里整屏「没有内容」其实是后端全 500。
  "drawer.loadFailed": "加载失败：{err}",
  "drawer.notLoaded": "（未加载）",

  // ── 筛选栏 ────────────────────────────────────────────
  "fb.views": "视图",
  "fb.viewsAria": "保存的视图",
  "fb.noViews": "还没有保存的视图。",
  "fb.viewName": "视图名称",
  "fb.save": "保存",
  "fb.viewsHint": "保存时间范围、状态与全部筛选条件。仅存本机。",
  "fb.custom": "自定义区间",
  "fb.timeAria": "时间范围",
  "fb.from": "起",
  "fb.to": "止",
  "fb.freezeHint": "相对档位在点「查询」那一刻冻结。",
  "fb.statusAria": "结果状态",
  "fb.all": "全部",
  "fb.errors": "有异常",
  "fb.clean": "无异常",
  "fb.local": "仅已加载",
  "fb.localTitle": "本次查询走的是客户端聚合，状态筛选只作用于已经取回的行，不会重新查询整个时间范围",
  "fb.searchIn": "在已加载的 {n} 个 session 中筛选…",
  "fb.searchFirst": "先查询，再在结果中筛选…",
  "fb.searchAria": "在已加载的结果中筛选",
  "fb.filters": "筛选",
  "fb.filtersTitle": "展开筛选条件；改动后需点「查询」生效",
  "fb.filtersAria": "筛选条件",
  "fb.clearAll": "清除全部",
  "fb.applyHint": "改动后按查询生效",
  "fb.search": "查询",
  "fb.searching": "查询中…",
  "range.15m": "最近 15 分钟",
  "range.30m": "最近 30 分钟",
  "range.1h": "最近 1 小时",
  "range.6h": "最近 6 小时",
  "range.24h": "最近 24 小时",
  "range.3d": "最近 3 天",
  "range.7d": "最近 7 天",
  "range.14d": "最近 14 天",
  "range.30d": "最近 30 天",
  "range.3mo": "最近 3 个月",
  "range.6mo": "最近 6 个月",

  // ── 列表页 ────────────────────────────────────────────
  "sl.summaryPre": "本结果集 · ",
  "sl.summaryPost": " 个 session",
  "sl.summaryDim": "{e} 个有异常 · {t} tokens",
  "sl.refresh": "重新查询",
  "sl.density": "行高",
  "sl.cols": "列 {v}/{t}",
  "sl.colsAria": "列显隐",
  "sl.partial": "仅对已加载的 {n} 行排序",
  "sl.more": "加载更多",
  "sl.copy": "复制完整 session ID",
  "sl.copyAria": "复制 {id}",
  "sl.copied": "已复制",
  "sl.foldedTitle": "含 {n} 个子 agent 会话（{ids}），计数已合并进本行",
  "col.start": "开始时间",
  "col.result": "结果",
  "col.dur": "耗时",
  "col.trcTitle": "Traces（轮次）",

  // ── 详情页：结论条 / 工具栏 / 瀑布 ─────────────────────
  // 会话摘要：用户要它干什么、它干成了没有。
  // 决策链的第一屏必须回答这两件事 —— 之前顶上是「Model 82% / Tools 38%」，
  // 而 eval 语境里慢不是错，那两个数字对判断对错毫无用处。
  // 结局是判定的起点：先看交付了什么，再看过程对不对。
  "det.truncated": "该 trace 的 span 数超过单次查询上限，下面不是全部步骤。",

  // ── 详情页：侧栏卡片 ───────────────────────────────────

  // ── 详情页：右侧面板 ───────────────────────────────────

  // ── 详情页：Inspector ─────────────────────────────────
  "insp.noType": "未记录异常类型",
  "insp.noMessage": "未记录异常消息",
  "insp.toolFailed": "工具 {name} 执行失败",
  "insp.statusCodeMsg": "状态为 ERROR，但未记录异常事件（后端当前不透出 status_message）",
  "insp.input": "输入",
  "insp.output": "输出",

  // ── 决策链 ──────────────────────────────────────────────
  "rp.noOutput": "（未捕获输出）",
  "md.expand": "展开全文",
  "md.expandN": "展开全文 · 约 {n} 字",
  "md.collapse": "收起",

  // ── 详情页 v6.2（三栏：导航 / 回放 / 证据）────────────────
  "v62.back": "← Sessions",
  "v62.searchPh": "在会话内搜索工具、参数、内容…",
  "v62.searchAria": "在会话内搜索",
  "v62.searchNone": "没有匹配的步骤。",
  // 与 en 同占位符 {r}/{ru}/{s}/{su}，单位走 roundsUnit* / stepsUnit*，避免 en 硬编码复数
  "v62.traceMeta": "{r} {ru} · {s} {su}",
  "v62.traceModelK": "主模型",
  "v62.navFails": "{n} 处失败",
  "v62.navEnd": "已结束",
  "v62.navErrBelow": "子树内有失败",
  "v62.roundTip": "第 {n} 轮 · {m}",
  "v62.roundKids": "子步 ×{n}，点击展开或收起",
  "v62.turnRounds": "轮次 ×{n}，点击展开或收起",
  "v62.errLinks": "{n} 处失败：",
  "v62.modelK": "模型",
  "v62.durK": "耗时",
  "v62.tokensK": "Tokens",
  "v62.costK": "成本",
  "v62.roundsUnit": "轮",
  "v62.roundsUnitOne": "轮",
  "v62.stepsUnit": "步",
  "v62.stepsUnitOne": "步",
  "v62.traceUnit": "trace",
  "v62.tracesUnit": "trace",
  "v62.loadingTraces": "正在加载 trace {a}/{b}…",
  "v62.outcomeNone": "无最终输出 —— 会话在被截断或中断前没有产生完成回复。",
  "v62.outcomeReasoning": "最终答复 · 摘自最后一条推理记录",
  "v62.outcomeReasoningNote": "最终答复本身未被采集（最后一轮没有 completion 事件），以上摘自该时刻推理记录中原样引用的结论。",
  "v62.outcomeLoading": "最终输出加载中…",
  "v62.umsgNone": "用户输入未采集到 —— 首轮 prompt 里没有 user 消息。",
  "v62.streamTotal": "共 {n} {ru}",
  "v62.growthLbl": "上下文逐轮累积（input tokens）",
  "v62.growthHint": "点击查看对应轮",
  "v62.capNoteTrunc": "#{n} 虚线 = 输出顶到 max_tokens 上限",
  "v62.capNoteTruncN": "#{n} 虚线 = 输出顶到 max_tokens（{m}）上限",
  "v62.capNoteBad": "红柱 = 该轮有工具失败",
  "v62.capNoteJoin": "；",
  "v62.toolMsgsFolded": "{n} 条工具返回消息已由下方工具行展示，未在此重复。",
  "v62.userK": "用户",
  "v62.reasoning": "推理过程",
  "v62.truncFlag": "输出被截断",
  "v62.toolFailedFlag": "{name} 失败",
  // 截断说明只并置事实，不写因果箭头 —— 「随后那轮失败了」是数据，
  // 「因为截断所以失败」是归因，数据里没有
  "v62.truncNote": "本轮输出在 max_tokens（{n}）处截断（finish_reason = length）。",
  "v62.truncNoteNoN": "本轮输出被截断（finish_reason = length）。",
  "v62.truncNext": "紧随其后的第 {n} 轮 {name} 调用失败。",
  "v62.foldedSame": "与上一轮相同的 {n} 条历史消息已折叠",
  "v62.errCap": "错误（exception.message）",
  "v62.outTailCap": "输出（末尾 {n} 行）",
  "v62.errNoDetail": "状态 ERROR，无异常详情（后端未透出 status_message）",
  "v62.roundK": "第 {n} 轮",
  "v62.copyLink": "复制深链",
  "v62.statusK": "状态",
  "v62.noErr": "未报错",
  "v62.ttft": "首 token 等待 {t}",
  "v62.paramsK": "参数",
  "v62.promptK": "Prompt",
  "v62.toolsK": "工具",
  "v62.toolsVal": "调用 {c} / 可用 {a}",
  "v62.toolsIdle": "（{names} 等未调用）",
  "v62.evidence": "这一轮新增的证据",
  "v62.evidenceSame": "其余 {n} 条历史消息与上一轮一致，未重复列出。",
  "v62.completion": "本轮输出",
  "v62.completionFull": "查看全文（reasoning + 回复，与中栏回放一致）",
  "v62.judgeRound": "判定 · 第 {n} 轮",
  "v62.judgeSpan": "判定",
  "v62.judgeHint": "session 级判定在顶部会话行；下方 Annotate 按 score config 落库",
  "v62.rawSect": "原始数据",
  "v62.raw": "原始 JSON（默认折叠）",
  "v62.roleTool": "工具返回",
  "v62.subagentK": "子 agent",
  "v62.subagentNoTrace": "内部未记录",
  "v62.subagentNoTraceNote": "该子 agent 的内部执行与返回均未被采集 —— 数据里只有这次派遣调用本身。",
  "v62.subturnToggle": "展开/收起子 agent 的对话",
  "v62.subturnNote": "轮次独立编号",
  "v62.subturnNoRounds": "该子 agent 没有采集到 generation。",
  "v62.roleReasoning": "推理",
  "v62.capHit": "（上限）",
  "v62.close": "关闭",
  "v62.noSel": "在左侧导航或中间回放里选择一个步骤。",
  "v62.tabConversation": "对话回放",
  "v62.tabWebReplay": "网页录制",
  "v62.tablistAria": "会话视图",
  "v62.webReplayLoading": "正在加载网页录制…",
  "v62.webReplayEmpty": "无网页录制",
  "v62.webReplayTruncated": "录制可能不完整（已达查询上限）",
  "v62.webReplayError": "加载网页录制失败：{err}",
  "v62.inferred": "部分步骤按时间就近归入本轮 —— 埋点未记录它属于哪次调用",
  "v62.contentPending": "（该 trace 的内容尚未加载完成）",
  "v62.noRounds": "该 trace 没有 generation，无可回放的对话。",
  "v62.vdCorrect": "✓ 正确",
  "v62.vdWrong": "✗ 错误",
  "v62.vdUnsure": "? 不确定",
  "v62.vdSaving": "保存中…",
  "v62.vdFailed": "判定保存失败：{err}",
  "v62.vdComment": "＋备注",
  "v62.vdCommentPh": "给这个判定写句备注…",
  "v62.vdCommentSave": "保存",
  "v62.vdCommentCancel": "取消",
  "v62.exportDraft": "导出用例草稿",
  "v62.exportDraftHint":
    "把观察到的事实（初始输入、工具磁带、最终输出等）复制为 JSON 草稿 —— 不是正式 trace export，断言需要自己写",

  "ann.title": "标注",
  "ann.config": "Score config",
  "ann.value": "值",
  "ann.selectValue": "选择…",
  "ann.expectedOutput": "期望输出",
  "ann.text": "文本",
  "ann.comment": "备注",
  "ann.commentPh": "可选说明",
  "ann.save": "保存 score",
  "ann.saving": "保存中…",
  "ann.saved": "已保存。",
  "ann.savedRefreshFailed": "已保存，但刷新失败：{err}",
  "ann.savedRefreshFailedGeneric": "已保存，但刷新失败。",
  "ann.loadFailed": "无法加载 score configs",
  "ann.loadingConfigs": "加载中…",
  "ann.emptyConfigs": "服务端没有 score configs（空列表未种子化）。",
  "ann.badNumber": "请输入有效数字。",
  "ann.scoresSect": "本步 scores",
  "ann.noScores": "本步还没有 score。",

  "set.author": "标注人 ID",
  "set.authorHint": "写入 score.author_id；仅本机记住",
  "set.authorPh": "reviewer@example.com",

  // ── ⌘K 命令面板 ───────────────────────────────────────
  "cmd.aria": "命令面板",
  "cmd.placeholder": "搜索 session，或粘贴 session / trace ID…",
  "cmd.gotoTrace": "打开 trace {id}",
  "cmd.gotoSession": "打开 session {id}",
  "cmd.direct": "按 ID 直达",
  "cmd.theme": "切换深色 / 浅色",
  "cmd.keys": "快捷键",
  "cmd.empty": "没有匹配项。粘贴完整 ID 可直接打开。",
  "cmd.move": "移动",
  "cmd.open": "打开",
  "cmd.close": "关闭",

  "llm.sectionTitle": "规则评估大模型 (LLM Judge)",
  "llm.sectionSub": "SOP 规则抽取与合规评估",
  "llm.defaultName": "大模型网关",
  "llm.loading": "加载中…",
  "llm.providerPrefix": "服务商：",
  "llm.modelPrefix": "模型：",
  "llm.envSource": "来自环境变量配置",
  "llm.unconfiguredHint": "接入内网或自定义大模型后，即可启用中文/英文 SOP 规则智能抽取与语义级 LLM Judge 合规评估；未配置时自动使用纯离线确定性规则引擎。",
  "llm.statusActive": "已启用",
  "llm.statusDisabled": "已停用",
  "llm.statusNone": "未配置",
  "llm.btnManage": "管理模型配置",
  "llm.btnConnect": "接入大模型",
  "llm.modalCap": "规则评估大模型",
  "llm.modalTitle": "配置大模型接入",
  "llm.providerLabel": "大模型服务商",
  "llm.enableLabel": "启用 LLM Judge 评估与智能规则抽取",
  "llm.secretSavedHint": "（已加密保存，留空保持不变）",
  "llm.testOk": "连接成功",
  "llm.testFail": "连接失败：",
  "llm.disconnecting": "断开中…",
  "llm.disconnect": "清除配置",
  "llm.testing": "测试中…",
  "llm.test": "测试连接",
  "llm.saving": "保存中…",
  "llm.save": "保存配置",

  "eval.modalCap": "合规策略评估",
  "eval.modalTitle": "评估当前会话",
  "eval.selectPolicy": "选择策略",
  "eval.loadingPolicies": "加载策略列表中…",
  "eval.noPolicies": "当前工作空间尚无策略，请先在 Policies 页面创建策略和规则。",
  "eval.rulesUnit": "{n} 条规则",
  "eval.passTag": "合规通过 (PASS)",
  "eval.failTag": "发现 {n} 项违规 (FAIL)",
  "eval.modeDet": "确定性规则引擎",
  "eval.partialErr": "部分规则 LLM 评估失败：",
  "eval.close": "关闭",
  "eval.running": "评估中…",
  "eval.run": "开始评估",
  ...shellZh,
  ...manageZh,
  ...inspectZh,
  ...authZh,
} as const;

export type TKey = keyof typeof zh;

const en: Record<TKey, string> = {
  "time.justNow": "just now",
  "time.minAgo": "{n}m ago",
  "time.hourAgo": "{n}h ago",
  "time.dayAgo": "{n}d ago",

  "shell.view": "Sessions",
  "shell.keys": "Shortcuts (?)",
  "nav.settings": "Settings",
  "set.title": "Settings",
  "set.appearance": "Appearance",
  "set.theme": "Theme",
  "set.themeHint": "\"System\" follows your OS light/dark preference",
  "set.light": "Light",
  "set.dark": "Dark",
  "set.system": "System",
  "set.lang": "Language",
  "set.density": "Table density",
  "set.densityHint": "Compact fits about 6 more rows per screen",
  "set.comfortable": "Default",
  "set.compact": "Compact",
  "set.keysHint": "Or press ? anytime",
  "set.keysOpen": "View",

  "err.queryFailed": "Query failed",
  "err.auth": "Token invalid or expired",
  "err.forbidden": "This token has no access to the tenant",
  "err.notFound": "No matching data found",
  "err.rateLimited": "Too many requests — try again later",
  "err.timeout": "Request timed out",
  "err.timeoutHint": "try narrowing the time range",
  "err.network": "Cannot reach the service",
  "err.networkDetail": "The service may be unreachable, the network down, or the request blocked by CORS. The browser does not distinguish these cases.",
  "err.server": "Service returned {status}",
  "err.retry": "Retry",
  "err.keptResults": "Showing the {n} results from the last successful query",
  "err.dismiss": "Dismiss",
  "err.truncated": "Results hit the single-query cap; what is shown below is incomplete. Narrow the time range or add filters.",
  "err.backToList": "Back to list",
  "err.details": "Request details",
  "err.descNotFoundPre": "“",
  "err.descNotFoundPost": "” is outside the queried time range, or the ID is wrong.",
  "err.descNotFoundGeneric": "The data does not exist; it may be outside the queried time range.",
  "err.descAuth": "Your session may have expired. Sign out, then sign in again.",
  "err.descForbidden": "Your account does not have access to this workspace. Choose another workspace or ask an admin to grant access.",
  "err.signInAgain": "Sign in again",
  "err.descRetryable": "Usually transient — retry directly; if it persists, check the service.",

  "nav.backTitle": "Back to list",
  "empty.loading": "Searching",
  "empty.none": "No sessions in this time range.",
  "empty.noneHint": "Try widening the range, or clearing filters like Session ID / Model.",
  "empty.widen": "Widen to last 30 days",
  "empty.start": "Pick a time range and press “Search” to begin.",
  "empty.startHint": "Defaults to the last 7 days.",
  "skel.trace": "Loading trace",
  "skel.session": "Loading session",

  "keys.title": "Shortcuts",
  "keys.cmdk": "Command palette · jump by ID",
  "keys.move": "Move up/down in list",
  "keys.homeEnd": "Jump to first / last row",
  "keys.open": "Open selected",
  "keys.this": "This panel",
  "keys.esc": "Close layer by layer",

  "common.okTitle": "No spans with status_code=ERROR. Does not mean the answer is correct — quality judgements belong to score.",
  "common.copied": "Copied",
  "common.copyFailed": "Copy failed",
  "sd.noObs": "No spans in this session.",
  "trace.summary": "{n} spans · {d} · tokens {t}",

  "drawer.select": "Select an span.",
  "drawer.name": "Name",
  "drawer.type": "Type",
  "drawer.model": "Model",
  "drawer.duration": "Duration",
  "drawer.input": "Input",
  "drawer.output": "Output",
  "drawer.loadFailed": "Failed to load this span: {err}",
  "drawer.notLoaded": "(not loaded)",

  "fb.views": "Views",
  "fb.viewsAria": "Saved views",
  "fb.noViews": "No saved views yet.",
  "fb.viewName": "View name",
  "fb.save": "Save",
  "fb.viewsHint": "Saves the time range, status and all filters. Stored on this machine only.",
  "fb.custom": "Custom range",
  "fb.timeAria": "Time range",
  "fb.from": "From",
  "fb.to": "To",
  "fb.freezeHint": "Relative ranges freeze at the moment you press “Search”.",
  "fb.statusAria": "Result status",
  "fb.all": "All",
  "fb.errors": "Errors",
  "fb.clean": "Clean",
  "fb.local": "Loaded only",
  "fb.localTitle": "This query fell back to client-side aggregation, so the status filter applies only to rows already fetched — it does not re-query the whole time range",
  "fb.searchIn": "Filter {n} loaded sessions…",
  "fb.searchFirst": "Search first, then filter the results…",
  "fb.searchAria": "Filter loaded results",
  "fb.filters": "Filters",
  "fb.filtersTitle": "Open filter conditions; changes apply on “Search”",
  "fb.filtersAria": "Filter conditions",
  "fb.clearAll": "Clear all",
  "fb.applyHint": "Changes apply on Search",
  "fb.search": "Search",
  "fb.searching": "Searching…",
  "range.15m": "Last 15 minutes",
  "range.30m": "Last 30 minutes",
  "range.1h": "Last hour",
  "range.6h": "Last 6 hours",
  "range.24h": "Last 24 hours",
  "range.3d": "Last 3 days",
  "range.7d": "Last 7 days",
  "range.14d": "Last 14 days",
  "range.30d": "Last 30 days",
  "range.3mo": "Last 3 months",
  "range.6mo": "Last 6 months",

  "sl.summaryPre": "This result set · ",
  "sl.summaryPost": " sessions",
  "sl.summaryDim": "{e} with errors · {t} tokens",
  "sl.refresh": "Refresh",
  "sl.density": "Row density",
  "sl.cols": "Columns {v}/{t}",
  "sl.colsAria": "Toggle columns",
  "sl.partial": "Sorting only the {n} loaded rows",
  "sl.more": "Load more",
  "sl.copy": "Copy full session ID",
  "sl.copyAria": "Copy {id}",
  "sl.copied": "Copied",
  "sl.foldedTitle": "Includes {n} folded sub-agent session(s) ({ids}); counts merged into this row",
  "col.start": "Started",
  "col.result": "Result",
  "col.dur": "Duration",
  "col.trcTitle": "Traces (turns)",

  "det.truncated": "This trace exceeds the single-query span cap; not all steps are shown below.",



  "insp.noType": "Exception type not recorded",
  "insp.noMessage": "Exception message not recorded",
  "insp.toolFailed": "Tool {name} failed",
  "insp.statusCodeMsg": "Status is ERROR, but no exception event was recorded (the backend does not expose status_message yet).",
  "insp.input": "Input",
  "insp.output": "Output",

  "rp.noOutput": "(output not captured)",
  "md.expand": "Show full text",
  "md.expandN": "Show full text · ~{n} chars",
  "md.collapse": "Collapse",

  "v62.back": "← Sessions",
  "v62.searchPh": "Search tools, args, content in this session…",
  "v62.searchAria": "Search within session",
  "v62.searchNone": "No matching steps.",
  "v62.traceMeta": "{r} {ru} · {s} {su}",
  "v62.traceModelK": "Main model",
  "v62.navFails": "{n} failed",
  "v62.navEnd": "Ended",
  "v62.navErrBelow": "Failure inside subtree",
  "v62.roundTip": "Round {n} · {m}",
  "v62.roundKids": "substeps ×{n} — click to expand or collapse",
  "v62.turnRounds": "rounds ×{n} — click to expand or collapse",
  "v62.errLinks": "{n} failed: ",
  "v62.modelK": "Model",
  "v62.durK": "Duration",
  "v62.tokensK": "Tokens",
  "v62.costK": "Cost",
  "v62.roundsUnit": "rounds",
  "v62.roundsUnitOne": "round",
  "v62.stepsUnit": "steps",
  "v62.stepsUnitOne": "step",
  "v62.traceUnit": "trace",
  "v62.tracesUnit": "traces",
  "v62.loadingTraces": "Loading trace {a}/{b}…",
  "v62.outcomeNone": "No final output — the session ended before producing a completed reply.",
  "v62.outcomeReasoning": "Final reply · excerpted from the last reasoning record",
  "v62.outcomeReasoningNote": "The final reply itself was not captured (no completion event on the last round); above is the conclusion quoted verbatim in the reasoning recorded at that moment.",
  "v62.outcomeLoading": "Loading final output…",
  "v62.umsgNone": "User input not captured — no user message in the first prompt.",
  "v62.streamTotal": "{n} {ru}",
  "v62.growthLbl": "Context growth per round (input tokens)",
  "v62.growthHint": "Click to jump to a round",
  "v62.capNoteTrunc": "dashed at #{n} = output hit the max_tokens ceiling",
  "v62.capNoteTruncN": "dashed at #{n} = output hit the max_tokens ({m}) ceiling",
  "v62.capNoteBad": "red bar = a tool failed in that round",
  "v62.capNoteJoin": "; ",
  "v62.toolMsgsFolded": "{n} tool-result messages are shown by the tool rows below and not repeated here.",
  "v62.userK": "User",
  "v62.reasoning": "Reasoning",
  "v62.truncFlag": "Output truncated",
  "v62.toolFailedFlag": "{name} failed",
  "v62.truncNote": "This round's output was truncated at max_tokens ({n}) (finish_reason = length).",
  "v62.truncNoteNoN": "This round's output was truncated (finish_reason = length).",
  "v62.truncNext": "The immediately following round {n} saw a failed {name} call.",
  "v62.foldedSame": "{n} history messages identical to the previous round are folded",
  "v62.errCap": "Error (exception.message)",
  "v62.outTailCap": "Output (last {n} lines)",
  "v62.errNoDetail": "Status ERROR, no exception detail recorded (the backend does not expose status_message)",
  "v62.roundK": "Round {n}",
  "v62.copyLink": "Copy deep link",
  "v62.statusK": "Status",
  "v62.noErr": "No errors reported",
  "v62.ttft": "First-token wait {t}",
  "v62.paramsK": "Params",
  "v62.promptK": "Prompt",
  "v62.toolsK": "Tools",
  "v62.toolsVal": "{c} called / {a} available",
  "v62.toolsIdle": "({names} etc. not called)",
  "v62.evidence": "Evidence new in this round",
  "v62.evidenceSame": "The other {n} history messages are identical to the previous round and are not repeated.",
  "v62.completion": "Output of this round",
  "v62.completionFull": "View full output (reasoning + reply, same as the center replay)",
  "v62.judgeRound": "Verdict · round {n}",
  "v62.judgeSpan": "Verdict",
  "v62.judgeHint": "Session-level verdict lives in the top session strip; Annotate below writes via score configs",
  "v62.rawSect": "Raw data",
  "v62.raw": "Raw JSON (collapsed by default)",
  "v62.roleTool": "Tool result",
  "v62.subagentK": "Sub-agent",
  "v62.subagentNoTrace": "Internals not traced",
  "v62.subagentNoTraceNote": "The sub-agent's internal execution and its return were not captured — only this dispatch call exists in the data.",
  "v62.subturnToggle": "Expand/collapse the sub-agent conversation",
  "v62.subturnNote": "Rounds numbered independently",
  "v62.subturnNoRounds": "No generation captured for this sub-agent.",
  "v62.roleReasoning": "Reasoning",
  "v62.capHit": " (ceiling)",
  "v62.close": "Close",
  "v62.noSel": "Select a step in the nav or the replay.",
  "v62.tabConversation": "Conversation",
  "v62.tabWebReplay": "Web replay",
  "v62.tablistAria": "Session view",
  "v62.webReplayLoading": "Loading web recording…",
  "v62.webReplayEmpty": "No web recording",
  "v62.webReplayTruncated": "Recording may be incomplete (query limit reached)",
  "v62.webReplayError": "Failed to load web recording: {err}",
  "v62.inferred": "Some steps are grouped into this round by proximity in time — the trace does not record which call they belong to",
  "v62.contentPending": "(this trace's content is still loading)",
  "v62.noRounds": "This trace has no generation — no conversation to replay.",
  "v62.vdCorrect": "✓ Correct",
  "v62.vdWrong": "✗ Wrong",
  "v62.vdUnsure": "? Unsure",
  "v62.vdSaving": "Saving…",
  "v62.vdFailed": "Failed to save verdict: {err}",
  "v62.vdComment": "+ note",
  "v62.vdCommentPh": "Add a note to this verdict…",
  "v62.vdCommentSave": "Save",
  "v62.vdCommentCancel": "Cancel",
  "v62.exportDraft": "Export case draft",
  "v62.exportDraftHint":
    "Copy the observed facts (initial input, tool tape, final output…) as a JSON draft — not an official trace export; write assertions yourself",

  "ann.title": "Annotate",
  "ann.config": "Score config",
  "ann.value": "Value",
  "ann.selectValue": "Select…",
  "ann.expectedOutput": "Expected output",
  "ann.text": "Text",
  "ann.comment": "Comment",
  "ann.commentPh": "Optional note",
  "ann.save": "Save score",
  "ann.saving": "Saving…",
  "ann.saved": "Score saved.",
  "ann.savedRefreshFailed": "Score saved, but refresh failed: {err}",
  "ann.savedRefreshFailedGeneric": "Score saved, but refresh failed.",
  "ann.loadFailed": "Failed to load score configs",
  "ann.loadingConfigs": "Loading…",
  "ann.emptyConfigs": "No score configs on the server (empty list was not seeded).",
  "ann.badNumber": "Enter a valid number.",
  "ann.scoresSect": "Scores on this step",
  "ann.noScores": "No scores on this step yet.",

  "set.author": "Annotator ID",
  "set.authorHint": "Written to score.author_id; remembered on this device only",
  "set.authorPh": "reviewer@example.com",

  "cmd.aria": "Command palette",
  "cmd.placeholder": "Search sessions, or paste a session / trace ID…",
  "cmd.gotoTrace": "Open trace {id}",
  "cmd.gotoSession": "Open session {id}",
  "cmd.direct": "Jump by ID",
  "cmd.theme": "Toggle dark / light",
  "cmd.keys": "Shortcuts",
  "cmd.empty": "No matches. Paste a full ID to open it directly.",
  "cmd.move": "Move",
  "cmd.open": "Open",
  "cmd.close": "Close",

  "llm.sectionTitle": "Evaluation LLM (LLM Judge)",
  "llm.sectionSub": "SOP extraction & policy judge",
  "llm.defaultName": "LLM Provider",
  "llm.loading": "Loading…",
  "llm.providerPrefix": "Provider: ",
  "llm.modelPrefix": "Model: ",
  "llm.envSource": "Configured via environment variables",
  "llm.unconfiguredHint": "Connect an LLM provider to enable AI-assisted SOP rule extraction and semantic LLM Judge evaluation. Deterministic rule checks continue working offline.",
  "llm.statusActive": "Active",
  "llm.statusDisabled": "Disabled",
  "llm.statusNone": "Not configured",
  "llm.btnManage": "Configure",
  "llm.btnConnect": "Connect LLM",
  "llm.modalCap": "Evaluation LLM",
  "llm.modalTitle": "Configure LLM Provider",
  "llm.providerLabel": "Provider",
  "llm.enableLabel": "Enable LLM Judge evaluation and SOP extraction",
  "llm.secretSavedHint": "(saved encrypted; leave blank to keep)",
  "llm.testOk": "Connection verified",
  "llm.testFail": "Connection failed: ",
  "llm.disconnecting": "Removing…",
  "llm.disconnect": "Disconnect",
  "llm.testing": "Testing…",
  "llm.test": "Test connection",
  "llm.saving": "Saving…",
  "llm.save": "Save",

  "eval.modalCap": "Policy Evaluation",
  "eval.modalTitle": "Evaluate Session against Policy",
  "eval.selectPolicy": "Select Policy",
  "eval.loadingPolicies": "Loading policies…",
  "eval.noPolicies": "No policies found in this workspace. Create a policy first under Policies.",
  "eval.rulesUnit": "{n} rules",
  "eval.passTag": "COMPLIANT (PASS)",
  "eval.failTag": "{n} VIOLATION(S) FOUND",
  "eval.modeDet": "Deterministic",
  "eval.partialErr": "Some LLM judge checks failed: ",
  "eval.close": "Close",
  "eval.running": "Evaluating…",
  "eval.run": "Run Evaluation",
  ...shellEn,
  ...manageEn,
  ...inspectEn,
  ...authEn,
};

const DICT: Record<Lang, Record<TKey, string>> = { zh, en };

/** 测试 / 审计用：遍历全部词条（zh 与 en 同 key） */
export function eachI18nEntry(fn: (key: TKey, values: Record<Lang, string>) => void): void {
  for (const key of Object.keys(zh) as TKey[]) {
    fn(key, { zh: zh[key], en: en[key] });
  }
}

type Vars = Record<string, string | number>;

export function translate(lang: Lang, key: TKey, vars?: Vars): string {
  // 两种语言词典同 key；缺 key 时回落到 key 本身，绝不 en→zh（否则英文模式会出中文）
  let s: string = DICT[lang][key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      s = s.replaceAll(`{${k}}`, String(v));
    }
  }
  return s;
}

/** 单复数单位：zh 两个 key 通常同文；en 走 round/rounds */
export function unitLabel(t: T, n: number, one: TKey, many: TKey): string {
  return t(n === 1 ? one : many);
}

export const roundsUnit = (t: T, n: number) =>
  unitLabel(t, n, "v62.roundsUnitOne", "v62.roundsUnit");
export const stepsUnit = (t: T, n: number) =>
  unitLabel(t, n, "v62.stepsUnitOne", "v62.stepsUnit");
export const tracesUnit = (t: T, n: number) =>
  unitLabel(t, n, "v62.traceUnit", "v62.tracesUnit");

export type T = (key: TKey, vars?: Vars) => string;

type LangCtxValue = { lang: Lang; setLang: (l: Lang) => void; t: T };

const LangCtx = createContext<LangCtxValue>({
  lang: "en",
  setLang: () => {},
  t: (key, vars) => translate("en", key, vars),
});

function applyDocumentLang(lang: Lang) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
}

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => detectLang());
  useEffect(() => {
    applyDocumentLang(lang);
  }, [lang]);
  const value = useMemo<LangCtxValue>(
    () => ({
      lang,
      setLang: (l) => {
        try {
          localStorage.setItem(LANG_KEY, l);
        } catch {
          /* 写不进也不挡切换 */
        }
        setLangState(l);
      },
      t: (key, vars) => translate(lang, key, vars),
    }),
    [lang],
  );
  // 保持 .ts 后缀（不带 JSX），所以这里用 createElement
  return createElement(LangCtx.Provider, { value }, children);
}

export function useLang(): LangCtxValue {
  return useContext(LangCtx);
}

export function useT(): T {
  return useContext(LangCtx).t;
}

/** 错误计数文案：zh「3 个错误」；en 单复数分开（1 error / 3 errors） */
export function fmtErrors(n: number, lang: Lang): string {
  if (lang === "zh") return `${n} 个错误`;
  return n === 1 ? "1 error" : `${n} errors`;
}

/** 相对时间跟随当前语言（1 小时前 / 1h ago） */
export function relativeTime(iso: string, lang: Lang): string {
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return "";
  const m = Math.floor(diff / 60000);
  if (m < 1) return translate(lang, "time.justNow");
  if (m < 60) return translate(lang, "time.minAgo", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return translate(lang, "time.hourAgo", { n: h });
  return translate(lang, "time.dayAgo", { n: Math.floor(h / 24) });
}

/** 绝对时间：MM-DD HH:mm:ss，语言中立 */
export function absoluteTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
