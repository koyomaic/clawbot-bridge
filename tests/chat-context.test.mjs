// 30 分钟会话续接与跨路由最近几轮：node tests/chat-context.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ChatContext, contextPrompt, routeKey } from "../bridge/chat-context.mjs";

const execFileAsync = promisify(execFile);

let failures = 0;
const ok = (label, cond, extra = "") => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}${!cond && extra ? ` → ${extra}` : ""}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbot-context-"));
const file = path.join(dir, "context.sqlite");
const now = Date.parse("2026-12-17T12:00:00Z");
const fg = { label: "FG 玻璃", repo: "/fg", agent: "fg-researcher" };
const ma = { label: "MA 甲醇", repo: "/ma", agent: "ma-analyst" };
const fallback = { label: "兜底助手", repo: "/sched", agent: "assistant" };
const turn = (over = {}) => ({
  peer: "p1",
  groupId: "g1",
  routeKey: routeKey(fg),
  route: fg,
  text: "852 空单怎么看",
  answer: "按持仓账，止损 888。",
  sessionId: "ses_fg",
  mode: "chat",
  status: "success",
  delivered: true,
  startedAt: now - 1000,
  completedAt: now - 1000,
  ...over,
});

let ctx;
try {
  ctx = new ChatContext(file, { windowMs: 30 * 60 * 1000 });
  ctx.record(turn());
  ok("同路由 30 分钟内可续接", ctx.continuable("p1", fg, now)?.sessionId === "ses_fg");
  ok("换路由不复用旧 session", ctx.continuable("p1", ma, now) === null);
  ok("不同微信不串上下文", ctx.continuable("p2", fg, now) === null);
  ok("最新一轮可继承路由", ctx.latest("p1", now)?.routeKey === routeKey(fg));

  ctx.record(turn({
    groupId: "g2",
    routeKey: routeKey(ma),
    route: ma,
    text: "那甲醇呢",
    answer: "甲醇只读结论。",
    sessionId: "ses_ma",
    completedAt: now - 500,
  }));
  const history = ctx.history("p1", { now, excludeSessionId: "ses_ma" });
  ok("换路由带上一轮其他会话", history.length === 1 && history[0].sessionId === "ses_fg");
  ok("其他微信没有历史、续办或会话", ctx.history("p2", { now }).length === 0 && ctx.resumableGroup("p2", now).length === 0 && ctx.latest("p2", now) === null);
  ok("已续接会话的历史不重复注入", ctx.history("p1", { now, excludeSessionId: "ses_fg" }).every((t) => t.sessionId !== "ses_fg"));
  ok("同一多路由消息不互相污染", ctx.history("p1", { now, excludeGroup: "g2" }).every((t) => t.groupId !== "g2"));

  const prompt = contextPrompt(history);
  ok("上下文含用户原话和此前答复", prompt.includes("852 空单怎么看") && prompt.includes("止损 888"));
  ok("上下文不暴露 agent 名称", !prompt.includes("FG 玻璃") && !prompt.includes("fg-researcher"), prompt);
  ok("要求当前消息优先", prompt.includes("当前消息优先"));

  const reloaded = new ChatContext(file, { windowMs: 30 * 60 * 1000 });
  ok("重启后可从磁盘恢复续接", reloaded.continuable("p1", fg, now)?.sessionId === "ses_fg");
  ok("30 分钟后不续旧会话", reloaded.continuable("p1", fg, now + 30 * 60 * 1000 + 2000) === null);
  reloaded.close();

  ctx.record(turn({ groupId: "g3", text: "FG 重跑一遍夜盘", mode: "run", sessionId: "", answer: "失败原因", status: "failed", launchState: "not-started", completedAt: now }));
  ok("失败记录不作为跨路由事实注入", ctx.history("p1", { now }).every((t) => t.status !== "failed"));
  ok("没启动成功也能让「继续」继承当前路由", ctx.latest("p1", now)?.groupId === "g3");
  ok("失败任务的原跑批模式也落盘", ctx.latest("p1", now)?.mode === "run");
  const launchReloaded = new ChatContext(file);
  ok("启动状态随任务完整持久化", launchReloaded.latest("p1", now)?.launchState === "not-started");
  launchReloaded.close();

  const fgTimeout = turn({ groupId: "g4", sessionId: "ses_timeout", status: "partial", completedAt: now });
  ctx.record(fgTimeout);
  ok("新提问不会自动复用中断会话或越过它接更早会话", ctx.continuable("p1", fg, now) === null);
  ok("partial 可用于跨路由承接", ctx.history("p1", { now }).some((t) => t.sessionId === "ses_timeout"));

  ctx.record(turn({ groupId: "g4-no-session", sessionId: "", status: "failed", launchState: "started", completedAt: now }));
  ok("最新无 session 失败会阻断更早成功会话", ctx.continuable("p1", fg, now) === null);

  ctx.record(turn({ groupId: "g5", sessionId: "ses_unsent", status: "success", delivered: false, completedAt: now }));
  ok("发送失败不会被记成已送达", ctx.latest("p1", now)?.delivered === false);
  ok("新提问不会自动复用未送达会话", ctx.continuable("p1", fg, now) === null);
  ok("未送达答复不注入其他路由历史", ctx.history("p1", { now }).every((t) => t.delivered !== false));
  const unsentReloaded = new ChatContext(file);
  ok("未送达状态重启后仍保留", unsentReloaded.latest("p1", now)?.delivered === false);
  unsentReloaded.close();

  const mode = fs.statSync(file).mode & 0o777;
  ok("上下文数据库仅本机用户可读写", mode === 0o600, mode.toString(8));
  const walMode = fs.statSync(`${file}-wal`).mode & 0o777;
  ok("SQLite WAL 也仅本机用户可读写", walMode === 0o600, walMode.toString(8));

  const legacyDb = path.join(dir, "legacy.sqlite");
  fs.writeFileSync(path.join(dir, "legacy.json"), JSON.stringify({ version: 1, turns: [turn({ text: "旧版原请求" })] }));
  const migrated = new ChatContext(legacyDb);
  ok("旧 JSON 自动迁入 SQLite", migrated.latest("p1", now)?.text === "旧版原请求");
  migrated.close();
  const migratedAgain = new ChatContext(legacyDb);
  ok("迁移标记防止重复导入", migratedAgain.db.prepare("SELECT COUNT(*) n FROM chat_turns").get().n === 1);
  migratedAgain.close();
  ok("迁移后旧 JSON 仍保留", fs.existsSync(path.join(dir, "legacy.json")));

  const raceDb = path.join(dir, "migration-race.sqlite");
  fs.writeFileSync(path.join(dir, "migration-race.json"), JSON.stringify({
    version: 1,
    turns: Array.from({ length: 24 }, (_, index) => turn({ groupId: `legacy-race-${index}`, text: `并发迁移 ${index}` })),
  }));
  const moduleUrl = new URL("../bridge/chat-context.mjs", import.meta.url).href;
  const worker = `import { ChatContext } from ${JSON.stringify(moduleUrl)}; const ctx = new ChatContext(process.argv[1]); console.log(ctx.db.prepare("SELECT COUNT(*) n FROM chat_turns").get().n); ctx.close();`;
  const workers = await Promise.all(Array.from({ length: 6 }, () =>
    execFileAsync(process.execPath, ["--input-type=module", "-e", worker, raceDb], { timeout: 10000 })
  ));
  ok("并发首次迁移在每个进程都只见到一份记录", workers.every(({ stdout }) => Number(stdout.trim()) === 24), workers.map(({ stdout }) => stdout.trim()).join(","));
  const raceCheck = new ChatContext(raceDb);
  ok("并发迁移不会重复导入或重复写完成标记", raceCheck.db.prepare("SELECT COUNT(*) n FROM chat_turns").get().n === 24 && raceCheck.db.prepare("SELECT COUNT(*) n FROM chat_meta WHERE key = 'json_migrated'").get().n === 1);
  raceCheck.close();

  const scopedFile = path.join(dir, "scoped.sqlite");
  const scoped = new ChatContext(scopedFile);
  scoped.record(turn({ taskId: "scoped-task", promptText: "原始提示", scope: "只允许当前分仓", status: "queued", delivered: false }));
  scoped.close();
  const scopedReloaded = new ChatContext(scopedFile);
  const scopedTurn = scopedReloaded.latest("p1", now);
  ok("queued 的原始提示与分仓约束完整落盘", scopedTurn?.promptText === "原始提示" && scopedTurn?.scope === "只允许当前分仓");
  scopedReloaded.close();

  const redelivery = new ChatContext(path.join(dir, "redelivery.sqlite"));
  redelivery.record(turn({
    taskId: "old-unsent", groupId: "old-group", status: "success", delivered: false,
    answer: "旧组已完成但未送达", completedAt: now - 300,
  }));
  redelivery.record(turn({
    taskId: "old-failed", groupId: "old-group", status: "failed", delivered: true,
    answer: "旧组失败", sessionId: "", completedAt: now - 200,
  }));
  redelivery.record(turn({
    taskId: "new-successor", groupId: "successor-group", status: "success", delivered: true,
    answer: "后续任务已完成", completedAt: now,
  }));
  const redeliveryCandidates = redelivery.resumableGroup("p1", now);
  ok("后续任务组不会抹掉旧组未送达答复", redeliveryCandidates.length === 1 && redeliveryCandidates[0].taskId === "old-unsent");
  ok("旧组其他失败任务不会随补发资格复活", redeliveryCandidates.every((item) => item.taskId !== "old-failed"));
  redelivery.close();

  const deepRedelivery = new ChatContext(path.join(dir, "deep-redelivery.sqlite"));
  for (let i = 0; i < 51; i++) {
    deepRedelivery.record(turn({
      taskId: `deep-${i}`, groupId: `deep-group-${i}`, text: `补发窗口 ${i}`,
      answer: i === 0 ? "第 51 条之前的未送达答复" : "已经送达",
      sessionId: `ses_deep_${i}`, status: "success", delivered: i !== 0,
      completedAt: now - (50 - i) * 1000,
    }));
  }
  const deepCandidates = deepRedelivery.resumableGroup("p1", now);
  ok("超过 50 条展示窗口仍保留有效期内的未送达答复", deepCandidates.length === 1 && deepCandidates[0].taskId === "deep-0", JSON.stringify(deepCandidates.map((item) => item.taskId)));
  deepRedelivery.close();

  const selfExcluded = new ChatContext(path.join(dir, "self-excluded.sqlite"));
  selfExcluded.record(turn({ taskId: "self-old", sessionId: "ses_self_old", completedAt: now - 100 }));
  selfExcluded.record(turn({ taskId: "self-current", status: "running", delivered: false, sessionId: "", answer: "", completedAt: now }));
  ok("续接查询排除当前 running 自己", selfExcluded.continuable("p1", fg, now, "self-current")?.sessionId === "ses_self_old");
  ok("不排除自己时不会误用 running 记录", selfExcluded.continuable("p1", fg, now) === null);
  selfExcluded.close();

  const queuedBarrier = new ChatContext(path.join(dir, "queued-barrier.sqlite"));
  queuedBarrier.record(turn({ taskId: "queued-old-success", sessionId: "ses_before_queue", completedAt: now - 200 }));
  queuedBarrier.record(turn({ taskId: "queued-current", status: "running", delivered: false, sessionId: "", answer: "", completedAt: now }));
  queuedBarrier.record(turn({ taskId: "queued-later", status: "queued", delivered: false, sessionId: "", answer: "", completedAt: now + 100 }));
  ok("后续 queued 不阻断当前任务续接最近成功会话", queuedBarrier.continuable("p1", fg, now + 100, "queued-current")?.sessionId === "ses_before_queue");
  queuedBarrier.close();

  const atomic = new ChatContext(path.join(dir, "atomic.sqlite"));
  atomic.record(turn({
    taskId: "atomic-old", groupId: "atomic-old-group", status: "interrupted", delivered: false,
    answer: "原中断答复", sessionId: "ses_atomic",
  }));
  const atomicSnapshot = atomic.resumableGroup("p1", now)[0];
  assert.ok(atomicSnapshot, "原子测试需先读到旧任务快照");
  const atomicSuccessor = (taskId) => turn({
    taskId, groupId: "atomic-new-group", text: "原子续办", answer: "", status: "queued", delivered: false,
    enqueuedAt: Date.now(),
  });
  atomic.accept([atomicSuccessor("atomic-new-1")], [atomicSnapshot]);
  let staleCode = "";
  try { atomic.accept([atomicSuccessor("atomic-new-2")], [atomicSnapshot]); } catch (e) { staleCode = e.code || ""; }
  ok("同一旧快照只能创建一个接替任务", staleCode === "RESUME_SUPERSEDE_CONFLICT", staleCode);
  ok("接替冲突会回滚第二个 successor", atomic.db.prepare("SELECT COUNT(*) n FROM chat_turns WHERE task_id LIKE 'atomic-new-%'").get().n === 1);
  atomic.record(turn({
    taskId: "atomic-version", groupId: "atomic-version-group", status: "interrupted", delivered: false,
    answer: "版本冲突", sessionId: "",
  }));
  const versionSnapshot = atomic.resumableGroup("p1", now)[0];
  assert.equal(versionSnapshot?.taskId, "atomic-version");
  atomic.saveSession("atomic-version", "ses_changed_after_snapshot");
  let versionCode = "";
  try { atomic.accept([atomicSuccessor("atomic-new-3")], [versionSnapshot]); } catch (e) { versionCode = e.code || ""; }
  ok("状态没变但版本过期也不能接替", versionCode === "RESUME_SUPERSEDE_CONFLICT", versionCode);
  ok("版本冲突同样不留下新任务", atomic.db.prepare("SELECT COUNT(*) n FROM chat_turns WHERE task_id = 'atomic-new-3'").get().n === 0);
  atomic.close();

  const lockFile = path.join(dir, "instance.sqlite");
  const locked = new ChatContext(lockFile, { exclusive: true });
  let lockCode = "";
  try { new ChatContext(lockFile, { exclusive: true }); } catch (e) { lockCode = e.code || ""; }
  ok("第二个进程不能同时持有同一任务库", lockCode === "BRIDGE_INSTANCE_LOCKED", lockCode);
  locked.close();
  const afterLock = new ChatContext(lockFile, { exclusive: true });
  afterLock.close();
  ok("正常关闭后实例锁可重新获取", true);

  const archive = new ChatContext(path.join(dir, "archive.sqlite"), { maxTurns: 4 });
  for (let i = 0; i < 6; i++) archive.record(turn({ groupId: `archive-${i}`, text: `请求 ${i}` }));
  ok("内存只加载配置的最近轮数", archive.turns.length === 4);
  ok("SQLite 不因内存窗口删除历史", archive.db.prepare("SELECT COUNT(*) n FROM chat_turns").get().n === 6);
  archive.close();
} finally {
  ctx?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
