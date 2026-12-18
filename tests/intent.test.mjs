// 意图判定的回归测试：node tests/intent.test.mjs （或 npm test）
//
// 为什么值得为两个正则单独写测试：它们决定「一句话会不会拉起一次几十分钟的完整 SOP
// 并写业务台账」。2026-12-03 的教训是双向的 ——
//   · 早期版本把认不出的消息甩给业务 agent，一句「hi」触发台账重算 49 行（误判）
//   · 改成「认不出就回帮助」又变成对用户拒答（另一个方向的错）
// 现在的口径是：默认问答（只读），明确说要跑才跑批；判不准时**宁可当问答**。
import assert from "node:assert/strict";
import { pickMode, isGreeting, isFollowUp, isOperatorCommand, isResumeRequest, resumeRequest, keywordMatches, pickRoutes, scopeInstruction, runIntentRegExp } from "../bridge/intent.mjs";
import { parseIntentDecision } from "../bridge/intent-review.mjs";

// 应该判定为「跑批」的说法
const RUN = [
  "FG 重跑一遍夜盘",
  "跑一下今天的甲醇卡",
  "MA 出一下今天的卡",
  "重新生成 FG 研判",
  "执行完整 SOP",
  "执行四段式",
  "genesis 跑批",
  "把 RSI 四段式跑一遍",
  "出卡",
  "出张今天的信号",
  "生成今日报告",
  "run_daily",
  "跑一次玻璃",
  "再跑",
];

// 应该判定为「问答」的说法（重点是不许误判成跑批）
const CHAT = [
  "甲醇今天怎么看",
  "今天出的卡怎么看",        // 问的是已有产出，中间那个「的」就是区别
  "生成的研判有没有问题",
  "FG 现在的研判是什么",
  "玻璃昨天的卡准不准",
  "帮我看看 MA 的台账",
  "今晚夜盘怎么看",
  "这个信号靠谱吗",
  "服务器内存还有多少",
  "玻璃为什么没出卡",
  "FG 出卡了吗",
  "MA 今天生成报告了吗",
  "玻璃不要重跑",
  "玻璃别再跑",
  "FG 不用出卡",
  "玻璃不重跑",
  "玻璃先不重跑",
  "玻璃请勿重跑",
  "玻璃严禁重跑",
  "玻璃不得重跑",
  "玻璃不可重新生成报告",
  "玻璃不容许重跑",
  "FG 重跑结果呢",
  "FG 重跑结果咋样",
  "FG 重跑结果咋样啊",
  "FG 重跑结果怎么样呀",
  "FG 不想重跑",
  "FG 不愿重跑",
  "FG 不打算重跑",
  "FG 不应该重跑",
  "FG 不希望重跑",
  "FG 出卡了没",
  "FG 出卡了",
  "FG 重跑完成了没有",
  "FG 重跑完了",
  "玻璃重跑的结果发我",
  "把重跑报告给我看看",
  "能不能重跑一遍",
  "FG",
  "hi",
  "早",
  "",
];

