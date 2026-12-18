// 最终答复解析与微信纯文本整理：node tests/reply.test.mjs
import assert from "node:assert/strict";
import {
  AgentOutputParser,
  JsonlLineReader,
  briefError,
  cleanWeChatText,
  limitReply,
  limitReplyWithNotice,
  parseAgentOutput,
  progressFromEvent,
} from "../bridge/reply.mjs";

let failures = 0;
const ok = (label, cond, extra = "") => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}${!cond && extra ? ` → ${extra}` : ""}`);
};

console.log("== OpenCode JSONL：只取最后一个有正文的 assistant message ==");
{
  const lines = [
    { type: "step_start", sessionID: "ses_1", part: { messageID: "m1" } },
    { type: "text", sessionID: "ses_1", part: { messageID: "m1", text: "我先查一下。" } },
    { type: "tool_use", sessionID: "ses_1", part: { messageID: "m1", tool: "read", state: { status: "completed" } } },
    { type: "text", sessionID: "ses_1", part: { messageID: "m2", text: "结论是继续持有。" } },
    { type: "text", sessionID: "ses_1", part: { messageID: "m2", text: "止损不变。" } },
    { type: "step_finish", sessionID: "ses_1", part: { messageID: "m2" } },
  ];
  const r = parseAgentOutput(lines.map((x) => JSON.stringify(x)).join("\n"));
  ok("拿到 sessionId", r.sessionId === "ses_1", r.sessionId);
  ok("丢掉上一轮过程旁白", !r.text.includes("我先查"), r.text);
  ok("合并最终 message 的多个 text part", r.text === "结论是继续持有。止损不变。", r.text);
  ok("不把 tool_use 当回复", !r.text.includes("read"), r.text);
}

console.log("== 超时：已有正文和最后中断步骤都保留 ==");
{
  const r = parseAgentOutput([
    JSON.stringify({ type: "text", sessionID: "ses_timeout", part: { messageID: "m1", text: "已确认 A。" } }),
    JSON.stringify({ type: "tool_use", sessionID: "ses_timeout", part: { tool: "shell", state: { status: "running" } } }),
  ].join("\n"));
  ok("中断前正文不丢", r.text === "已确认 A。", r.text);
  ok("说明中断在核对数据时", r.lastStep === "核对本机数据时", r.lastStep);
  ok("会话仍可续接", r.sessionId === "ses_timeout", r.sessionId);
}
{
  const events = [
    { type: "text", sessionID: "ses_complete", part: { messageID: "m1", text: "已经写出的完整结论。" } },
    { type: "step_finish", sessionID: "ses_complete", part: { messageID: "m1", reason: "stop" } },
    { type: "text", sessionID: "ses_complete", part: { messageID: "m2", text: "我再核对一下。" } },
    { type: "tool_use", sessionID: "ses_complete", part: { messageID: "m2", tool: "read", state: { status: "running" } } },
  ];
  const raw = events.map((x) => JSON.stringify(x)).join("\n");
  ok("正常结束仍取最后答复", parseAgentOutput(raw).text === "我再核对一下。");
  const interrupted = parseAgentOutput(raw, { interrupted: true });
  ok("中断时保留此前完整结论", interrupted.text === "已经写出的完整结论。", interrupted.text);
  ok("后续过程旁白不替换完整结论", !interrupted.text.includes("我再核对"), interrupted.text);
}
{
  const raw = [
    { type: "text", sessionID: "ses_blank", part: { messageID: "m1", text: "有效结论" } },
    { type: "text", sessionID: "ses_blank", part: { messageID: "m2", text: "   " } },
  ].map((x) => JSON.stringify(x)).join("\n");
  ok("空白尾消息不覆盖已有正文", parseAgentOutput(raw).text === "有效结论");
}
{
  const parser = new AgentOutputParser({ maxTextChars: 64 });
  parser.push(JSON.stringify({ type: "text", part: { messageID: "m1", text: "完".repeat(100) } }));
  parser.push(JSON.stringify({ type: "step_finish", part: { messageID: "m1", reason: "stop" } }));
  parser.push(JSON.stringify({ type: "text", part: { messageID: "m2", text: "新".repeat(100) } }));
  ok("正文候选最多只留最新与最近完整两条", parser.messages.size <= 2, String(parser.messages.size));
  ok("累计正文驻留字符有硬上限", parser.bufferedTextChars <= 64, String(parser.bufferedTextChars));
  ok("单条正文驻留字符有硬上限", [...parser.messages.values()].every((m) => m.text.length <= 32));
  ok("超长最新答复保留开头并标记截断", parser.result().text === "新".repeat(32) && parser.result().textTruncated);
  ok("超长后续消息不挤掉最近完整答复", parser.result({ interrupted: true }).text === "完".repeat(32));
}
{
  const parser = new AgentOutputParser();
  const reader = new JsonlLineReader((line) => parser.push(line), { maxBytes: 1024 });
  const good1 = JSON.stringify({ type: "text", sessionID: "ses_chunks", part: { messageID: "m1", text: "分片结论" } });
  reader.push(good1.slice(0, 31));
  reader.push(`${good1.slice(31)}\n`);
  ok("真实分片可跨 chunk 拼成 JSONL", parser.result().text === "分片结论", parser.result().text);
  const huge = JSON.stringify({ type: "tool_use", part: { tool: "read", state: { output: "长".repeat(2000) } } });
  reader.push(huge.slice(0, 700));
  const before = reader.bufferedBytes;
  reader.push(huge.slice(700));
  const good2 = JSON.stringify({ type: "text", sessionID: "ses_chunks", part: { messageID: "m2", text: "后续结论" } });
  reader.push(`\n${good2}\n`);
  reader.finish();
  ok("完整与后续事件都被解析", parser.eventCount === 2, String(parser.eventCount));
  ok("超长事件触发丢弃且缓冲有界", reader.droppedLines === 1 && before <= 1024 && reader.bufferedBytes === 0);
  ok("丢弃超长事件后仍能取到后续答复", parser.result().text === "后续结论", parser.result().text);
}
{
  const r = parseAgentOutput(JSON.stringify({ type: "tool_use", part: { tool: "read", state: { status: "completed" } } }));
  ok("工具完成后没来得及写结论也能定位", r.lastStep === "读取资料之后、整理结论前", r.lastStep);
  ok("没正文时如实为空", r.text === "", r.text);
}
{
  const parser = new AgentOutputParser();
  const events = [
    { type: "text", sessionID: "ses_stream", part: { messageID: "m1", text: "先保留这段结论。" } },
    { type: "tool_use", sessionID: "ses_stream", part: { tool: "read", state: { status: "running", output: "很".repeat(5_000_000) } } },
  ];
  for (const event of events) parser.push(JSON.stringify(event));
  const r = parser.result();
  ok("流式解析不被后续超长工具输出挤掉答复", r.text === "先保留这段结论。", r.text);
  ok("流式解析保留会话与中断位置", r.sessionId === "ses_stream" && r.lastStep === "读取资料时", `${r.sessionId} ${r.lastStep}`);
  ok("工具摘要不留存完整输出", !Object.hasOwn(parser.lastTool, "event") && !Object.hasOwn(parser.lastTool, "output"));
}

console.log("== 微信纯文本：去标记，不丢内容 ==");
{
  const input = "【FG 玻璃】\n# 结论\n**继续持有**，`止损 888`。\n\n| 方向 | 入场 |\n|---|---:|\n| 空 | 852 |\n* 下一项";
  const out = cleanWeChatText(input, { labels: ["FG 玻璃"] });
  ok("去掉路由标签和标题标记", !out.includes("FG 玻璃") && !out.includes("#"), out);
  ok("去掉星号与反引号", !out.includes("*") && !out.includes("`"), out);
  ok("表格变全角竖线", out.includes("方向 ｜ 入场") && out.includes("空 ｜ 852"), out);
  ok("表格分隔行不发出", !out.includes("---"), out);
  ok("要点变成微信圆点", out.includes("· 下一项"), out);
  ok("结论内容保留", out.includes("继续持有") && out.includes("止损 888"), out);
}
{
  const out = cleanWeChatText("我是兜底助手，已办完。\n算式 5*2 保留。", { labels: ["兜底助手", "assistant"] });
  ok("去掉自我介绍", !out.includes("我是") && !out.includes("兜底助手"), out);
  ok("不破坏紧凑算式", out.includes("5*2"), out);
  const agent = cleanWeChatText("我作为 meal-researcher，结论不变。", { labels: ["豆粕", "meal-researcher"] });
  ok("内部 agent ID 也不外显", !agent.includes("meal-researcher") && agent.includes("结论不变"), agent);
  const compact = cleanWeChatText("我是FG玻璃，结论是观望。", { labels: ["FG 玻璃"] });
  ok("无空格的路由名变体也不外显", compact === "结论是观望。", compact);
  const researcher = cleanWeChatText("我是玻璃研究员，结论是观望。");
  ok("不依赖标签也去掉研究员自报家门", researcher === "结论是观望。", researcher);
  const table = cleanWeChatText("方向 | 入场\n--- | ---:\n空 | 852");
  ok("无首尾竖线的表格也转纯文本", table === "方向 ｜ 入场\n空 ｜ 852", table);
  const normal = cleanWeChatText("结论由玻璃供需和库存共同决定。\n由纯碱和玻璃共同决定。", {
    labels: ["FG 玻璃", "玻璃", "纯碱"],
  });
  ok("不把正文里的由玻璃当自我介绍", normal.includes("结论由玻璃供需和库存共同决定"), normal);
  ok("不误删正文里的由纯碱", normal.includes("由纯碱和玻璃共同决定"), normal);
  const pipeline = cleanWeChatText("排查命令：tail -50 bridge.log | grep ERROR\n表达式 a || b 的优先级");
  ok("普通 shell 管道不改写", pipeline.includes("bridge.log | grep ERROR"), pipeline);
  ok("普通逻辑表达式不改写", pipeline.includes("a || b"), pipeline);
  const math = cleanWeChatText("5 * 2，以及 *重点*。5*2 也保留。");
  ok("带空格乘法不丢星号", math.includes("5 * 2"), math);
  ok("成对强调仍去掉", math.includes("以及 重点"), math);
  ok("无空格乘法也保留", math.includes("5*2"), math);
  const arithmetic = cleanWeChatText("结论不变。\n收益 2*3*4；幂运算 2**10； spaced 2 ** 3 ** 4；**重点**与*强调*");
  ok("连续乘法原样保留", arithmetic.includes("2*3*4"), arithmetic);
  ok("幂运算原样保留", arithmetic.includes("2**10"), arithmetic);
  ok("带空格的重复星号算式也保留", arithmetic.includes("2 ** 3 ** 4"), arithmetic);
  ok("算式旁的 Markdown 强调仍清理", arithmetic.includes("重点与强调") && !arithmetic.includes("**重点**"), arithmetic);

  const identityLines = [
    "作答 agent：FG 玻璃",
    "负责研究员：FG 玻璃",
    "作答 agent：fg-researcher（内部）",
    "agent fg-researcher",
    "内部 agent：fg-researcher",
    "作答agentFG玻璃",
    "agentFG玻璃",
    "负责：FG玻璃",
    "作答：FG玻璃",
    "作答 agent：FG玻璃。",
    "负责研究员：FG玻璃。",
  ];
  for (const line of identityLines) {
    const cleaned = cleanWeChatText(`结论不变。\n${line}`, { labels: ["FG 玻璃", "fg-researcher"] });
    ok(`身份尾行变体不外泄：${line}`, cleaned === "结论不变。", cleaned);
  }
  const identityInProse = cleanWeChatText("正文提到作答 agent：fg-researcher 仅供参考。", { labels: ["FG 玻璃", "fg-researcher"] });
  ok("非独立身份行不误删正文", identityInProse.includes("仅供参考"), identityInProse);
}

