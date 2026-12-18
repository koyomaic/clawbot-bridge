// 隔离主流程测试使用的假 OpenCode：输出真实形状的 JSONL，不执行任何业务操作。
import fs from "node:fs";

const prompt = String(process.argv.at(-1) || "");
const scenario = process.env.MOCK_SCENARIO || "success";
const agentIndex = process.argv.indexOf("--agent");
const agent = agentIndex >= 0 ? process.argv[agentIndex + 1] : "unknown";
const sessionIndex = process.argv.indexOf("--session");
const requestedSession = sessionIndex >= 0 ? process.argv[sessionIndex + 1] : "";
const sessionID = "ses_bot_flow";
if (process.env.MOCK_PROMPT_FILE) {
  fs.appendFileSync(process.env.MOCK_PROMPT_FILE, `\n---PROMPT agent=${agent}---\n${prompt}`);
}
if (process.env.MOCK_AGENT_CALLS) {
  fs.appendFileSync(process.env.MOCK_AGENT_CALLS, JSON.stringify({ agent, scenario, requestedSession, at: Date.now() }) + "\n");
}

const emit = (event) => process.stdout.write(JSON.stringify({ sessionID, ...event }) + "\n");
const text = (messageID, value) => emit({ type: "text", part: { messageID, text: value } });
const finish = (messageID) => emit({ type: "step_finish", part: { messageID, reason: "stop" } });

if (prompt.includes("【桥接意图分类】")) {
  text("intent", process.env.MOCK_INTENT_DECISION || '{"operator":false,"run_route_ids":[]}');
  finish("intent");
} else if (scenario === "oversize") {
  emit({
    type: "tool_use",
    part: { tool: "read", state: { status: "completed", output: "长".repeat(50000) } },
  });
  text("m1", "超限事件之后仍可回复");
  finish("m1");
} else if (scenario === "oversize-final") {
  text("m1", "旧的完整结论");
  finish("m1");
  text("m2", "新的最终结论" + "长".repeat(50000));
} else if (scenario === "interrupted") {
  text("m1", "已经完整写出的结论");
  finish("m1");
  text("m2", "我再核对一下");
  emit({ type: "error", error: { data: { message: "provider rate limit" } } });
  process.exitCode = 2;
} else if (scenario === "stderr") {
  text("m1", "stderr 前已经完整的结论");
  finish("m1");
  process.stderr.write("stderr-only-root-cause: provider exploded\n");
  process.exitCode = 7;
} else if (scenario === "timeout") {
  text("m1", "超时前已经完整写出的结论");
  finish("m1");
  text("m2", "还没有写完的另一半");
  setInterval(() => {}, 1000);
} else if (scenario === "hold") {
  emit({ type: "tool_use", part: { tool: "read", state: { status: "running" } } });
  setInterval(() => {}, 1000);
} else if (scenario === "hold-no-session") {
  // 调用记录已在上面落盘，模拟首条 JSONL 前已产生副作用并保持运行的崩溃窗口。
  setInterval(() => {}, 1000);
} else if (scenario === "fail-no-session") {
  // 首条 JSONL 前非零退出：没有任何 session 证据，也不能据此断言 agent 未启动。
  process.stderr.write("failed before first JSONL event\n");
  process.exitCode = 9;
} else if (scenario === "exit-75-no-session") {
  // 与等锁超时同码，但调用记录已经落盘；slot-run 不会写 not-started 标记。
  process.stderr.write("agent itself exited 75 after launch\n");
  process.exitCode = 75;
} else if (scenario === "delayed") {
  setTimeout(() => {
    text("m1", "延迟任务最终结论");
    finish("m1");
  }, 100);
} else if (scenario === "identity") {
  text("m1", `结论不变。\n${process.env.MOCK_IDENTITY_LINE || `作答 agent：${agent}`}`);
  finish("m1");
} else if (scenario === "math") {
  text("m1", "结论不变。\n收益 2*3*4；幂运算 2**10");
  finish("m1");
} else {
  text("m1", "只读结论：5 * 2，**重点**。");
  finish("m1");
}
