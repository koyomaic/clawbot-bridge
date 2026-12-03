// 意图判定的回归测试：node tests/intent.test.mjs （或 npm test）
//
// 为什么值得为两个正则单独写测试：它们决定「一句话会不会拉起一次几十分钟的完整 SOP
// 并写业务台账」。2026-12-03 的教训是双向的 ——
//   · 早期版本把认不出的消息甩给业务 agent，一句「hi」触发台账重算 49 行（误判）
//   · 改成「认不出就回帮助」又变成对用户拒答（另一个方向的错）
// 现在的口径是：默认问答（只读），明确说要跑才跑批；判不准时**宁可当问答**。
import assert from "node:assert/strict";
import { pickMode, isGreeting, runIntentRegExp } from "../bridge/intent.mjs";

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

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
