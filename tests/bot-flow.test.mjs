// 隔离主流程回归：真实 bot.mjs + 假微信 + 假 OpenCode，不触网、不碰真实业务仓。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT = path.resolve(HERE, "../bridge/bot.mjs");
const FIXTURES = path.join(HERE, "fixtures");
const activeChildren = new Set();

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

function sentMessages(file) {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function allTurns(file) {
  if (!fs.existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare("SELECT * FROM chat_turns ORDER BY id").all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

function latestTurn(file) {
  return allTurns(file).at(-1) || null;
}

function promptFor(prompts, agent) {
  const match = String(prompts).match(new RegExp(`---PROMPT agent=${agent}---\\n([\\s\\S]*?)(?=\\n---PROMPT agent=|$)`));
  return match?.[1] || "";
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2000)),
  ]);
}

async function runCase({ name, message, scenario = "success", expected, config = {}, env = {}, verify, expectNoTask = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbot-bot-flow-"));
  const sendFile = path.join(dir, "sent.jsonl");
  const promptFile = path.join(dir, "prompt.txt");
  const callsFile = path.join(dir, "calls.jsonl");
  const dbFile = path.join(dir, "data", "chat-context.sqlite");
  const port = await freePort();
  const cfg = {
    host: "127.0.0.1",
    port,
    agent_bin: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(FIXTURES, "fake-agent.mjs"))}`,
    chat_timeout: 2,
    lock_file: path.join(dir, "job.lock"),
    lock_slots: 1,
    lock_wait_sec: 1,
    send_interval_ms: 1,
    flush_interval_sec: 3600,
    min_mem_kb: 1,
    agent_event_max_bytes: 65536,
    agent_text_max_chars: 4096,
    // 本组旧用例验证规则与执行/恢复语义；模型复核集成在下方独立用例显式开启。
    intent_review: false,
    routes: [
      {
        label: "FG 玻璃",
        match: ["fg", "玻璃"],
        repo: dir,
        agent: "fg-researcher",
      },
    ],
    ...config,
  };
  const configFile = path.join(dir, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const child = spawn(process.execPath, [
    "--no-warnings",
    "--experimental-loader",
    path.join(FIXTURES, "mock-loader.mjs"),
    BOT,
  ], {
    env: {
      ...process.env,
      BRIDGE_ROOT: dir,
      BRIDGE_CONFIG: configFile,
      BRIDGE_STATE: path.join(dir, "state"),
      MOCK_MESSAGE: message,
      MOCK_SCENARIO: scenario,
      MOCK_SEND_FILE: sendFile,
      MOCK_PROMPT_FILE: promptFile,
      MOCK_AGENT_CALLS: callsFile,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChildren.add(child);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  try {
    const deadline = Date.now() + 8000;
    let row = null;
    let sends = [];
    while (Date.now() < deadline) {
      row = latestTurn(dbFile);
      sends = sentMessages(sendFile);
      const persisted = row && !["queued", "running"].includes(row.status) && row.delivered === 1 &&
        allTurns(dbFile).every((item) => !["queued", "running"].includes(item.status) && item.delivered === 1);
      // 假微信写发送记录后，桥还要回写 delivered；等回写完成再终止子进程，避免测试竞态。
      if ((expectNoTask ? expected(sends, row, output) : persisted && expected(sends, row, output))) break;
      if (child.exitCode !== null) throw new Error(`${name} 提前退出（${child.exitCode}）\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const satisfied = expectNoTask
      ? expected(sends, row, output)
      : row && !["queued", "running"].includes(row.status) && row.delivered === 1 && expected(sends, row, output);
    if (!satisfied) {
      throw new Error(`${name} 超时或断言条件未满足\n发送：${JSON.stringify(sends, null, 2)}\n落账：${JSON.stringify(row, null, 2)}\n日志：${output}`);
    }
    await stopChild(child);
    activeChildren.delete(child);
    if (expectNoTask) {
      assert.equal(allTurns(dbFile).length, 0, `${name}: 不应受理任何业务任务`);
      verify?.({
        sends,
        row,
        rows: [],
        calls: sentMessages(callsFile),
        output,
        prompt: fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "",
      });
      console.log(`  ok   ${name}`);
      return;
    }
    row = latestTurn(dbFile);
    assert.equal(row.peer, "test-peer", `${name}: peer`);
    assert.equal(row.session_id, "ses_bot_flow", `${name}: session`);
    assert.equal(row.delivered, 1, `${name}: delivered`);
    assert.equal(row.launch_state, "started", `${name}: launch state`);
    verify?.({
      sends,
      row,
      rows: allTurns(dbFile),
      calls: sentMessages(callsFile),
      output,
      prompt: fs.readFileSync(promptFile, "utf8"),
    });
    console.log(`  ok   ${name}`);
  } finally {
    await stopChild(child);
    activeChildren.delete(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await runCase({
    name: "疑问走只读问答，最终纯文本送达并落 SQLite",
    message: "玻璃为什么没出卡",
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ sends, row, prompt }) => {
      assert.match(prompt, /【本次是即时问答/);
      assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(row.mode, "chat");
      assert.equal(row.status, "success");
      assert.equal(row.text, "玻璃为什么没出卡");
      const final = sends.at(-1).text;
      assert.ok(final.includes("5 * 2"), final);
      assert.ok(final.includes("重点"), final);
      assert.ok(!final.includes("**"), final);
    },
  });

  await runCase({
    name: "微信清理保留连续乘法与幂运算并按原文落库",
    message: "玻璃现在怎么看",
    scenario: "math",
    expected: (sends) => sends.some((x) => x.text.includes("2*3*4")),
    verify: ({ sends, row }) => {
      const expected = "结论不变。\n收益 2*3*4；幂运算 2**10";
      assert.equal(sends.at(-1).text, expected);
      assert.equal(row.answer, expected);
    },
  });

  await runCase({
    name: "明确跑批指令恢复原模式并写入任务记录",
    message: "FG 重跑一遍夜盘",
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt }) => {
      assert.match(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(row.mode, "run");
      assert.equal(row.status, "success");
      assert.equal(row.text, "FG 重跑一遍夜盘");
    },
  });

  for (const message of [
    "玻璃不得重跑",
    "玻璃不可重新生成报告",
    "玻璃不容许重跑",
    "FG 重跑结果呢",
    "FG 重跑结果咋样",
    "FG 重跑结果咋样啊",
    "FG 不想重跑",
    "FG 不愿重跑",
    "FG 不打算重跑",
    "FG 不应该重跑",
    "FG 不希望重跑",
  ]) {
    await runCase({
      name: `否定或结果询问不触跑批：${message}`,
      message,
      expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
      verify: ({ row, prompt, calls }) => {
        assert.equal(row.mode, "chat");
        assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
        assert.match(prompt, /【本次是即时问答/);
        assert.equal(calls.length, 1, "只读回答仍需一次 agent，但不能进入跑批授权路径");
      },
    });
  }

  for (const message of [
    "FG 重跑结果啥样啊",
    "FG 不应当重跑",
    "FG 放弃重跑",
  ]) {
    await runCase({
      name: `模型语义复核否决歧义跑批：${message}`,
      message,
      config: { intent_review: true, fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" } },
      env: { MOCK_INTENT_DECISION: '{"operator":false,"run_route_ids":[]}' },
      expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
      verify: ({ row, prompt, calls }) => {
        assert.equal(row.mode, "chat");
        assert.ok(row.route_json.includes("fg-researcher"));
        assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
        assert.equal(calls.length, 2, "一次模型分类 + 一次只读回答");
        assert.equal(calls[0].agent, "assistant");
        assert.equal(calls[1].agent, "fg-researcher");
      },
    });
  }

  await runCase({
    name: "模型复核可以保留规则已识别的明确跑批",
    message: "FG 重跑一遍夜盘",
    config: { intent_review: true, fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" } },
    env: { MOCK_INTENT_DECISION: '{"operator":false,"run_route_ids":["r0"]}' },
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt, calls }) => {
      assert.equal(row.mode, "run");
      assert.match(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(calls.length, 2);
    },
  });

  await runCase({
    name: "模型复核输出无效时疑似跑批安全降级只读",
    message: "FG 重跑一遍夜盘",
    config: { intent_review: true, fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" } },
    env: { MOCK_INTENT_DECISION: "not-json" },
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt }) => {
      assert.equal(row.mode, "chat");
      assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
    },
  });

  await runCase({
    name: "未配置兜底模型时疑似跑批安全降级只读",
    message: "FG 重跑一遍夜盘",
    config: { intent_review: true },
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt, calls, output }) => {
      assert.equal(row.mode, "chat");
      assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(calls.length, 1, "没有分类器时只能调用业务 agent 做只读回答");
      assert.match(output, /模型意图复核不可用/);
    },
  });

  await runCase({
    name: "模型分类器同步异常时疑似跑批安全降级只读",
    message: "FG 重跑一遍夜盘",
    config: { intent_review: true, fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" } },
    env: { TMPDIR: "/dev/null" },
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt, calls, output }) => {
      assert.equal(row.mode, "chat");
      assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(calls.length, 1, "分类 prompt 创建失败不应拉起分类器或跑批");
      assert.match(output, /模型意图复核异常/);
    },
  });

  await runCase({
    name: "多路由模型复核只保留被确认的原有候选授权",
    message: "FG 重跑一遍，MA 重跑一遍",
    config: {
      intent_review: true,
      fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" },
      chat_concurrency: 2,
      routes: [
        { label: "FG 玻璃", match: ["fg", "玻璃"], repo: "/tmp", agent: "fg-researcher" },
        { label: "MA 甲醇", match: ["ma", "甲醇"], repo: "/tmp", agent: "ma-analyst" },
      ],
    },
    env: { MOCK_INTENT_DECISION: '{"operator":false,"run_route_ids":["r0","r9"]}' },
    expected: (sends) => sends.filter((x) => x.text.includes("只读结论")).length === 2,
    verify: ({ rows, prompt, calls }) => {
      const fg = rows.find((row) => row.route_json.includes("fg-researcher"));
      const ma = rows.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "run");
      assert.equal(ma.mode, "chat");
      assert.match(promptFor(prompt, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.doesNotMatch(promptFor(prompt, "ma-analyst"), /【用户明确要求执行完整跑批/);
      assert.equal(calls.length, 3, "一次分类 + 两路业务回答");
      assert.equal(calls[0].agent, "assistant");
    },
  });

  await runCase({
    name: "模型识别删除报告与跑批混合操作，只交兜底办理操作",
    message: "请删除玻璃报告，再重跑一遍",
    config: { intent_review: true, fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" } },
    env: { MOCK_INTENT_DECISION: '{"operator":true,"run_route_ids":[]}' },
    expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
    verify: ({ row, prompt, calls }) => {
      assert.equal(row.mode, "chat");
      assert.ok(row.route_json.includes("assistant"));
      assert.match(prompt, /只办理调度\/操作部分/);
      assert.match(prompt, /不要替业务仓执行跑批/);
      assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
      assert.equal(calls.length, 2);
      assert.ok(calls.every((call) => call.agent === "assistant"));
    },
  });

  await runCase({
    name: "主流程丢弃超大 JSONL 事件后继续回复",
    message: "玻璃现在怎么看",
    scenario: "oversize",
    expected: (sends) => sends.some((x) => x.text.includes("超限事件之后仍可回复")),
    verify: ({ sends, row, output }) => {
      assert.equal(row.mode, "chat");
      assert.equal(row.status, "partial");
      assert.match(output, /跳过 1 条超大 JSONL 事件/);
      assert.ok(sends.at(-1).text.includes("未能完整读取"));
    },
  });

  await runCase({
    name: "超大终答被丢弃时不冒充成功或静默发送旧结论",
    message: "玻璃现在怎么看",
    scenario: "oversize-final",
    expected: (sends, row) => row.status === "partial" && sends.some((x) => x.text.includes("未能完整读取")),
    verify: ({ sends, row }) => {
      const final = sends.at(-1).text;
      assert.ok(final.includes("旧的完整结论"), final);
      assert.ok(final.includes("可能不是完整最终结论"), final);
      assert.equal(row.status, "partial");
    },
  });

  await runCase({
    name: "多路由逐子句授权并分别保存模式与提示词",
    message: "FG 重跑一遍，MA 怎么看",
    config: {
      chat_concurrency: 2,
      routes: [
        { label: "FG 玻璃", match: ["fg", "玻璃"], repo: "/tmp", agent: "fg-researcher" },
        { label: "MA 甲醇", match: ["ma", "甲醇"], repo: "/tmp", agent: "ma-analyst" },
      ],
    },
    expected: (sends, row, output) => sends.filter((x) => x.text.includes("只读结论")).length === 2,
    verify: ({ rows, prompt }) => {
      assert.equal(rows.length, 2);
      const fg = rows.find((row) => row.route_json.includes("fg-researcher"));
      const ma = rows.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "run");
      assert.equal(ma.mode, "chat");
      assert.match(promptFor(prompt, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.match(promptFor(prompt, "ma-analyst"), /【本次是即时问答/);
      assert.doesNotMatch(promptFor(prompt, "ma-analyst"), /【用户明确要求执行完整跑批/);
    },
  });

  await runCase({
    name: "一个品种禁止跑批不会扩散另一品种的授权",
    message: "玻璃不要重跑，甲醇重跑一遍",
    config: {
      chat_concurrency: 2,
      routes: [
        { label: "FG 玻璃", match: ["fg", "玻璃"], repo: "/tmp", agent: "fg-researcher" },
        { label: "MA 甲醇", match: ["ma", "甲醇"], repo: "/tmp", agent: "ma-analyst" },
      ],
    },
    expected: (sends) => sends.filter((x) => x.text.includes("只读结论")).length === 2,
    verify: ({ rows, prompt }) => {
      const fg = rows.find((row) => row.route_json.includes("fg-researcher"));
      const ma = rows.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "chat");
      assert.equal(ma.mode, "run");
      assert.doesNotMatch(promptFor(prompt, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.match(promptFor(prompt, "ma-analyst"), /【用户明确要求执行完整跑批/);
    },
  });

  await runCase({
    name: "多路由不想跑保持只读，另一品种授权不扩散",
    message: "玻璃不想重跑，甲醇重跑一遍",
    config: {
      chat_concurrency: 2,
      routes: [
        { label: "FG 玻璃", match: ["fg", "玻璃"], repo: "/tmp", agent: "fg-researcher" },
        { label: "MA 甲醇", match: ["ma", "甲醇"], repo: "/tmp", agent: "ma-analyst" },
      ],
    },
    expected: (sends) => sends.filter((x) => x.text.includes("只读结论")).length === 2,
    verify: ({ rows, prompt }) => {
      const fg = rows.find((row) => row.route_json.includes("fg-researcher"));
      const ma = rows.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "chat");
      assert.equal(ma.mode, "run");
      assert.match(promptFor(prompt, "fg-researcher"), /【本次是即时问答/);
      assert.match(promptFor(prompt, "ma-analyst"), /【用户明确要求执行完整跑批/);
    },
  });

  await runCase({
    name: "多路由状态问句带语气词也不会获得跑批授权",
    message: "FG 重跑一遍，MA 重跑结果咋样啊",
    config: {
      chat_concurrency: 2,
      routes: [
        { label: "FG 玻璃", match: ["fg", "玻璃"], repo: "/tmp", agent: "fg-researcher" },
        { label: "MA 甲醇", match: ["ma", "甲醇"], repo: "/tmp", agent: "ma-analyst" },
      ],
    },
    expected: (sends) => sends.filter((x) => x.text.includes("只读结论")).length === 2,
    verify: ({ rows, prompt }) => {
      const fg = rows.find((row) => row.route_json.includes("fg-researcher"));
      const ma = rows.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "run");
      assert.equal(ma.mode, "chat");
      assert.match(promptFor(prompt, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.match(promptFor(prompt, "ma-analyst"), /【本次是即时问答/);
    },
  });

  for (const message of [
    "把玻璃日报改到20:45，再重跑一遍",
    "把玻璃日报延后到20:45，再重跑一遍",
    "把玻璃日报定时任务禁用，再重跑一遍",
  ]) {
    await runCase({
      name: `调度与跑批混合时只交兜底：${message}`,
      message,
      config: {
        fallback: { label: "兜底助手", repo: "/tmp", agent: "assistant" },
      },
      expected: (sends) => sends.some((x) => x.text.includes("只读结论")),
      verify: ({ row, prompt }) => {
        assert.equal(row.mode, "chat");
        assert.ok(row.route_json.includes("assistant"));
        assert.match(prompt, /只办理调度\/操作部分/);
        assert.match(prompt, /不要替业务仓执行跑批/);
        assert.doesNotMatch(prompt, /【用户明确要求执行完整跑批/);
      },
    });
  }

  await runCase({
    name: "混合调度没有兜底时安全拒办，不降级到业务仓跑批",
    message: "把玻璃日报改到20:45，再重跑一遍",
    expectNoTask: true,
    expected: (sends) => sends.some((x) => x.text.includes("没有执行跑批")),
    verify: ({ sends, calls }) => {
      assert.equal(calls.length, 0);
      assert.ok(sends.at(-1).text.includes("没有交给业务仓"));
    },
  });

  await runCase({
    name: "非零退出保留最近完整答复和结构化失败原因",
    message: "玻璃现在怎么看",
    scenario: "interrupted",
    expected: (sends) => sends.some((x) => x.text.includes("provider rate limit")),
    verify: ({ sends, row }) => {
      const final = sends.at(-1).text;
      assert.ok(final.includes("已经完整写出的结论"), final);
      assert.ok(!final.includes("我再核对一下"), final);
      assert.ok(final.includes("未完整结束"), final);
      assert.ok(final.includes("provider rate limit"), final);
      assert.equal(row.status, "partial");
    },
  });

  await runCase({
    name: "非零退出有正文时也补充 stderr 根因",
    message: "玻璃现在怎么看",
    scenario: "stderr",
    expected: (sends) => sends.some((x) => x.text.includes("stderr-only-root-cause")),
    verify: ({ sends, row }) => {
      assert.ok(sends.at(-1).text.includes("stderr 前已经完整的结论"));
      assert.ok(sends.at(-1).text.includes("provider exploded"));
      assert.equal(row.status, "partial");
    },
  });

  for (const identityLine of [
    "作答 agent：FG 玻璃",
    "负责研究员：FG 玻璃",
    "作答 agent：fg-researcher（内部）",
    "agent fg-researcher",
    "内部 agent：fg-researcher",
    "作答 agent：fg-researcher",
    "作答agentFG玻璃",
    "agentFG玻璃",
    "负责：FG玻璃",
    "作答：FG玻璃",
    "作答 agent：FG玻璃。",
    "负责研究员：FG玻璃。",
  ]) {
    await runCase({
      name: `末尾内部身份变体不外泄：${identityLine}`,
      message: "玻璃现在怎么看",
      scenario: "identity",
      env: { MOCK_IDENTITY_LINE: identityLine },
      expected: (sends) => sends.some((x) => x.text.includes("结论不变")),
      verify: ({ sends, row }) => {
        assert.equal(sends.at(-1).text, "结论不变。");
        assert.equal(row.answer, "结论不变。", "SQLite 中也只能保存清理后的答复");
      },
    });
  }

  await runCase({
    name: "超时发送中断前完整答复，可凭原 session 续接",
    message: "玻璃现在怎么看",
    scenario: "timeout",
    config: { chat_timeout: 0.2 },
    expected: (sends) => sends.some((x) => x.text.includes("中断前已经写出的内容")),
    verify: ({ sends, row }) => {
      const final = sends.at(-1).text;
      assert.ok(final.includes("超时前已经完整写出的结论"), final);
      assert.ok(!final.includes("还没有写完的另一半"), final);
      assert.ok(final.includes("你发「继续」可接着处理"), final);
      assert.equal(row.status, "partial");
      assert.equal(row.session_id, "ses_bot_flow");
    },
  });

  await runCase({
    name: "自动进度已开始时，最终答复严格排在其后",
    message: "玻璃现在怎么看",
    scenario: "delayed",
    config: { progress_after_sec: 0.02 },
    env: { MOCK_PROGRESS_DELAY_MS: 150 },
    expected: (sends) => sends.some((x) => x.text.includes("延迟任务最终结论")),
    verify: ({ sends }) => {
      const progress = sends.findIndex((x) => x.text.startsWith("还没办完"));
      const final = sends.findIndex((x) => x.text.includes("延迟任务最终结论"));
      assert.ok(progress >= 0, JSON.stringify(sends));
      assert.ok(final > progress, JSON.stringify(sends));
    },
  });

  console.log("\n✅ 隔离主流程全部通过");
} finally {
  await Promise.all([...activeChildren].map(stopChild));
}
