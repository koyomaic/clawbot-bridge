// 意图判定的回归测试：node tests/intent.test.mjs （或 npm test）
//
// 为什么值得为两个正则单独写测试：它们决定「一句话会不会拉起一次几十分钟的完整 SOP
// 并写业务台账」。2026-12-03 的教训是双向的 ——
//   · 早期版本把认不出的消息甩给业务 agent，一句「hi」触发台账重算 49 行（误判）
//   · 改成「认不出就回帮助」又变成对用户拒答（另一个方向的错）
// 现在的口径是：默认问答（只读），明确说要跑才跑批；判不准时**宁可当问答**。
import assert from "node:assert/strict";
import { pickMode, isGreeting, pickRoutes, scopeInstruction, runIntentRegExp } from "../bridge/intent.mjs";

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

// ------------------------------------------------------------------ 多路由命中
// 起因（2026-12-04）：「下午怎么看？甲醇和玻璃」只路由到首个命中（FG），
// MA 半边全看 FG agent 是否碰巧跨仓去读。现在命中几条就串行跑几条。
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

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