console.log("== 长答复保留开头结论，失败原因只摘一行 ==");
{
  const out = limitReply("第一句结论。\n" + "长".repeat(4000), 3000);
  ok("开头结论保留", out.startsWith("第一句结论。"), out.slice(0, 30));
  ok("有截断说明", out.includes("后半部分未发"), out.slice(-50));
  ok("不超过限制", out.length <= 3000, String(out.length));
  ok("错误不贴堆栈", briefError("2026-01-01T00:00:00 log\n  at foo.js:1\n没有读取权限") === "没有读取权限");
  const structured = parseAgentOutput(JSON.stringify({
    type: "error",
    sessionID: "ses_error",
    error: { data: { message: "provider rate limit，请稍后重试" } },
  }));
  ok("保留 stdout 结构化错误原因", structured.error === "provider rate limit，请稍后重试", structured.error);
  const interrupted = limitReplyWithNotice(
    "长".repeat(4000),
    "这次处理在整理答复时未完整结束；以上是已经写出的内容。\n失败原因：provider rate limit",
    3000,
  );
  ok("长正文截断后仍保留未完整结束", interrupted.includes("未完整结束"), interrupted.slice(-300));
  ok("长正文截断后仍保留失败原因", interrupted.includes("provider rate limit"), interrupted.slice(-300));
  ok("正文与状态说明合计仍不超上限", interrupted.length <= 3000, String(interrupted.length));
}

console.log("== 进度只说人话 ==");
ok("read → 读取资料", progressFromEvent({ type: "tool_use", part: { tool: "read" } }) === "读取资料");
ok("text → 整理答复", progressFromEvent({ type: "text", part: { text: "x" } }) === "整理最终答复");
ok("step_start 不刷屏", progressFromEvent({ type: "step_start" }) === "");

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
