// 崩溃恢复/续办隔离回归：真实 bot + 假微信 + 假 agent，不触网、不碰真实业务仓。
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ChatContext, routeKey } from "../bridge/chat-context.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT = path.resolve(HERE, "../bridge/bot.mjs");
const FIXTURES = path.join(HERE, "fixtures");
const children = new Set();

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

function rows(file) {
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

function jsonl(file) {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse); } catch { return []; }
}

function lastPrompt(file, agent) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const marker = `---PROMPT agent=${agent}---\n`;
  const at = text.lastIndexOf(marker);
  return at < 0 ? "" : text.slice(at + marker.length).split("\n---PROMPT agent=")[0];
}

async function waitFor(label, fn, timeout = 9000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`${label} 超时；最后状态：${JSON.stringify(last)}`);
}

async function holdFileLock(file) {
  const child = spawn("flock", [file, "-c", "printf 'locked\\n'; sleep 30"], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  await waitFor("外部执行槽已持有", () => output.includes("locked") || child.exitCode !== null, 2000);
  assert.equal(child.exitCode, null, `无法持有测试锁：${output}`);
  return child;
}

async function releaseFileLock(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = once(child, "exit");
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
  if (child.exitCode === null && !child.signalCode) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

class Harness {
  constructor(name) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `clawbot-recovery-${name}-`));
    this.dbFile = path.join(this.dir, "data", "chat-context.sqlite");
    this.sendFile = path.join(this.dir, "sent.jsonl");
    this.promptFile = path.join(this.dir, "prompts.txt");
    this.callsFile = path.join(this.dir, "calls.jsonl");
    this.configFile = path.join(this.dir, "config.json");
    this.child = null;
    this.output = "";
    this.port = 0;
    this.routes = [
      { label: "FG 玻璃", match: ["fg", "玻璃"], repo: this.dir, agent: "fg-researcher" },
      { label: "MA 甲醇", match: ["ma", "甲醇"], repo: this.dir, agent: "ma-analyst" },
    ];
  }

  config() {
    return {
      host: "127.0.0.1",
      port: this.port,
      agent_bin: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(FIXTURES, "fake-agent.mjs"))}`,
      chat_timeout: 3,
      chat_concurrency: 1,
      lock_file: path.join(this.dir, "job.lock"),
      lock_slots: 1,
      lock_wait_sec: 1,
      send_interval_ms: 1,
      flush_interval_sec: 3600,
      min_mem_kb: 1,
      // 恢复测试直接构造/保留 run 模式，不把模型分类可用性混入崩溃恢复验收。
      intent_review: false,
      routes: this.routes,
    };
  }

  async start({ messages = [], scenario = "success", failPattern = "", routes = null, config = {}, env = {} } = {}) {
    this.port = await freePort();
    const cfg = { ...this.config(), ...config };
    if (routes) cfg.routes = routes;
    fs.writeFileSync(this.configFile, JSON.stringify(cfg));
    const child = spawn(process.execPath, [
      "--no-warnings", "--experimental-loader", path.join(FIXTURES, "mock-loader.mjs"), BOT,
    ], {
      detached: true,
      env: {
        ...process.env,
        BRIDGE_ROOT: this.dir,
        BRIDGE_CONFIG: this.configFile,
        BRIDGE_STATE: path.join(this.dir, "state"),
        MOCK_MESSAGES: JSON.stringify(messages),
        MOCK_SCENARIO: scenario,
        MOCK_SEND_FILE: this.sendFile,
        MOCK_PROMPT_FILE: this.promptFile,
        MOCK_AGENT_CALLS: this.callsFile,
        ...(failPattern ? { MOCK_SEND_FAIL_PATTERN: failPattern, MOCK_SEND_FAILURES: "1" } : {}),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.output = "";
    children.add(child);
    child.stdout.on("data", (chunk) => { this.output += chunk; });
    child.stderr.on("data", (chunk) => { this.output += chunk; });
    return child;
  }

  async stop(signal = "SIGTERM") {
    const child = this.child;
    if (!child) return;
    const exited = child.exitCode !== null || child.signalCode ? Promise.resolve() : once(child, "exit");
    // 模拟 systemd 对整个控制组的回收：flock/timeout 可能另建进程组，不能只杀桥主进程。
    const ps = execFileSync("ps", ["-eo", "pid=,ppid=,pgid="], { encoding: "utf8" }).trim().split("\n").map((line) => {
      const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
      return { pid, ppid, pgid };
    });
    const descendants = new Set([child.pid]);
    // flock 的内层 timeout 可能已 reparent 到 PID 1；隔离环境变量会贯穿整个进程树。
    for (const row of ps) {
      try {
        const env = fs.readFileSync(`/proc/${row.pid}/environ`, "utf8");
        if (env.split("\0").includes(`BRIDGE_ROOT=${this.dir}`)) descendants.add(row.pid);
      } catch {}
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const row of ps) {
        if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
          descendants.add(row.pid);
          changed = true;
        }
      }
    }
    const groups = new Set(ps.filter((row) => descendants.has(row.pid)).map((row) => row.pgid));
    groups.add(child.pid);
    for (const pgid of groups) {
      if (!pgid || pgid === process.pgid) continue;
      try { process.kill(-pgid, signal); } catch {}
    }
    for (const pid of descendants) {
      try { process.kill(pid, signal); } catch {}
    }
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => {
        for (const pgid of groups) {
          if (!pgid || pgid === process.pgid) continue;
          try { process.kill(-pgid, "SIGKILL"); } catch {}
        }
        resolve();
      }, 2500)),
    ]);
    children.delete(child);
    this.child = null;
    // 等待同进程组的外层 agent/timeout/flock 也退出并释放执行槽。
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  async cleanup() {
    await this.stop("SIGKILL");
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

try {
  {
    const h = new Harness("running");
    try {
      await h.start({ messages: [{ text: "玻璃现在怎么看" }], scenario: "hold" });
      await waitFor("运行中任务及 session 落库", () => rows(h.dbFile)[0]?.status === "running" && rows(h.dbFile)[0]?.session_id === "ses_bot_flow");
      assert.equal(jsonl(h.callsFile).length, 1);
      await h.stop("SIGKILL");
      await h.start({ messages: [{ text: "继续", delay: 400 }], scenario: "success" });
      try {
        await waitFor("用户继续后恢复原任务", () => rows(h.dbFile).some((row) => row.status === "success"));
      } catch (e) {
        throw new Error(`${e.message}\n桥日志：${h.output}\n调用：${JSON.stringify(jsonl(h.callsFile))}\n发送：${JSON.stringify(jsonl(h.sendFile))}`);
      }
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, "superseded");
      assert.equal(all[1].text, "玻璃现在怎么看");
      assert.equal(all[1].session_id, "ses_bot_flow");
      assert.equal(jsonl(h.callsFile).length, 2, "运行中任务只能由明确继续触发第二次调用");
      assert.ok(jsonl(h.sendFile).some((x) => x.text.includes("没有自动重跑")));
      assert.ok(fs.readFileSync(h.promptFile, "utf8").includes("不要重复已经完成的步骤"));
      console.log("  ok   running 崩溃落账；重启不自动重跑，明确继续才续办");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("missing-session-run");
    try {
      await h.start({ messages: [{ text: "FG 重跑一遍" }], scenario: "hold-no-session" });
      await waitFor("首条 JSONL 前已启动但尚无 session", () =>
        rows(h.dbFile)[0]?.status === "running" && rows(h.dbFile)[0]?.session_id === "" && jsonl(h.callsFile).length === 1
      );
      await h.stop("SIGKILL");
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success" });
      await waitFor("普通继续只给出重跑确认提示", () => jsonl(h.sendFile).some((x) => x.text.includes("确认从头重跑") && x.text.includes("没有从头重跑")));
      assert.equal(rows(h.dbFile).length, 1, "未确认前不能创建 successor");
      assert.equal(rows(h.dbFile)[0].status, "interrupted");
      assert.equal(jsonl(h.callsFile).length, 1, "未确认前绝不能再次调用跑批 agent");
      await h.stop();
      await h.start({ messages: [{ text: "确认从头重跑", delay: 150 }], scenario: "success" });
      await waitFor("明确确认后才从头重跑", () => rows(h.dbFile).some((row) => row.status === "success" && row.delivered === 1));
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, "superseded");
      assert.equal(all[1].mode, "run");
      const calls = jsonl(h.callsFile);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].requestedSession, "");
      const prompt = fs.readFileSync(h.promptFile, "utf8");
      assert.ok(prompt.includes("明确确认从头重跑") && prompt.includes("先只读核对已有产出"), prompt);
      console.log("  ok   无 session 的已启动跑批必须再次确认，明确授权后才重跑");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("timeout-no-session");
    try {
      await h.start({
        messages: [{ text: "FG 重跑一遍" }], scenario: "hold-no-session",
        config: { run_timeout: 0.2 },
      });
      await waitFor("首事件前超时落为已启动失败", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "failed" && row.delivered === 1 && row.launch_state === "started" && row.session_id === "";
      });
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.ok(jsonl(h.sendFile).some((x) => x.text.includes("可能已经启动") && x.text.includes("确认从头重跑")));
      await h.stop();
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success" });
      await waitFor("超时失败普通继续仍须确认", () => jsonl(h.sendFile).some((x) => x.text.includes("没有从头重跑")));
      assert.equal(rows(h.dbFile).length, 1);
      assert.equal(jsonl(h.callsFile).length, 1, "failed 状态不能绕过已启动跑批确认");
      await h.stop();
      await h.start({ messages: [{ text: "确认从头重跑", delay: 150 }], scenario: "success" });
      await waitFor("超时失败明确确认后才重跑", () => rows(h.dbFile).some((row) => row.status === "success" && row.delivered === 1));
      assert.equal(rows(h.dbFile).length, 2);
      assert.equal(jsonl(h.callsFile).length, 2);
      assert.ok(fs.readFileSync(h.promptFile, "utf8").includes("先只读核对已有产出"));
      console.log("  ok   首事件前超时落 failed + started；普通继续不盲重跑，确认后才执行");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("nonzero-no-session");
    try {
      await h.start({ messages: [{ text: "FG 重跑一遍" }], scenario: "fail-no-session" });
      await waitFor("首事件前非零退出的启动状态", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "failed" && row.delivered === 1 && row.launch_state === "started" && row.session_id === "";
      });
      assert.equal(jsonl(h.callsFile).length, 1);
      await h.stop();
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success" });
      await waitFor("非零退出普通继续被安全阻止", () => jsonl(h.sendFile).some((x) => x.text.includes("没有从头重跑")));
      assert.equal(rows(h.dbFile).length, 1);
      assert.equal(jsonl(h.callsFile).length, 1, "首事件前非零退出也不能直接重跑");
      console.log("  ok   首事件前非零退出按可能已启动处理，普通继续不会再次调用 agent");
    } finally { await h.cleanup(); }
  }

  for (const lockSlots of [1, 2]) {
    const h = new Harness(`agent-exit-75-${lockSlots}`);
    const config = {
      lock_slots: lockSlots,
      lock_file: lockSlots > 1 ? path.join(h.dir, "locks") : path.join(h.dir, "job.lock"),
      lock_wait_sec: 1,
    };
    try {
      await h.start({ messages: [{ text: "FG 重跑一遍" }], scenario: "exit-75-no-session", config });
      await waitFor("agent 自己退出 75 仍记为已启动", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "failed" && row.delivered === 1 && row.launch_state === "started" && row.session_id === "";
      });
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.ok(!jsonl(h.sendFile).some((x) => x.text.includes("本次没有跑起来")), "非等锁的 75 不能冒充未启动");
      await h.stop();
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success", config });
      await waitFor("agent 退出 75 后普通继续要求重跑确认", () => jsonl(h.sendFile).some((x) => x.text.includes("没有从头重跑")));
      assert.equal(rows(h.dbFile).length, 1);
      assert.equal(jsonl(h.callsFile).length, 1, "agent 自己的 75 不能获得免确认重跑资格");
      console.log(`  ok   ${lockSlots} 路锁下非等锁 code 75 均按已启动处理；普通继续不会重复跑批`);
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("single-lock-not-started");
    const lockFile = path.join(h.dir, "job.lock");
    const config = { lock_slots: 1, lock_file: lockFile, lock_wait_sec: 1 };
    let holder = null;
    try {
      holder = await holdFileLock(lockFile);
      await h.start({ messages: [{ text: "FG 重跑一遍" }], scenario: "success", config });
      await waitFor("默认单锁等锁超时明确记录未启动", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "failed" && row.delivered === 1 && row.launch_state === "not-started" && row.session_id === "";
      });
      assert.equal(jsonl(h.callsFile).length, 0, "单锁等锁失败时 fake agent 绝不能启动");
      assert.ok(jsonl(h.sendFile).some((x) => x.text.includes("本次没有跑起来")));
      await h.stop();
      await releaseFileLock(holder);
      holder = null;
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success", config });
      await waitFor("单锁明确未启动跑批可由普通继续直接排队", () => rows(h.dbFile).some((row) => row.status === "success" && row.delivered === 1));
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, "superseded");
      assert.equal(all[1].mode, "run");
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.ok(!jsonl(h.sendFile).some((x) => x.text.includes("没有从头重跑")));
      console.log("  ok   默认单锁等锁标记 + code 75 + 空正文记 not-started；普通继续只执行一次");
    } finally {
      await releaseFileLock(holder);
      await h.cleanup();
    }
  }

  {
    const h = new Harness("lock-not-started");
    const lockDir = path.join(h.dir, "locks");
    fs.mkdirSync(lockDir, { recursive: true });
    const holders = [];
    const config = { lock_slots: 2, lock_file: lockDir, lock_wait_sec: 1 };
    try {
      holders.push(await holdFileLock(path.join(lockDir, "slot-1.lock")));
      holders.push(await holdFileLock(path.join(lockDir, "slot-2.lock")));
      await h.start({ messages: [{ text: "FG 重跑一遍" }], scenario: "success", config });
      await waitFor("等锁 75 明确记录未启动", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "failed" && row.delivered === 1 && row.launch_state === "not-started" && row.session_id === "";
      });
      assert.equal(jsonl(h.callsFile).length, 0, "等锁失败时 fake agent 绝不能启动");
      assert.ok(jsonl(h.sendFile).some((x) => x.text.includes("本次没有跑起来")));
      await h.stop();
      await Promise.all(holders.splice(0).map(releaseFileLock));
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success", config });
      await waitFor("明确未启动跑批可由普通继续直接排队", () => rows(h.dbFile).some((row) => row.status === "success" && row.delivered === 1));
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, "superseded");
      assert.equal(all[1].mode, "run");
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.ok(!jsonl(h.sendFile).some((x) => x.text.includes("没有从头重跑")));
      console.log("  ok   全部执行槽占满时等锁标记 + code 75 + 空正文记 not-started；普通继续只执行一次");
    } finally {
      await Promise.all(holders.map(releaseFileLock));
      await h.cleanup();
    }
  }

  {
    const h = new Harness("success-before-send");
    try {
      await h.start({
        messages: [{ text: "玻璃现在怎么看" }],
        scenario: "success",
        env: { MOCK_SEND_DELAY_PATTERN: "只读结论", MOCK_SEND_DELAY_MS: "1500" },
      });
      await waitFor("agent 终态先于微信发送落库", () => {
        const row = rows(h.dbFile)[0];
        return row?.status === "success" && row.delivered === 0 && row.answer.includes("只读结论");
      });
      assert.equal(jsonl(h.sendFile).filter((x) => x.text.includes("只读结论")).length, 0, "测试需停在发送前窗口");
      await h.stop("SIGKILL");
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "hold" });
      await waitFor("崩溃后只补发已持久化成功答复", () => rows(h.dbFile)[0]?.delivered === 1);
      assert.equal(rows(h.dbFile).length, 1);
      assert.equal(jsonl(h.callsFile).length, 1, "已完成 agent 不能因发送窗口崩溃再次执行");
      assert.ok(jsonl(h.sendFile).some((x) => x.text.includes("只读结论") && x.success));
      console.log("  ok   agent 成功先落库；发送前崩溃只补发，绝不重跑");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("queued");
    try {
      await h.start({ messages: [{ text: "玻璃现在怎么看", delay: 20 }, { text: "为什么", delay: 180 }], scenario: "hold" });
      await waitFor("运行中与排队任务均落库", () => {
        const all = rows(h.dbFile);
        return all.length === 2 && all.some((row) => row.status === "running") && all.some((row) => row.status === "queued");
      });
      const before = rows(h.dbFile);
      assert.equal(before[1].text, "为什么");
      assert.ok(before.every((row) => row.route_key === routeKey(h.routes[0])), "运行中追问应继承当前路由");
      assert.equal(jsonl(h.callsFile).length, 1, "同路由排队时不能并发调用");
      await waitFor("追问继承日志完成且桥仍存活", () =>
        h.output.includes("追问继承上一轮路由") && h.child.exitCode === null && h.child.signalCode === null
      );
      assert.equal(h.child.exitCode, null, "内存任务缺 routeKey 也不能让追问日志使桥崩溃");
      await h.stop("SIGKILL");
      await h.start({ messages: [], scenario: "success" });
      try {
        await waitFor("重启只自动执行未启动的 queued", () => rows(h.dbFile).some((row) => row.status === "success"));
      } catch (e) {
        throw new Error(`${e.message}\n桥日志：${h.output}\n落账：${JSON.stringify(rows(h.dbFile))}\n调用：${JSON.stringify(jsonl(h.callsFile))}`);
      }
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, "interrupted");
      assert.equal(all[1].status, "success");
      assert.equal(jsonl(h.callsFile).length, 2, "已经 running 的原任务不能自动再调一次");
      console.log("  ok   queued 崩溃后自动恢复；running 保持 interrupted；运行中追问路由正确");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("queued-scope");
    try {
      await h.start({ messages: [{ text: "FG 重跑一遍，MA 怎么看" }], scenario: "hold" });
      await waitFor("多路由一 running 一 queued", () => {
        const all = rows(h.dbFile);
        return all.length === 2 && all.some((row) => row.status === "running") && all.some((row) => row.status === "queued");
      });
      await waitFor("running 的 FG 已实际启动", () => jsonl(h.callsFile).length === 1);
      await h.stop("SIGKILL");
      await h.start({ messages: [], scenario: "success" });
      await waitFor("queued 分支恢复完成", () => rows(h.dbFile).some((row) => row.status === "success"));
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all.find((row) => row.route_json.includes("fg-researcher")).status, "interrupted");
      const ma = all.find((row) => row.route_json.includes("ma-analyst"));
      assert.equal(ma.status, "success");
      assert.equal(ma.mode, "chat");
      assert.ok(ma.scope.includes("你负责「MA 甲醇」"), "分仓约束本身需持久化");
      const prompts = fs.readFileSync(h.promptFile, "utf8");
      const maPrompt = prompts.split("---PROMPT agent=ma-analyst---").at(-1);
      assert.ok(maPrompt.includes("【分仓说明】") && maPrompt.includes("你负责「MA 甲醇」"), maPrompt);
      assert.equal(jsonl(h.callsFile).length, 2, "running 的 FG 不得自动重跑");
      console.log("  ok   queued 恢复保留逐路由模式与分仓边界");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("unsent");
    try {
      await h.start({ messages: [{ text: "玻璃现在怎么看" }], scenario: "success", failPattern: "只读结论" });
      await waitFor("成功但未送达落库", () => rows(h.dbFile)[0]?.status === "success" && rows(h.dbFile)[0]?.delivered === 0);
      assert.equal(jsonl(h.callsFile).length, 1);
      await h.stop();
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "hold" });
      await waitFor("继续只补发原答复", () => rows(h.dbFile)[0]?.delivered === 1);
      assert.equal(rows(h.dbFile).length, 1);
      assert.equal(jsonl(h.callsFile).length, 1, "未送达成功答复不能再次调用 agent");
      assert.ok(jsonl(h.sendFile).filter((x) => x.text.includes("只读结论") && x.success).length >= 1);
      console.log("  ok   成功未送达只补发持久化答复，不调用 agent、不接旧 session");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("unsent-after-successor");
    try {
      await h.start({ messages: [{ text: "玻璃旧问题" }], scenario: "success", failPattern: "只读结论" });
      await waitFor("旧组成功答复首次发送失败", () => rows(h.dbFile)[0]?.status === "success" && rows(h.dbFile)[0]?.delivered === 0);
      const originalId = rows(h.dbFile)[0].task_id;
      await h.stop();

      await h.start({ messages: [{ text: "继续", delay: 100 }], scenario: "hold", failPattern: "只读结论" });
      await waitFor("第一次续办补发也失败", () => jsonl(h.sendFile).filter((item) => item.text.includes("只读结论") && !item.success).length === 2);
      assert.equal(jsonl(h.callsFile).length, 1, "补发失败不能调用 agent");
      await h.stop();

      await h.start({ messages: [{ text: "玻璃新的问题" }], scenario: "success" });
      await waitFor("后续 successor 任务组完成", () => rows(h.dbFile).some((row) => row.task_id !== originalId && row.status === "success" && row.delivered === 1));
      assert.equal(rows(h.dbFile).length, 2);
      assert.equal(jsonl(h.callsFile).length, 2);
      await h.stop();

      await h.start({ messages: [{ text: "继续", delay: 100 }], scenario: "hold" });
      await waitFor("successor 完成后仍可再次补发旧组原文", () => rows(h.dbFile).find((row) => row.task_id === originalId)?.delivered === 1);
      const all = rows(h.dbFile);
      assert.equal(all.length, 2, "再次补发不能创建新任务");
      assert.equal(all.find((row) => row.task_id !== originalId).status, "success");
      assert.equal(jsonl(h.callsFile).length, 2, "后续任务组完成不能触发旧任务或新 agent 调用");
      assert.ok(jsonl(h.sendFile).at(-1).text.includes("只读结论") && jsonl(h.sendFile).at(-1).success);
      console.log("  ok   首次补发失败且 successor 完成后，再次继续仍只补发旧组原文");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("concurrent-resume");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      const originalScope = "原始分仓约束：只处理 FG，禁止处理 MA";
      ctx.record({
        taskId: "concurrent-interrupted", peer: "test-peer", account: "test-account", groupId: "concurrent-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "FG 重跑一遍，MA 怎么看", mode: "run",
        status: "interrupted", delivered: true, answer: "玻璃中断", sessionId: "ses_concurrent", scope: originalScope,
        enqueuedAt: now - 200, startedAt: now - 200, completedAt: now - 100,
      });
      ctx.record({
        taskId: "concurrent-unsent", peer: "test-peer", account: "test-account", groupId: "concurrent-group",
        routeKey: routeKey(h.routes[1]), route: h.routes[1], text: "FG 重跑一遍，MA 怎么看", mode: "chat",
        status: "success", delivered: false, answer: "已完成的旧答复", sessionId: "ses_concurrent_ma",
        enqueuedAt: now - 190, startedAt: now - 190, completedAt: now,
      });
      ctx.close();
      await h.start({
        messages: [{ text: "继续", delay: 20 }, { text: "继续", delay: 20 }],
        scenario: "success",
        env: { MOCK_SEND_DELAY_PATTERN: "已完成的旧答复", MOCK_SEND_DELAY_MS: "500" },
      });
      await waitFor("并发继续只产生一个接替任务", () => {
        const all = rows(h.dbFile);
        return all.some((row) => !row.task_id.startsWith("concurrent-") && row.status === "success" && row.delivered === 1);
      });
      const all = rows(h.dbFile);
      const successors = all.filter((row) => !["concurrent-interrupted", "concurrent-unsent"].includes(row.task_id));
      assert.equal(all.length, 3);
      assert.equal(successors.length, 1, "两条并发继续不能各建一个 successor");
      assert.equal(all.find((row) => row.task_id === "concurrent-interrupted").status, "superseded");
      assert.equal(all.find((row) => row.task_id === "concurrent-unsent").delivered, 1);
      assert.equal(successors[0].scope, originalScope, "手工续办必须原样恢复 scope");
      assert.ok(fs.readFileSync(h.promptFile, "utf8").includes(originalScope));
      assert.equal(jsonl(h.callsFile).length, 1, "同一 session 不能被两条继续重复调用");
      console.log("  ok   补发等待期间并发继续也只会接替一次，原分仓约束不丢");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("operation-scope-resume");
    try {
      const ctx = new ChatContext(h.dbFile);
      const route = { label: "兜底助手", repo: h.dir, agent: "assistant" };
      const scope = "【本条含调度或操作请求】只办理调度/操作部分，不要替业务仓执行跑批，也不要代答品种研判；若原话还包含业务跑批，请提示用户单独发送该跑批指令。";
      ctx.record({
        taskId: "operation-old", peer: "test-peer", account: "test-account", groupId: "operation-group",
        routeKey: routeKey(route), route, text: "把玻璃日报改到20:45，再重跑一遍", mode: "chat", scope,
        status: "interrupted", delivered: true, answer: "调度处理中断", sessionId: "ses_operation",
        enqueuedAt: Date.now() - 100, startedAt: Date.now() - 100, completedAt: Date.now(),
      });
      ctx.close();
      await h.start({ messages: [{ text: "继续", delay: 100 }], scenario: "success", config: { fallback: route } });
      await waitFor("混合操作续办完成", () => rows(h.dbFile).some((row) => row.task_id !== "operation-old" && row.status === "success"));
      const successor = rows(h.dbFile).find((row) => row.task_id !== "operation-old");
      assert.equal(successor.scope, scope, "只剩一个未完成分支也不能清空操作边界");
      const prompt = fs.readFileSync(h.promptFile, "utf8");
      assert.ok(prompt.includes("只办理调度/操作部分") && prompt.includes("不要替业务仓执行跑批"), prompt);
      assert.ok(!prompt.includes("【用户明确要求执行完整跑批】"), prompt);
      assert.equal(jsonl(h.callsFile).length, 1);
      console.log("  ok   混合调度/操作任务续办仍只办理原授权部分");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("startup-resume");
    try {
      const ctx = new ChatContext(h.dbFile);
      ctx.record({
        taskId: "startup-running", peer: "test-peer", account: "test-account", groupId: "startup-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "玻璃现在怎么看", mode: "chat",
        status: "running", delivered: false, answer: "", sessionId: "ses_interrupted",
        enqueuedAt: Date.now() - 100, startedAt: Date.now(), completedAt: Date.now(),
      });
      ctx.close();
      await h.start({
        messages: [], scenario: "success",
        env: { MOCK_SYNC_MESSAGE: JSON.stringify({ text: "继续" }) },
      });
      await waitFor("启动瞬间到达的继续等待恢复后执行", () => rows(h.dbFile).some((row) => row.task_id !== "startup-running" && row.status === "success"));
      const all = rows(h.dbFile);
      assert.equal(all.length, 2);
      assert.equal(all.find((row) => row.task_id === "startup-running").status, "superseded");
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.equal(jsonl(h.callsFile)[0].requestedSession, "ses_interrupted");
      console.log("  ok   client.start 同步到达的继续不会越过启动恢复");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("interrupted-new-question");
    try {
      const ctx = new ChatContext(h.dbFile);
      ctx.record({
        taskId: "old-interrupted", peer: "test-peer", account: "test-account", groupId: "old-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "FG 重跑一遍", mode: "run",
        status: "interrupted", delivered: true, answer: "旧任务中断", sessionId: "ses_old_interrupted",
        enqueuedAt: Date.now() - 100, startedAt: Date.now() - 100, completedAt: Date.now(),
      });
      ctx.close();
      await h.start({ messages: [{ text: "玻璃现在怎么看" }], scenario: "success" });
      await waitFor("新提问独立完成", () => rows(h.dbFile).some((row) => row.task_id !== "old-interrupted" && row.status === "success"));
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.equal(jsonl(h.callsFile)[0].requestedSession, "", "新提问不能自动复用中断会话");
      assert.equal(rows(h.dbFile).find((row) => row.task_id === "old-interrupted").status, "interrupted");
      console.log("  ok   中断会话只由明确继续复用，新提问不会暗中接续");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("multiroute");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      ctx.record({
        taskId: "fg-partial", peer: "test-peer", account: "test-account", groupId: "same-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "FG 重跑一遍", mode: "run",
        status: "partial", delivered: true, answer: "玻璃中断内容", sessionId: "ses_fg",
        enqueuedAt: now - 200, startedAt: now - 200, completedAt: now - 100,
      });
      ctx.record({
        taskId: "ma-success", peer: "test-peer", account: "test-account", groupId: "same-group",
        routeKey: routeKey(h.routes[1]), route: h.routes[1], text: "MA 怎么看", mode: "chat",
        status: "success", delivered: true, answer: "甲醇已完成", sessionId: "ses_ma",
        enqueuedAt: now - 190, startedAt: now - 190, completedAt: now,
      });
      ctx.close();
      await h.start({ messages: [{ text: "继续", delay: 150 }], scenario: "success" });
      await waitFor("同组较早的中断分支仍可续办", () => rows(h.dbFile).some((row) => !["fg-partial", "ma-success"].includes(row.task_id) && row.status === "success"));
      const all = rows(h.dbFile);
      assert.equal(all.length, 3);
      assert.equal(all.find((row) => row.task_id === "fg-partial").status, "superseded");
      assert.equal(all.find((row) => row.task_id === "ma-success").status, "success");
      assert.equal(all.at(-1).mode, "run");
      assert.ok(all.at(-1).scope.includes("你负责「FG 玻璃」") && all.at(-1).scope.includes("「MA 甲醇」"), "旧记录缺 scope 时也要从原任务组全部分支重建");
      const calls = jsonl(h.callsFile);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].agent, "fg-researcher");
      const prompt = fs.readFileSync(h.promptFile, "utf8");
      assert.ok(prompt.includes("【分仓说明】") && prompt.includes("「MA 甲醇」"), prompt);
      console.log("  ok   多路由中较晚成功分支不会掩盖同组中断分支，旧分仓边界完整恢复");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("legacy-manual-modes");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      const text = "FG 重跑一遍，MA 怎么看";
      ctx.record({
        taskId: "legacy-manual-fg", peer: "test-peer", account: "test-account", groupId: "legacy-manual-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text, mode: "", launchState: "not-started",
        status: "failed", delivered: true, answer: "FG 等锁未启动", sessionId: "", scope: "",
        enqueuedAt: now - 200, startedAt: now - 200, completedAt: now - 100,
      });
      ctx.record({
        taskId: "legacy-manual-ma", peer: "test-peer", account: "test-account", groupId: "legacy-manual-group",
        routeKey: routeKey(h.routes[1]), route: h.routes[1], text, mode: "", launchState: "not-started",
        status: "failed", delivered: true, answer: "MA 等锁未启动", sessionId: "", scope: "",
        enqueuedAt: now - 190, startedAt: now - 190, completedAt: now,
      });
      ctx.close();
      await h.start({ messages: [{ text: "继续", delay: 100 }], scenario: "success", config: { chat_concurrency: 2 } });
      await waitFor("旧多路由手工续办全部完成", () => {
        const all = rows(h.dbFile);
        const successors = all.filter((row) => !row.task_id.startsWith("legacy-manual-"));
        return successors.length === 2 && successors.every((row) => row.status === "success" && row.delivered === 1);
      });
      const all = rows(h.dbFile);
      assert.equal(all.length, 4);
      assert.ok(all.filter((row) => row.task_id.startsWith("legacy-manual-")).every((row) => row.status === "superseded"));
      const fg = all.find((row) => !row.task_id.startsWith("legacy-manual-") && row.route_json.includes("fg-researcher"));
      const ma = all.find((row) => !row.task_id.startsWith("legacy-manual-") && row.route_json.includes("ma-analyst"));
      assert.equal(fg.mode, "run");
      assert.equal(ma.mode, "chat");
      assert.ok(fg.scope.includes("「MA 甲醇」") && ma.scope.includes("「FG 玻璃」"));
      assert.equal(jsonl(h.callsFile).length, 2);
      assert.match(lastPrompt(h.promptFile, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.match(lastPrompt(h.promptFile, "ma-analyst"), /【本次是即时问答/);
      assert.doesNotMatch(lastPrompt(h.promptFile, "ma-analyst"), /【用户明确要求执行完整跑批/);
      console.log("  ok   旧记录缺 mode：手工续办按原任务组恢复 FG=run、MA=chat");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("legacy-queued-modes");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      const text = "FG 重跑一遍，MA 怎么看";
      ctx.record({
        taskId: "legacy-queued-fg", peer: "test-peer", account: "test-account", groupId: "legacy-queued-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text, mode: "", status: "queued",
        delivered: false, answer: "", sessionId: "", scope: "",
        enqueuedAt: now - 200, startedAt: now - 200, completedAt: now - 200,
      });
      ctx.record({
        taskId: "legacy-queued-ma", peer: "test-peer", account: "test-account", groupId: "legacy-queued-group",
        routeKey: routeKey(h.routes[1]), route: h.routes[1], text, mode: "", status: "queued",
        delivered: false, answer: "", sessionId: "", scope: "",
        enqueuedAt: now - 190, startedAt: now - 190, completedAt: now - 190,
      });
      ctx.close();
      await h.start({ messages: [], scenario: "success", config: { chat_concurrency: 2 } });
      await waitFor("旧 queued 自动恢复全部完成", () => rows(h.dbFile).length === 2 && rows(h.dbFile).every((row) => row.status === "success" && row.delivered === 1));
      const all = rows(h.dbFile);
      const fg = all.find((row) => row.task_id === "legacy-queued-fg");
      const ma = all.find((row) => row.task_id === "legacy-queued-ma");
      assert.equal(fg.mode, "run");
      assert.equal(ma.mode, "chat");
      assert.ok(fg.scope.includes("「MA 甲醇」") && ma.scope.includes("「FG 玻璃」"));
      assert.equal(jsonl(h.callsFile).length, 2);
      assert.match(lastPrompt(h.promptFile, "fg-researcher"), /【用户明确要求执行完整跑批/);
      assert.match(lastPrompt(h.promptFile, "ma-analyst"), /【本次是即时问答/);
      assert.doesNotMatch(lastPrompt(h.promptFile, "ma-analyst"), /【用户明确要求执行完整跑批/);
      console.log("  ok   旧记录缺 mode：queued 启动恢复同样保留 FG=run、MA=chat 和分仓边界");
    } finally { await h.cleanup(); }
  }

  for (const status of ["failed", "queued"]) {
    const h = new Harness(`legacy-ungrouped-${status}`);
    const taskId = `legacy-ungrouped-${status}-ma`;
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      ctx.record({
        taskId, peer: "test-peer", account: "test-account", groupId: "",
        routeKey: routeKey(h.routes[1]), route: h.routes[1], text: "FG 重跑一遍，MA 怎么看",
        mode: "", scope: "", launchState: "not-started", status,
        delivered: status === "failed", answer: status === "failed" ? "MA 等锁未启动" : "", sessionId: "",
        enqueuedAt: now - 100, startedAt: now - 100, completedAt: now,
      });
      ctx.close();
      await h.start({
        messages: status === "failed" ? [{ text: "继续", delay: 100 }] : [],
        scenario: "success",
      });
      await waitFor(`无组号 ${status} 旧记录安全恢复`, () => {
        const all = rows(h.dbFile);
        const current = all.find((row) => status === "queued" ? row.task_id === taskId : row.task_id !== taskId);
        return current?.status === "success" && current.delivered === 1;
      });
      const all = rows(h.dbFile);
      const current = all.find((row) => status === "queued" ? row.task_id === taskId : row.task_id !== taskId);
      assert.equal(current.mode, "chat", "另一条消息的 FG 跑批授权不能扩散到 MA");
      assert.ok(current.scope.includes("你负责「MA 甲醇」") && current.scope.includes("「FG 玻璃」"), current.scope);
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.match(lastPrompt(h.promptFile, "ma-analyst"), /【本次是即时问答/);
      assert.doesNotMatch(lastPrompt(h.promptFile, "ma-analyst"), /【用户明确要求执行完整跑批/);
      console.log(`  ok   无 groupId/mode/scope 的 ${status} 旧记录仍逐子句恢复，MA 保持只读`);
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("cross-peer");
    try {
      await h.start({
        messages: [
          { from: "peer-a", text: "玻璃现在怎么看", delay: 20 },
          { from: "peer-b", text: "甲醇现在怎么看", delay: 40 },
        ],
        scenario: "delayed",
        config: { chat_concurrency: 2 },
      });
      await waitFor("两个微信任务都完成", () => rows(h.dbFile).length === 2 && rows(h.dbFile).every((row) => row.status === "success" && row.delivered === 1));
      const all = rows(h.dbFile);
      assert.deepEqual(new Set(all.map((row) => row.peer)), new Set(["peer-a", "peer-b"]));
      const sends = jsonl(h.sendFile).filter((x) => x.text.includes("延迟任务最终结论") && x.success);
      assert.equal(sends.filter((x) => x.peer === "peer-a").length, 1);
      assert.equal(sends.filter((x) => x.peer === "peer-b").length, 1);
      const prompts = fs.readFileSync(h.promptFile, "utf8");
      assert.ok(!prompts.includes("【最近几轮对话"), "不同微信首次问答不能互注历史");
      console.log("  ok   并行期间后来微信不会改写前一任务的答复目标或上下文");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("removed-route");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      ctx.record({
        taskId: "removed-route-queued", peer: "test-peer", account: "test-account", groupId: "removed-route-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "FG 重跑一遍", mode: "run",
        status: "queued", delivered: false, answer: "", sessionId: "",
        enqueuedAt: now, startedAt: now, completedAt: now,
      });
      ctx.close();
      await h.start({ messages: [{ text: "继续", delay: 100 }], scenario: "success", routes: [] });
      await waitFor("撤下路由后启动与手工续办都拒绝执行", () => jsonl(h.sendFile).some((item) => item.text.includes("路由已不在当前配置")));
      const all = rows(h.dbFile);
      assert.equal(all.length, 1);
      assert.equal(all[0].status, "failed");
      assert.ok(all[0].answer.includes("没有重新执行"));
      assert.equal(jsonl(h.callsFile).length, 0, "持久化旧 repo/agent 绝不能绕过当前路由配置");
      console.log("  ok   路由撤下后 queued 不自动执行，继续也不能复活旧 repo/agent");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("latest-session-barrier");
    try {
      const ctx = new ChatContext(h.dbFile);
      const now = Date.now();
      ctx.record({
        taskId: "older-success", peer: "test-peer", account: "test-account", groupId: "older-success-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "玻璃旧问题", mode: "chat",
        status: "success", delivered: true, answer: "旧成功答复", sessionId: "ses_old",
        enqueuedAt: now - 200, startedAt: now - 200, completedAt: now - 100,
      });
      ctx.record({
        taskId: "latest-failed-no-session", peer: "test-peer", account: "test-account", groupId: "latest-failed-group",
        routeKey: routeKey(h.routes[0]), route: h.routes[0], text: "FG 重跑一遍", mode: "run", launchState: "started",
        status: "failed", delivered: true, answer: "最新任务失败", sessionId: "",
        enqueuedAt: now - 90, startedAt: now - 90, completedAt: now,
      });
      ctx.close();
      await h.start({ messages: [{ text: "玻璃新的问题" }], scenario: "success" });
      await waitFor("最新失败后的新提问完成", () => rows(h.dbFile).some((row) => !["older-success", "latest-failed-no-session"].includes(row.task_id) && row.status === "success" && row.delivered === 1));
      assert.equal(jsonl(h.callsFile).length, 1);
      assert.equal(jsonl(h.callsFile)[0].requestedSession, "", "不能越过最新失败接 ses_old");
      await h.stop();

      await h.start({ messages: [{ text: "玻璃再追问一个独立问题" }], scenario: "success" });
      await waitFor("最新成功后的下一提问完成", () => rows(h.dbFile).filter((row) => !["older-success", "latest-failed-no-session"].includes(row.task_id) && row.status === "success" && row.delivered === 1).length === 2);
      const calls = jsonl(h.callsFile);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].requestedSession, "ses_bot_flow", "排除当前 running 自己后仍应续接最新成功会话");
      console.log("  ok   最新无 session 失败阻断旧会话；最新成功仍能正常续接");
    } finally { await h.cleanup(); }
  }

  {
    const h = new Harness("degraded");
    try {
      fs.mkdirSync(path.dirname(h.dbFile), { recursive: true });
      fs.writeFileSync(h.dbFile, "not a sqlite database");
      await h.start({ messages: [{ text: "早" }], routes: [] });
      await waitFor("纯播报在 SQLite 损坏时仍可回复", () => jsonl(h.sendFile).some((x) => x.text.includes("收到")));
      const health = await fetch(`http://127.0.0.1:${h.port}/health`).then((res) => res.json());
      assert.equal(health.ok, true);
      assert.equal(health.chat.persistence, "degraded");
      assert.equal(jsonl(h.callsFile).length, 0);
      console.log("  ok   SQLite 故障进入明确 degraded，纯播报桥不退出、不重建损坏库");
    } finally { await h.cleanup(); }
  }

  console.log("\n✅ 崩溃恢复与续办全部通过");
} finally {
  await Promise.all([...children].map(async (child) => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }));
}