let failures = 0;
const check = (label, actual, expected) => {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label.padEnd(28, " ")} → ${actual}（期望 ${expected}）`);
};

console.log("== 应判为跑批 ==");
for (const t of RUN) check(t, pickMode(t, {}), "run");
check("疑问子句不妨碍另一条明确跑批指令", pickMode("玻璃为什么没出卡，重跑一遍", {}), "run");
check("调度指令之后的跑批子句仍被保留", pickMode("把日报改到20:45，再重跑一遍", {}), "run");

console.log("== 应判为问答 ==");
for (const t of CHAT) check(t || "(空串)", pickMode(t, {}), "chat");

console.log("== 兜底路由永远不参与跑批判定 ==");
for (const t of ["重跑一遍", "执行完整 SOP", "跑批"]) {
  check(t, pickMode(t, { isFallback: true }), "chat");
}

console.log("== 自定义 run_pattern 覆盖默认 ==");
check("自定义命中", pickMode("deploy now", { runPattern: "deploy" }), "run");
check("默认不再适用", pickMode("重跑一遍", { runPattern: "^deploy$" }), "chat");

console.log("== 打招呼识别（只刷新上下文，不起 agent）==");
for (const t of ["早", "hi", "你好", "在吗", "测试", "早上好！", "收到。"]) {
  check(t, String(isGreeting(t)), "true");
}
for (const t of ["早上的卡怎么看", "hi 帮我跑一遍", "测试一下重跑"]) {
  check(t, String(isGreeting(t)), "false");
}

console.log("== 正则可编译（防止配置里写坏 run_pattern 直接崩进程）==");
assert.ok(runIntentRegExp("(a|b)") instanceof RegExp);
assert.throws(() => runIntentRegExp("(未闭合"), SyntaxError);

console.log("== 模型意图复核只接受严格结构，且不能新增候选外授权 ==");
{
  const decision = parseIntentDecision('```json\n{"operator":false,"run_route_ids":["r0","r9","r0"]}\n```', ["r0", "r1"]);
  check("提取模型 JSON 并过滤未知路由", JSON.stringify(decision), '{"operator":false,"runRouteIds":["r0"]}');
  check("非 JSON 输出视为不可用", String(parseIntentDecision("看起来可以跑", ["r0"]) === null), "true");
  check("缺字段输出视为不可用", String(parseIntentDecision('{"operator":true}', ["r0"]) === null), "true");
}

console.log("== 意图：提问只读、明确操作转兜底、追问可继承 ==");
for (const t of [
  "把豆粕日报改成20点45",
  "将豆粕日报时间设置为20:45",
  "和玻璃一样，加上PK",
  "甲醇现价拿不到要修复啊",
  "这个现价拿不到，修一下",
  "甲醇数据故障找一个替代源",
  "豆粕也归档",
  "重启微信桥",
  "停止玻璃服务",
  "提交这些修改",
  "发一下豆粕报告",
  "豆粕报告给我",
  "想看豆粕全文",
  "把昨天的玻璃日报发我",
  "把昨天的日报、上周的周报发我",
  "把玻璃日报改到20:45，看看为什么没跑",
  "把玻璃日报延后到20:45，再重跑一遍",
  "把玻璃日报定时任务禁用，再重跑一遍",
  "修改玻璃日报生成脚本",
  "把玻璃改动提交了",
  "来份玻璃日报",
  "给我看玻璃完整报告",
  "请把玻璃日报改到20:45，看看为什么没跑",
  "麻烦把玻璃改动提交了，看看为什么没跑",
  "请给我来份玻璃日报",
  "麻烦给我来一份玻璃周报",
  "玻璃的定时任务为什么没跑，重启微信桥",
  "能把豆粕日报改成20:45吗",
]) {
  check(t, String(isOperatorCommand(t)), "true");
}
for (const t of [
  "玻璃现在怎么看",
  "玻璃的定时任务为什么没跑",
  "归档为什么没执行",
  "推送为什么延迟",
  "日报发我了吗",
  "如何修改玻璃日报生成脚本",
  "提交为什么失败",
  "把玻璃改动提交了吗",
  "把玻璃日报改到20:45了吗",
  "重启微信桥了吗",
  "修改玻璃日报生成脚本了吗",
  "发一下豆粕报告了吗",
  "请问怎么修改玻璃日报生成脚本",
  "重启微信桥为什么失败",
  "发一下豆粕报告为什么失败",
  "玻璃日报怎么改到20:45",
  "删除文件怎么恢复",
]) {
  check(t, String(isOperatorCommand(t)), "false");
}
for (const t of ["继续", "继续持有吗", "这个信号靠谱吗", "那笔要止损吗", "再跑", "重跑一遍"]) {
  check(`追问 ${t}`, String(isFollowUp(t)), "true");
}
for (const t of ["甲醇现在怎么看", "服务器状态", "把豆粕日报改成20点45"]) {
  check(`非追问 ${t}`, String(isFollowUp(t)), "false");
}

console.log("== 续办恢复原请求、原模式和正确的 session ==");
{
  const failed = { text: "FG 重跑一遍夜盘", status: "failed", mode: "run", sessionId: "", delivered: true, launchState: "not-started" };
  const fresh = resumeRequest("继续", failed);
  check("精确的继续才算续办", String(isResumeRequest("继续")), "true");
  check("普通追问不恢复原任务", String(resumeRequest("继续持有吗", failed) === null), "true");
  check("未启动任务恢复原请求", fresh?.text, "FG 重跑一遍夜盘");
  check("未启动任务恢复原跑批模式", fresh?.mode, "run");
  check("未启动任务不错接更早 session", fresh?.sessionId, "");
  check("未启动任务直接重发原请求", fresh?.promptText, "FG 重跑一遍夜盘");

  const partial = { ...failed, status: "partial", sessionId: "ses_original" };
  const resumed = resumeRequest("接着办", partial);
  check("中断任务保留原 session", resumed?.sessionId, "ses_original");
  check("中断任务恢复原跑批模式", resumed?.mode, "run");
  check("中断任务要求从已有进度继续", String(resumed?.promptText.includes("不要重复已经完成") && resumed?.promptText.includes(failed.text)), "true");

  const legacy = { text: "FG 重跑一遍夜盘", status: "partial", sessionId: "ses_old" };
  check("旧记录缺 mode 时从原请求恢复", resumeRequest("继续", legacy)?.mode, "run");
  check("已成功任务不重复恢复", String(resumeRequest("继续", { ...partial, status: "success" }) === null), "true");
  const unsent = resumeRequest("继续", { ...partial, status: "success", delivered: false });
  check("已执行但未送达只重发原答复", String(unsent?.redeliver), "true");
  check("未送达续办不再生成 agent 提示词", String(unsent?.promptText == null), "true");

  const noSession = { ...failed, status: "interrupted", sessionId: "", launchState: "started" };
  const blocked = resumeRequest("继续", noSession);
  check("已启动但无 session 的跑批不能直接从头重跑", String(blocked?.needsRestartConfirmation), "true");
  for (const status of ["failed", "partial", "interrupted"]) {
    check(`${status} 已启动无 session 也须确认`, String(resumeRequest("继续", { ...noSession, status })?.needsRestartConfirmation), "true");
    check(`${status} 旧记录启动状态未知也须确认`, String(resumeRequest("继续", { ...noSession, status, launchState: "" })?.needsRestartConfirmation), "true");
  }
  check("确认从头重跑也是精确续办指令", String(isResumeRequest("确认从头重跑")), "true");
  const confirmed = resumeRequest("确认从头重跑", noSession);
  check("再次明确授权后才允许从头重跑", String(confirmed?.needsRestartConfirmation), "false");
  check("确认重跑仍先只读核对已有产出", String(confirmed?.promptText.includes("先只读核对已有产出") && confirmed?.promptText.includes("明确确认从头重跑")), "true");
  check("明确 not-started 失败任务不额外要求重跑确认", String(resumeRequest("继续", failed)?.needsRestartConfirmation), "false");
}

console.log("== 英文关键词整词，不把普通英文误认成品类 ==");
check("ma 命中", String(keywordMatches("MA 现在怎么看", "ma")), "true");
check("format 不命中 ma", String(keywordMatches("format this file", "ma")), "false");
check("parsing 不命中 rsi", String(keywordMatches("parsing failed", "rsi")), "false");
check("meal 不再误命中 ma", String(keywordMatches("meal report", "ma")), "false");
check("中文仍按子串", String(keywordMatches("今天豆粕怎么看", "豆粕")), "true");
check("MA 后接合约数字可命中", String(keywordMatches("MA605 空单怎么看", "ma")), "true");
check("FG 后接合约数字可命中", String(keywordMatches("FG609 现在怎么看", "fg")), "true");
check("前面粘连字母的合约不命中", String(keywordMatches("XMA605 怎么看", "ma")), "false");
check("普通英文数字标识不按品种命中", String(keywordMatches("format605", "ma")), "false");

// ------------------------------------------------------------------ 多路由命中
// 起因（2026-12-04）：「下午怎么看？甲醇和玻璃」只路由到首个命中（FG），
// MA 半边全看 FG agent 是否碰巧跨仓去读。现在命中几条就分发几条。
const ROUTES = [
  { label: "创世体系", match: ["genesis", "进化", "rsi", "glass", "玻璃研究员"], repo: "/rsi" },
  { label: "FG 玻璃", match: ["fg", "玻璃", "沙河", "纯碱"], repo: "/fg" },
  { label: "MA 甲醇", match: ["ma", "甲醇", "mto", "pp"], repo: "/ma" },
];
const FALLBACK = { label: "兜底助手", repo: "/sched", agent: "assistant" };
const labels = (arr) => arr.map((r) => r.label).join(",");

console.log("== 多品种一句话 → 命中几条走几条 ==");
check(
  "甲醇和玻璃 → FG+MA",
  labels(pickRoutes("下午怎么看？甲醇和玻璃", ROUTES, FALLBACK)),
  "FG 玻璃,MA 甲醇",
);
check("MA 和 FG（英文）→ 两条", labels(pickRoutes("MA 和 FG 现在怎么看", ROUTES, FALLBACK)), "FG 玻璃,MA 甲醇");
check(
  "玻璃有信号吗 → 单条",
  labels(pickRoutes("玻璃有信号吗", ROUTES, FALLBACK)),
  "FG 玻璃",
);
check("甲醇今天怎么看 → 单条", labels(pickRoutes("甲醇今天怎么看", ROUTES, FALLBACK)), "MA 甲醇");
check("rsi 跑得怎么样 → 单条", labels(pickRoutes("rsi 跑得怎么样", ROUTES, FALLBACK)), "创世体系");

console.log("== 没命中 → 兜底，绝不拒答 ==");
check("服务器状态 → 兜底", labels(pickRoutes("服务器现在什么状态", ROUTES, FALLBACK)), "兜底助手");
check("闲聊 → 兜底", labels(pickRoutes("在吗", ROUTES, FALLBACK)), "兜底助手");
check("无 fallback 时 → 空（回 unrouted 提示）", pickRoutes("随便说点啥", ROUTES, null).length, 0);

console.log("== 同 repo 去重（两条关键词命中同一仓只跑一遍） ==");
{
  const dup = [
    { label: "A口", match: ["玻璃"], repo: "/fg" },
    { label: "B口", match: ["纯碱"], repo: "/fg" },
  ];
  check("玻璃纯碱 → 只 1 条", pickRoutes("玻璃和纯碱哪个强", dup, FALLBACK).length, 1);
}

console.log("== 空输入与大小写 ==");
check("空串 → 兜底", labels(pickRoutes("", ROUTES, FALLBACK)), "兜底助手");
check("大写 FG → 命中", labels(pickRoutes("FG 呢", ROUTES, FALLBACK)), "FG 玻璃");
check("routes 空 + 无 fallback", pickRoutes("hi", [], null).length, 0);

console.log("== 同 repo、不同 agent 不合并（创世与豆粕） ==");
{
  const routes = [
    { label: "创世体系", match: ["genesis", "创世", "进化"], repo: "/rsi", agent: "genesis" },
    { label: "豆粕", match: ["豆粕", "meal"], repo: "/rsi", agent: "meal-researcher" },
  ];
  check("豆粕 → 豆粕研究员", labels(pickRoutes("豆粕今天怎么看", routes, FALLBACK)), "豆粕");
  check("创世和豆粕 → 两路", labels(pickRoutes("创世和豆粕", routes, FALLBACK)), "创世体系,豆粕");
}

console.log("== 分仓说明：多路由扇出时各答各仓 ==");
{
  const s = scopeInstruction("FG 玻璃", ["MA 甲醇"]);
  check("单路由 → 空串（不注入）", scopeInstruction("FG 玻璃", []), "");
  check("无 mine → 空串", scopeInstruction("", ["MA 甲醇"]), "");
  check("含本仓名", s.includes("你负责「FG 玻璃」"), true);
  check("含他仓名（并行方可见）", s.includes("「MA 甲醇」"), true);
  check("明确禁止答其他仓", s.includes("一律不答"), true);
  check("禁止解释数据不在本仓", s.includes("数据不在本仓"), true);
  const s3 = scopeInstruction("MA 甲醇", ["FG 玻璃", "创世体系"]);
  check("三仓时说明并列两个他仓", s3.includes("「FG 玻璃」") && s3.includes("「创世体系」"), true);
  check("三仓时声明并行分发数", s3.includes("3 个 agent"), true);
}

console.log("== 多路由逐子句授权，不扩散跑批 ==");
{
  const fg = ROUTES.find((r) => r.label === "FG 玻璃");
  const ma = ROUTES.find((r) => r.label === "MA 甲醇");
  check("FG 跑、MA 问：FG=run", pickMode("FG 重跑一遍，MA 怎么看", { route: fg, multi: true }), "run");
  check("FG 跑、MA 问：MA=chat", pickMode("FG 重跑一遍，MA 怎么看", { route: ma, multi: true }), "chat");
  check("FG 禁止、MA 跑：FG=chat", pickMode("玻璃不要重跑，甲醇重跑一遍", { route: fg, multi: true }), "chat");
  check("FG 禁止、MA 跑：MA=run", pickMode("玻璃不要重跑，甲醇重跑一遍", { route: ma, multi: true }), "run");
  check("两个品种都明确授权：FG=run", pickMode("FG 和 MA 都重跑一遍", { route: fg, multi: true }), "run");
  check("两个品种都明确授权：MA=run", pickMode("FG 和 MA 都重跑一遍", { route: ma, multi: true }), "run");
  check("单路由继承的再跑仍有效", pickMode("再跑", { route: fg, multi: false }), "run");
  check("多路由无名子句不扩散", pickMode("玻璃怎么看，再跑", { route: ma, multi: true }), "chat");
  check("FG 不想跑、MA 跑：FG=chat", pickMode("玻璃不想重跑，甲醇重跑一遍", { route: fg, multi: true }), "chat");
  check("FG 不想跑、MA 跑：MA=run", pickMode("玻璃不想重跑，甲醇重跑一遍", { route: ma, multi: true }), "run");
  check("MA 状态问句带语气词不获授权", pickMode("FG 重跑一遍，MA 重跑结果咋样啊", { route: ma, multi: true }), "chat");
}

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
