// bot.mjs — 微信 ClawBot 桥接进程（常驻）
//
// 让任意应用接入微信 ClawBot，**不需要 OpenClaw**。三件事：
//   1) 播报出口：HTTP 桥收消息 → 落盘队列 → 在有可回复上下文时发给微信
//   2) 兼容钉钉：接住 dt_push 之类「钉钉自定义机器人 webhook」的 POST，转进同一队列
//      （已有钉钉推送的项目改一行配置就能改道微信，业务代码零改动）
//   3) 可选问答：微信里发关键词 → 无头起一个 CLI agent（默认 opencode run）→ 回复结果
//
// 为什么需要队列：ClawBot 走腾讯 iLink Bot API，**只能回复、不能主动推送**——
// 每条消息必须带 contextToken，且只在收到用户消息后 24 小时内有效。
// 所以定时任务的播报先落盘，等上下文可用时再 flush；用户下次发言时一次性补发。
//
// 路径全部可用环境变量覆盖（见 README「部署」）：
//   BRIDGE_ROOT    数据与日志根目录（默认：本文件上级目录）
//   BRIDGE_CONFIG  配置文件路径（默认：$BRIDGE_ROOT/config.json）
//   BRIDGE_STATE   微信登录凭证目录（默认：$BRIDGE_ROOT/state）
import { WeixinClient } from "wechat-channel";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { greetingRegExp, pickMode, pickRoutes, scopeInstruction } from "./intent.mjs";
import { parsePushPayload } from "./payload.mjs";
import { checkThrottle, neverThrottleRegExp } from "./throttle.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.BRIDGE_ROOT || path.resolve(HERE, "..");
const CONFIG_PATH = process.env.BRIDGE_CONFIG || path.join(ROOT, "config.json");
const STATE_DIR = process.env.BRIDGE_STATE || path.join(ROOT, "state");

const PENDING = path.join(ROOT, "data", "outbox", "pending");
const SENT = path.join(ROOT, "data", "outbox", "sent");
const PEER_FILE = path.join(ROOT, "data", "peer.json");
const BUSY_FILE = path.join(ROOT, "data", "current_job.txt");
const LOG_FILE = path.join(ROOT, "logs", "bridge.log");

for (const d of [PENDING, SENT, path.dirname(LOG_FILE), STATE_DIR]) fs.mkdirSync(d, { recursive: true });

// 队列文件名 / created_at 的时间戳。
//
// 必须和 client/push.py 用**同一套格式和同一个时区**：两个写入方共用 pending/ 这一个目录，
// 而 flush 是按文件名字典序取前 N 条的。旧实现在 HTTP 入队这条路上用 UTC + 紧凑格式
// （`20261203084929-*.json`），push.py 用本地时间 + 短横格式（`20261203-221743-*.json`）——
// 短横 `-`(0x2D) 小于数字(0x30)，所以紧凑格式的文件**永远**排在短横格式后面，
// 与实际时间无关，队列顺序是错的。统一成 push.py 那套。
function localStamp(d = new Date()) {
  // sv-SE 的本地化结果恰好是 "YYYY-MM-DD HH:MM:SS"（零填充、24 小时制），
  // 比手动拼 getFullYear/getMonth… 少一处出错的地方。
  const s = d.toLocaleString("sv-SE", { hour12: false });
  const digits = s.replace(/[^0-9]/g, "").slice(0, 14);
  return { text: s, dashed: `${digits.slice(0, 8)}-${digits.slice(8, 14)}` };
}

let CFG = {};
try {
  CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
} catch (e) {
  console.error(`[bridge] 配置读取失败（${CONFIG_PATH}）：${e.message}`);
  console.error("[bridge] 复制 config.example.json 为 config.json 后重试。仅播报模式也必须要有配置文件。");
  process.exit(1);
}

const HOST = CFG.host || "127.0.0.1";
const PORT = Number(CFG.port || 8787);
const FLUSH_INTERVAL = (CFG.flush_interval_sec || 60) * 1000;
const FLUSH_BATCH = CFG.flush_batch || 6;

// 附件（file 字段）允许的本地根目录：/push 只监听 127.0.0.1，但接口毕竟接受文件路径，
// 不设白名单就等于「本地任意文件外发」。**默认关闭**：不配 media_roots（或空数组）时
// MEDIA_ROOTS 为空，一切带 file 的入队直接 400 拒绝 —— 公开仓不该默认放行某一台机器的
// 路径（2026-12-16 前默认值是 /root/projects/，那是本机部署路径，克隆过去就错了）。
// 要发附件就在 config.json 里显式配 media_roots（见 config.example.json）。
const MEDIA_ROOTS = (Array.isArray(CFG.media_roots) ? CFG.media_roots : [])
  .filter((r) => String(r || "").trim())
  .map((r) => path.resolve(String(r)));
const MEDIA_MAX_BYTES = (CFG.media_max_mb || 20) * 1024 * 1024;

// 附件预检：路径在白名单内 + 是普通文件 + 不超限。返回 {ok, abs, err}。
// enqueue 和 flush 各查一次（flush 时文件可能已被轮转/删除，届时跳过附件但正文照发）。
function validateMedia(file) {
  const abs = path.resolve(String(file || ""));
  if (!path.isAbsolute(abs)) return { ok: false, abs, err: "not absolute path" };
  if (!MEDIA_ROOTS.length) {
    return { ok: false, abs, err: "附件未启用：未配置 media_roots（配了才允许发附件）" };
  }
  if (!MEDIA_ROOTS.some((r) => abs === r || abs.startsWith(r + path.sep))) {
    return { ok: false, abs, err: `outside media_roots (${MEDIA_ROOTS.join(",")})` };
  }
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    return { ok: false, abs, err: `stat: ${e.code || e.message}` };
  }
  if (!st.isFile()) return { ok: false, abs, err: "not a regular file" };
  if (st.size > MEDIA_MAX_BYTES) return { ok: false, abs, err: `too large (${st.size} > ${MEDIA_MAX_BYTES})` };
  return { ok: true, abs, err: "" };
}
const CHUNK = CFG.chunk_size || 1800;
const ROUTES = Array.isArray(CFG.routes) ? CFG.routes : [];
// 兜底路由：没命中任何关键词的消息交给它，**绝不拒答**。
// 不配 fallback 时才会回 unrouted_reply（纯播报部署可以这么用）。
const FALLBACK =
  CFG.fallback && CFG.fallback.repo && CFG.fallback.agent ? CFG.fallback : null;
const AGENT_BIN = CFG.agent_bin || "opencode";
const CHAT_TIMEOUT = CFG.chat_timeout || 900;
// 可用内存低于此值只在回复里加一句「会偏慢」的提示，**不再拒绝回答**
// （本机 1.6GB 物理 + 4GB swap，常态可用就只有 300~500MB，350MB 的旧阈值几乎必然误拦）
const MIN_MEM_KB = CFG.min_mem_kb || 120000;
const LOCK_FILE = CFG.lock_file || path.join(ROOT, "data", "job.lock");
// 并发槽（用户裁定 2026-12-04「先按 3 路，预警之后再调小」）：
// lock_slots > 1 时 lock_file 语义变为**槽文件目录**（locks/slot-N.lock），
// 与 cron 跑批侧（scheduler lib.sh 的 acquire_lock）共用同一套槽文件才是真互斥。
// 问答走槽意味着：跑批占 2 路时第 3 路还能答问题，不再被 69 分钟的 RSI 堵死。
// lock_slots=1/缺省 = 旧单文件锁路径，其他部署零影响。
const LOCK_SLOTS = Math.max(1, Number(CFG.lock_slots) || 1);
const SLOT_DIR = LOCK_SLOTS > 1 ? LOCK_FILE : null;
if (SLOT_DIR) {
  let st = null;
  try { st = fs.statSync(SLOT_DIR); } catch {}
  if (st && !st.isDirectory()) {
    console.error(
      `[bridge] lock_slots=${LOCK_SLOTS} 时 lock_file 必须指向槽目录（如 data/locks），当前是文件：${SLOT_DIR}。` +
        `改配置，或删掉 lock_slots 走单文件锁。`,
    );
    process.exit(1);
  }
  fs.mkdirSync(SLOT_DIR, { recursive: true });
}

// 播报节流（bridge/throttle.mjs，带回归测试）。默认 0 = 关闭 —— 公开仓不默认
// 改变别人的投递行为，本机部署在 channel/config.json 里开 throttle_sec。
// 豁免正则写坏不致命：退回默认豁免表，进程照常起。
const THROTTLE_MS = (CFG.throttle_sec ?? 0) * 1000;
let THROTTLE_NEVER;
try {
  THROTTLE_NEVER = neverThrottleRegExp(CFG.throttle_never);
} catch (e) {
  console.error(`[bridge] config.throttle_never 编译失败（${e.message}），改用默认豁免表`);
  THROTTLE_NEVER = neverThrottleRegExp();
}
const throttleSeen = new Map(); // fingerprint -> { at, suppressed }
let throttledTotal = 0;

// ------------------------------------------------------------------ 日志
function log(...args) {
  const line = `[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}

// ------------------------------------------------------------------ 客户端
const client = new WeixinClient({
  stateDir: STATE_DIR,
  log: (m) => log("[wechannel]", m),
  errorLog: (m) => log("[wechannel][err]", m),
});

let ACCOUNT = null;  // 当前登录账户 id
let PEER = null;     // 最近可回复的对端（发消息给你的那个微信）

function loadPeer() {
  try {
    PEER = JSON.parse(fs.readFileSync(PEER_FILE, "utf-8")).peer || null;
  } catch {
    PEER = null;
  }
}

function savePeer(peer, accountId) {
  PEER = peer;
  try {
    fs.writeFileSync(PEER_FILE, JSON.stringify({ peer, accountId, at: new Date().toISOString() }, null, 2));
  } catch (e) {
    log("savePeer 失败", String(e));
  }
}

// ------------------------------------------------------------------ 发送
function chunkText(s) {
  const out = [];
  let rest = String(s || "");
  while (rest.length > CHUNK) {
    let cut = rest.lastIndexOf("\n", CHUNK);
    if (cut < Math.floor(CHUNK / 4)) cut = CHUNK;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest);
  return out.length ? out : ["(空)"];
}

async function canReply() {
  if (!ACCOUNT) return { ok: false, reason: "no_account" };
  if (!PEER) return { ok: false, reason: "missing_context" };
  // 发送端已连续失败 → 先退避。本地 getReplyCapability 查不出这类故障（它仍报可回复），
  // 不退避就是拿着同一个坏上下文每分钟撞一次服务器，日志刷满且通道不会自己恢复。
  if (sendDegraded()) {
    return {
      ok: false,
      reason: `send_degraded:${lastSendError.slice(0, 80)}`,
      degraded: true,
      retryInSec: Math.max(0, Math.round((FAIL_COOLDOWN_MS - (Date.now() - lastSendFailAt)) / 1000)),
    };
  }
  try {
    const cap = await client.getReplyCapability(ACCOUNT, PEER);
    return cap.canReply ? { ok: true } : { ok: false, reason: cap.reason };
  } catch (e) {
    return { ok: false, reason: `err:${e.message}` };
  }
}

async function sendRaw(text) {
  if (!ACCOUNT || !PEER) return false;
  for (const part of chunkText(text)) {
    let r;
    try {
      r = await client.sendText(ACCOUNT, PEER, part);
    } catch (e) {
      noteSendFail(String(e?.message || e));
      return false;
    }
    if (!r || r.success === false) {
      noteSendFail(JSON.stringify(r));
      return false;
    }
    sendFailStreak = 0;
    lastSendOkAt = Date.now();
    skipLog.clear(); // 通道恢复了，下次故障要立刻记日志，别被冷却吞掉
    await new Promise((res) => setTimeout(res, CFG.send_interval_ms || 600));
  }
  return true;
}

// 附件发送：wechat-channel 的 sendMedia（读文件 → AES → CDN 上传 → 发消息引用）。
// 返回值三态，flush 按此决策：
//   true  = 已发出（含通道健康度复位）
//   false = 通道故障（noteSendFail 已记账）→ 整批暂停重试，消息留在 pending
//   null  = 本地预检不过（文件没了/超限/出白名单）→ 跳过附件、正文照发，别让
//           一条坏附件把后面排队的简讯全卡死（毒丸保护）
async function sendMediaFile(absPath) {
  if (!ACCOUNT || !PEER) return false;
  const v = validateMedia(absPath);
  if (!v.ok) {
    log(`附件预检失败，跳过：${absPath}（${v.err}）`);
    return null;
  }
  let r;
  try {
    r = await client.sendMedia(ACCOUNT, PEER, v.abs, { text: "" });
  } catch (e) {
    noteSendFail(String(e?.message || e));
    return false;
  }
  if (!r || r.success === false) {
    noteSendFail(JSON.stringify(r));
    return false;
  }
  sendFailStreak = 0;
  lastSendOkAt = Date.now();
  skipLog.clear();
  log(`附件已发 ${v.abs}`);
  await new Promise((res) => setTimeout(res, CFG.send_interval_ms || 600));
  return true;
}

// 发送健康度：连续失败就退避，别拿着同一个坏上下文每分钟去撞服务器。
// 2026-12-03 实测：并发 flush 把同一条消息发了两遍之后，服务端连续 27 次回
// "prepare failed"（本地 getReplyCapability 仍说能回），桥却一直重试，日志刷满、
// 通道也没自己恢复 —— 最后是用户重新发了一条消息才复位。
const FAIL_THRESHOLD = CFG.send_fail_threshold || 3;
const FAIL_COOLDOWN_MS = (CFG.send_fail_cooldown_sec || 600) * 1000;
let sendFailStreak = 0;
let lastSendError = "";
let lastSendFailAt = 0;
let lastSendOkAt = 0;

function noteSendFail(err) {
  sendFailStreak++;
  lastSendError = err;
  lastSendFailAt = Date.now();
  log(`sendText 失败（连续第 ${sendFailStreak} 次）：${err}`);
  if (sendFailStreak === FAIL_THRESHOLD) {
    log(
      `发送已连续失败 ${sendFailStreak} 次，退避 ${Math.round(FAIL_COOLDOWN_MS / 60000)} 分钟不再重试。` +
        `这种失败本地查不出来（getReplyCapability 仍报可回复），通常要**让用户给机器人发一条消息**重新拿上下文。`,
    );
  }
}

function sendDegraded() {
  return sendFailStreak >= FAIL_THRESHOLD && Date.now() - lastSendFailAt < FAIL_COOLDOWN_MS;
}

// 「上次真发出去是什么时候」是判断播报是否静默失败的唯一硬指标：
// getReplyCapability 说「可回复」、但实际一直 prepare failed 的情况真发生过。
// 进程内没记录（刚重启）就退回看 sent/ 里最新那份的 mtime，别把证据丢了。
function lastSendOkMs() {
  if (lastSendOkAt) return lastSendOkAt;
  try {
    const newest = fs.readdirSync(SENT).filter((f) => f.endsWith(".json")).sort().pop();
    if (newest) return fs.statSync(path.join(SENT, newest)).mtimeMs;
  } catch {}
  return 0;
}

// 用户发来消息 = 拿到新上下文，立刻解除退避（这是唯一的恢复手段）
function resetSendHealth() {
  if (sendFailStreak) log(`收到用户消息，解除发送退避（此前连续失败 ${sendFailStreak} 次）`);
  sendFailStreak = 0;
  lastSendError = "";
}

// 同一条「发不出去」的原因只在首次和之后每 10 分钟各记一次。
// flush 每分钟跑一遍，通道断 3 小时就是 180 行一模一样的日志 —— 2026-12-03 那次
// 播报静默失败之所以拖了 3 小时才发现，部分原因就是真信号被重复行淹了。
const SKIP_LOG_INTERVAL_MS = 10 * 60 * 1000;
const skipLog = new Map(); // reason -> { first, last }
function logSkip(msg, key) {
  const now = Date.now();
  const rec = skipLog.get(key) || { first: now, last: 0 };
  if (rec.last && now - rec.last < SKIP_LOG_INTERVAL_MS) return;
  const mins = Math.round((now - rec.first) / 60000);
  skipLog.set(key, { first: rec.first, last: now });
  log(rec.last ? `${msg}（同一原因已持续 ${mins} 分钟，10 分钟内不再重复）` : msg);
}

// ------------------------------------------------------------------ 队列 flush
// flush 互斥：入队后 POST 触发一次 flush、/notify 触发一次、60s 定时器再来一次 ——
// 并发进入时各自 readdir 到同一批文件，同一条消息**发两遍**，后到的 rename 还会 ENOENT
// （2026-12-03 首次踩到，2026-12-04 复现并修复）。进行中就别再进第二个。
let flushing = false;
async function flushQueue(reason) {
  if (flushing) return { sent: 0, reason: "flush-in-progress" };
  flushing = true;
  try {
    const cap = await canReply();
    const files = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).sort();
    if (!cap.ok) {
      if (files.length) logSkip(`flush 跳过（${cap.reason}），积压 ${files.length} 条`, cap.reason);
      return { sent: 0, reason: cap.reason };
    }
    let sent = 0;
    for (const f of files.slice(0, FLUSH_BATCH)) {
      const fp = path.join(PENDING, f);
      let doc;
      try {
        doc = JSON.parse(fs.readFileSync(fp, "utf-8"));
      } catch {
        fs.renameSync(fp, path.join(SENT, f)); // 坏文件直接归档，别卡住队列
        continue;
      }
      const body = `${doc.title ? `【${doc.title}】\n` : ""}${doc.text}`;
      // 附件先发、正文后发：附件失败 → break 整批留在 pending 重试（重试只会重发附件，
      // 不会先漏一遍正文再重来）。本地预检不过（附件没了）→ 跳过附件只发正文，别卡队列。
      if (doc.file) {
        const m = await sendMediaFile(doc.file);
        if (m === false) break;
      }
      if (!(await sendRaw(body))) break;
      try {
        fs.renameSync(fp, path.join(SENT, f));
      } catch (e) {
        // 源文件没了 = 已被并发路径发走归档（互斥下不应发生，兜底）：
        // 记一笔继续，别让一条异常卡死整批积压
        log(`flush rename 失败 ${f}：${e.code || e.message}`);
        continue;
      }
      sent++;
      log(`flush 已发 ${f}（${doc.source || "-"}）`);
    }
    if (sent) log(`flush 完成 ${sent} 条（触发：${reason}）`);
    return { sent };
  } finally {
    flushing = false;
  }
}

// ------------------------------------------------------------------ agent 问答（可选）
function memAvailableKB() {
  try {
    const m = fs.readFileSync("/proc/meminfo", "utf-8").match(/MemAvailable:\s+(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  } catch {
    return 0;
  }
}

const GREETING = greetingRegExp(CFG.greeting_pattern);

let busy = 0;
// 问答并发：一条消息命中多路由（「甲醇和玻璃」）或多条提问排队时，
// 最多同时跑几路 agent 会话。默认 = 并发槽数（每路各占一个槽，与 cron 跑批
// 互相可见）；chat_concurrency 可单独压小。2026-12-04 之前是全局串行时代的
// 一次一条 —— 3 路槽上线后没有理由让一条消息里的两仓还先后等。
const CHAT_CONCURRENCY = Math.max(1, Number(CFG.chat_concurrency) || LOCK_SLOTS);
// 问答队列：兜底会接住所有消息，所以并发提问是常态 —— 排队处理，而不是回「稍后再问」
const chatQueue = [];
// 「不支持语音/表情」这句提示的最近一次发出时刻：10 分钟内不重复，
// 免得用户连发表情，提示本身变成新的刷屏
let lastNontextAckAt = 0;

// 「问答」与「跑批」是两件事，必须分开：
// 研判类 agent 的系统提示词本身就是日度 SOP，给它 --auto + 全权限后，一句随口的提问
// 就可能让它真去跑整套流程并写台账（2026-12-03 实测：一句「hi」触发 ledger.py 重写了
// 49 行的结算字段）。所以默认走问答模式，只有用户明确说要跑，才允许跑批。
//
// 判定逻辑在 bridge/intent.mjs 的 pickMode() —— 单独成模块是为了可测（`npm test`），
// 因为它决定会不会有人在你不知情时拉起一次几十分钟的完整 SOP。
// 自定义说法：config.json 里设 `run_pattern`（正则源串，大小写不敏感）。

const CHAT_SUFFIX =
  CFG.chat_suffix ||
  `【本次是即时问答，不是日度跑批 —— 严格遵守】
- 直接回答问题，依据是仓库里**已有的产出**（当日/最近的卡、研判、台账、日志、缓存）
  加上必要的轻量只读查询
- 禁止执行 SOP 全流程；禁止重跑 run.py / run_daily.py / pipeline / 结算 / 进化 / 评估
- 禁止派遣子 agent 去跑长任务
- **禁止写任何文件**：台账、账本、ledger、registry、judgment、卡片、缓存、报告一律只读
- 禁止 git commit / git push
- 若这个问题必须靠跑批才能给准确答案：先明说「需要跑批才准，该跑哪一步」，
  再基于现有数据给出你能给的最好回答，并标注数据时点，**不要擅自开跑**
- 中文；结论给人话 + 裸数字；数据缺失或过期显式披露时点；不要编造；800 字以内
`;

const RUN_SUFFIX =
  CFG.run_suffix ||
  `【用户明确要求执行完整跑批】
- 按本仓 SOP 完整执行，产出写到仓库既有位置
- 仍然**不要 git commit / git push**（归档由外层调度器统一负责）
- 完成后回复：结论 + 关键数字 + 产出文件路径 + 任何降级/FAIL/争议披露
- 中文；800 字以内，不要贴长表格或大段日志
`;

const FALLBACK_SUFFIX =
  CFG.fallback_suffix ||
  "要求：中文；结论给人话 + 裸数字；你实际做了什么动作（改了哪个文件、跑了什么命令、提交了什么）要交代清楚；查不到或跑失败照实说并给出试过的路径，不要编造；默认 800 字以内（微信聊天，别贴长表格/代码块）。\n";

function runAgent(route, userText, mode = "chat", scope = null) {
  return new Promise((resolve) => {
    const promptFile = path.join("/tmp", `clawbot-prompt-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.md`);
    // 兜底助手不受「问答/跑批」区分约束（用户裁定：兜底全权限、啥也不禁）；
    // 业务路由默认问答模式，只有命中 run_pattern 才走跑批模式
    const suffix =
      route.prompt_suffix ||
      (route === FALLBACK
        ? FALLBACK_SUFFIX
        : mode === "run"
          ? RUN_SUFFIX
          : CHAT_SUFFIX);
    const timeout =
      (mode === "run" ? route.run_timeout || CFG.run_timeout : route.chat_timeout) ||
      (mode === "run" ? 2700 : CHAT_TIMEOUT);
    const model = route.model || CFG.model;
    // scope：多路由扇出时的分仓说明（intent.mjs scopeInstruction，带测试）。
    // 放在用户消息**前面**——它是「答什么/不答什么」的先决约束，比消息本身优先。
    const scopeBlock = scope ? `${scope}\n\n` : "";
    fs.writeFileSync(
      promptFile,
      (CFG.prompt_prefix || "用户在即时通讯里问：\n\n") + scopeBlock + userText + "\n\n" + suffix,
    );
    const title = mode === "run" ? `${route.label || "chat"}·跑批` : route.label || "chat";
    const inner =
      `cd ${JSON.stringify(route.repo)} && timeout ${timeout} ${AGENT_BIN} run ` +
      `--agent ${route.agent} --auto --archived --standalone ` +
      (model ? `--model ${model} ` : "") +
      `--title ${JSON.stringify(title)} "$(cat ${promptFile})"`;
    // 等槽默认 10 分钟：3 路槽全占时排队等一个空位，比直接失败更符合「不拒答」。
    // 槽制走 bridge/slot-run.sh（与 cron 跑批共用 locks/slot-N.lock）；
    // 单锁制保留旧 flock 路径（lock_slots=1 或未配置的部署）。
    const child =
      SLOT_DIR
        ? spawn(
            "/bin/bash",
            [
              path.join(HERE, "slot-run.sh"),
              String(LOCK_SLOTS),
              SLOT_DIR,
              String(CFG.lock_wait_sec || 600),
              String(title),
              inner,
            ],
            { env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
          )
        : spawn(
            "flock",
            ["-w", String(CFG.lock_wait_sec || 600), LOCK_FILE, "/bin/bash", "-c", inner],
            { env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
          );
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("close", (code) => {
      try { fs.unlinkSync(promptFile); } catch {}
      resolve({ code, out });
    });
    child.on("error", (e) => {
      try { fs.unlinkSync(promptFile); } catch {}
      resolve({ code: -1, out: String(e.message || e) });
    });
  });
}

async function handleCommand(text) {
  const t = String(text || "").trim();

  if (GREETING.test(t)) {
    const pend = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).length;
    const hhmm = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    return (
      (CFG.greeting_ack ||
        `收到（${hhmm}），播报上下文已刷新，接下来 24 小时内的定时播报都能发给你。`) +
      (pend ? `\n当前还有 ${pend} 条待补发，正在发。` : "")
    );
  }

  if (/^(状态|status|队列)$/i.test(t)) {
    const pend = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).length;
    const sentN = fs.readdirSync(SENT).filter((f) => f.endsWith(".json")).length;
    const holders = lockHolders();
    const cap = await canReply();
    const okMs = lastSendOkMs();
    const lastOk = okMs
      ? localStamp(new Date(okMs)).text
      : "还没成功发过任何一条";
    return (
      `桥接状态\n账户：${ACCOUNT || "未登录"}\n回复上下文：${cap.ok ? "可用" : cap.reason}\n` +
      `播报队列：待发 ${pend} / 已发 ${sentN}\n上次成功发送：${lastOk}` +
      `${cap.degraded ? `\n⚠ 发送退避中（连续失败 ${sendFailStreak} 次），约 ${cap.retryInSec}s 后重试` : ""}\n` +
      `跑批槽：${holders.length ? holders.join("；") : "空闲"}（共 ${LOCK_SLOTS} 路）\n可用内存：${Math.round(memAvailableKB() / 1024)} MB`
    );
  }

  if (/^(帮助|help|菜单)$/i.test(t)) {
    const lines = [CFG.help_header || "可用指令：", "· 状态 —— 账户/上下文/队列/锁/内存"];
    for (const r of ROUTES) {
      lines.push(`· ${(r.match || []).join("/")} —— ${r.label || r.agent}（例：「${(r.match || [])[0]} ${CFG.help_example_suffix || "现在怎么看"}」）`);
    }
    if (!ROUTES.length) lines.push("（未配置问答路由，本桥只做播报）");
    if (FALLBACK) {
      lines.push(
        `· 其他任何问题 —— ${FALLBACK.label || FALLBACK.agent}（服务器状态、查日志、跑命令、通用问答都能接，不会拒答）`,
      );
    }
    if (ROUTES.length) {
      lines.push(
        "\n说明：问品种问题默认走**问答**——只读当天/最近的产出作答，不改台账、不跑 SOP，1~3 分钟；" +
          "要跑完整日度流程请明说，例如「FG 重跑一遍夜盘」「MA 出一下今天的卡」。",
      );
    }
    lines.push("\n提示：微信 ClawBot 只能回复不能主动推，每天给机器人发一条消息（比如「早」）当天播报才发得出去。");
    return lines.join("\n");
  }

  return null;
}

// ------------------------------------------------------------------ 消息入口
client.on("message", async (msg) => {
  if (!msg) return;
  // 上下文刷新必须放在 msg.text 判断**之前**（2026-12-04 设计修正）：
  // 旧版第一行 `if (!msg || !msg.text) return;` 意味着一条语音/表情不但零回复，
  // 还不触发 savePeer / 退避解除 / 积压补发 —— 哪天「保活消息」发的是语音，
  // 当天全部播报就跟着陪葬，且没有任何提示。非文本消息照样携带新的 contextToken。
  if (msg.from) savePeer(msg.from, msg.accountId);
  if (msg.accountId) ACCOUNT = msg.accountId;
  const isText = Boolean(msg.text);

  if (isText) {
    log(`收到消息 from=${msg.from}: ${String(msg.text).slice(0, 80)}`);
  } else {
    log(
      `收到非文本消息 from=${msg.from}（type=${String(msg.type || msg.msgType || "?")}）：` +
        "上下文已刷新；本桥只支持文字",
    );
  }

  // 用户来消息（哪怕读不了内容）= 拿到新的 contextToken，这是发送端故障**唯一的恢复手段**，
  // 所以必须在 flush 之前解除退避（否则积压的播报还要再等一个冷却周期）。
  resetSendHealth();

  // 收到消息 = 上下文刷新，先把积压的定时播报补发出去
  flushQueue(isText ? "收到用户消息" : "收到非文本消息").catch((e) => log("flush 异常", String(e)));

  if (!isText) {
    if (Date.now() - lastNontextAckAt > 10 * 60 * 1000) {
      lastNontextAckAt = Date.now();
      await sendRaw(
        CFG.nontext_reply ||
          "收到——语音/表情我读不了，只支持文字消息。发「帮助」看可用指令与关键词。",
      );
    }
    return;
  }

  const cmd = await handleCommand(msg.text);
  if (cmd) {
    await sendRaw(cmd);
    return;
  }

  // 多品种一句话 → 命中几条路由就跑几条（intent.mjs pickRoutes，带回归测试）。
  // 2026-12-16 用户裁定：给用户的话里**不体现是哪个 agent 在答**（兜底/玻璃/甲醇）。
  // 路由标签只进日志（`路由 → …` / `回复 …`）与槽登记，排查时看日志即可。
  const routes = pickRoutes(msg.text, ROUTES, FALLBACK);
  if (!routes.length) {
    // 只有「既没命中关键词、又没配 fallback」才会走到这里。
    // 配了 fallback 就永远有兜底，不会拒答。
    log("无路由且未配置 fallback，回退提示");
    await sendRaw(
      CFG.unrouted_reply ||
        "本桥未配置兜底助手，没认出该交给谁处理。发「帮助」看可用关键词与指令。",
    );
    return;
  }
  // 排队，不拒答：内存不足、锁被占用都只是「会慢」，不构成拒绝回答的理由
  const isFallback = routes.length === 1 && routes[0] === FALLBACK;
  // 默认问答模式；只有用户明确说要跑（命中 run_pattern）才拉起完整跑批
  const mode = pickMode(msg.text, { isFallback, runPattern: CFG.run_pattern });
  const wantsRun = mode === "run";
  const multi = routes.length > 1;
  for (const route of routes) {
    // 多路由扇出：每个 agent 只答自己那仓（scopeInstruction 见 intent.mjs）——
    // 实测各仓 agent 的工具腿都能查全市场行情，不限定就会两边都答双仓，
    // 用户收到一半重复内容
    const scope = multi
      ? scopeInstruction(
          route.label || route.agent,
          routes.filter((r) => r !== route).map((r) => r.label || r.agent),
        )
      : null;
    chatQueue.push({ route, text: String(msg.text), mode, scope });
  }
  const pos = chatQueue.length;
  const mem = memAvailableKB();
  const holders = lockHolders();
  const notes = [];
  if (pos > 1) notes.push(`前面还有 ${pos - 1} 条在处理`);
  if (mem < MIN_MEM_KB) notes.push(`本机可用内存只剩 ${Math.round(mem / 1024)}MB，会偏慢`);
  if (holders.length) notes.push(`跑批槽被占：${holders.join("、")}，要排队等空槽`);
  const names = routes.map((r) => r.label || r.agent).join(" + ");
  const what = isFallback
    ? "处理中"
    : wantsRun
      ? "完整跑批中（按 SOP 执行、会写仓库产出，约 10~30 分钟）"
      : "问答中（只读现有产出，不跑批不改台账，通常 1~3 分钟）";
  const parallel = multi && CHAT_CONCURRENCY > 1;
  log(`路由 → ${names}（${mode}${multi ? " ×" + routes.length : ""}）：${String(msg.text).slice(0, 60)}`);
  await sendRaw(
    `收到，${what}${multi ? `，${parallel ? `${routes.length} 路并行处理` : `${routes.length} 路排队串行`}` : ""}，跑完${multi ? "分几条" : "直接"}回你。` +
      (notes.length ? `\n（${notes.join("；")}）` : "") +
      (!isFallback && !wantsRun ? "\n需要完整跑批请明说，例如「FG 重跑一遍夜盘」。" : ""),
  );
  pumpChat().catch((e) => log("pumpChat 异常", String(e)));
});

// 当前持有跑批槽的任务名列表（空 = 空闲）。
// 槽制：读 locks/slot-*.txt 的首词；单锁制：读 current_job.txt。
function lockHolders() {
  const out = [];
  if (SLOT_DIR) {
    try {
      for (const f of fs.readdirSync(SLOT_DIR).filter((x) => /^slot-\d+\.txt$/.test(x)).sort()) {
        const first = (fs.readFileSync(path.join(SLOT_DIR, f), "utf-8").trim().split(/\r?\n/)[0] || "").trim();
        if (first) out.push(first.split(/\s+/)[0]);
      }
    } catch {}
  } else {
    try {
      const t = fs.readFileSync(BUSY_FILE, "utf-8").trim().split(/\s+/)[0];
      if (t) out.push(t);
    } catch {}
  }
  return out;
}

// 问答队列泵：并发窗口内（CHAT_CONCURRENCY）能跑就跑，跑完一个补一个。
// 每路回复自带路由标签（【FG 玻璃】…），并行时交错的回复用户也分得清是谁说的。
async function pumpChat() {
  while (busy < CHAT_CONCURRENCY && chatQueue.length) {
    const item = chatQueue.shift();
    busy++;
    handleChat(item)
      .catch((e) => log("pumpChat 异常", String(e)))
      .finally(() => {
        busy--;
        flushQueue("问答结束").catch(() => {});
        pumpChat().catch((e) => log("pumpChat 异常", String(e)));
      });
  }
}

async function handleChat(item) {
  const { route, text, scope } = item;
  const t0 = Date.now();
  try {
    const { code, out } = await runAgent(route, text, item.mode, scope);
    const secs = Math.round((Date.now() - t0) / 1000);
    const body = (out || "").trim();
    const tag = route.label || route.agent;
    // 标签只进日志：给用户的话里不体现是哪个 agent 在答（2026-12-16 用户裁定）。
    // 成功回复原本没有日志行 —— 摘掉标签后必须补一行，否则出问题无从复盘。
    log(`回复 ${tag}（${item.mode}，退出码 ${code}，用时 ${secs}s）：${body.slice(0, 200).replace(/\s+/g, " ")}`);
    if (code === 124) {
      await sendRaw(`超时被杀（用时 ${secs}s）。问题可以拆小一点再问，或发「状态」看本机负载。`);
    } else if (code !== 0) {
      await sendRaw(`执行失败（退出码 ${code}，用时 ${secs}s）。输出末段：\n${body.slice(-1200) || "(无输出)"}`);
    } else {
      await sendRaw(body.slice(-(CFG.reply_tail || 3000)) || "(无输出)");
    }
  } catch (e) {
    log(`处理异常 ${route.label || route.agent}：${String(e?.message || e)}`);
    await sendRaw(`处理异常：${String(e?.message || e)}`);
  }
}

client.on("error", (err, accountId) => log("client error", accountId || "", String(err?.message || err)));
client.on("session_status", (s) => log("session_status", JSON.stringify(s)));

// ------------------------------------------------------------------ HTTP 桥
const server = http.createServer((req, res) => {
  const send = (obj, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };

  if (req.method === "GET" && req.url === "/health") {
    return send({
      ok: true,
      account: ACCOUNT,
      peer: PEER,
      pending: fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).length,
      routes: ROUTES.map((r) => r.label || r.agent),
      fallback: FALLBACK ? FALLBACK.label || FALLBACK.agent : null,
      mem_available_mb: Math.round(memAvailableKB() / 1024),
      // 发送端健康度：`degraded=true` 意味着桥在退避、播报发不出去，
      // 而 getReplyCapability 仍会报「可回复」—— 只有这里看得出真相。
      send: {
        degraded: sendDegraded(),
        fail_streak: sendFailStreak,
        last_error: lastSendError.slice(0, 160),
        last_ok_at: lastSendOkMs() ? new Date(lastSendOkMs()).toISOString() : null,
        retry_in_sec: sendDegraded()
          ? Math.max(0, Math.round((FAIL_COOLDOWN_MS - (Date.now() - lastSendFailAt)) / 1000))
          : 0,
      },
      // 节流状态：cooldown_sec=0 即关闭；suppressed_total 是本次进程启动以来
      // 有意压掉的重复播报条数（节流是否在干活，只有这里看得出累计值）
      throttle: {
        cooldown_sec: Math.round(THROTTLE_MS / 1000),
        suppressed_total: throttledTotal,
      },
    });
  }

  // 队列写入方（client/push.py）落盘后敲这里，立刻 flush，不用等定时器
  if (req.url === "/notify") {
    flushQueue("notify").catch((e) => log("flush 异常", String(e)));
    return send({ errcode: 0, errmsg: "notified" });
  }

  if (req.method !== "POST") return send({ errcode: 0, errmsg: "ok" });

  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    // 报文解析在 bridge/payload.mjs（带回归测试）—— 曾经在这里用 `doc.text || ""` 取值，
    // 钉钉 text 报文的 doc.text 是对象，String() 之后就成了字面量 "[object Object]"
    // 一路发到微信上，而接口仍回 errcode:0，调用方以为成功了。
    const { title, text, source, file, rejected } = parsePushPayload(
      raw,
      req.url === "/dingtalk" ? "dingtalk-shim" : "http",
    );

    if (rejected) {
      // 明确报错，不要回 errcode:0 假装成功 —— 静默的数据损坏比失败难查得多。
      // dt_push.py 一类调用方会检查 errcode 并把 errmsg 打到 stderr，这样才看得见。
      log(`入队被拒（${req.url}）：${rejected}`);
      return send({ errcode: 400, errmsg: rejected }, 400);
    }

    // 附件白名单（见 validateMedia）：不在白名单/文件不存在/超限 → 拒绝入队，如实回 400
    let mediaAbs = "";
    if (file) {
      const v = validateMedia(file);
      if (!v.ok) {
        log(`附件被拒（${req.url}）：${file}（${v.err}）`);
        return send({ errcode: 400, errmsg: `file rejected: ${v.err}` }, 400);
      }
      mediaAbs = v.abs;
    }

    // 播报节流（bridge/throttle.mjs）：同一指纹在冷却窗内只入队一条。
    // 注意 errcode 仍是 0 —— 这不是失败，是**有意的丢弃**，且在响应里如实标注
    // throttled:true，调用方想知道就能知道。真正的失败（上面的 rejected）永远是 400。
    const th = checkThrottle(title, text, throttleSeen, {
      cooldownMs: THROTTLE_MS,
      never: THROTTLE_NEVER,
    });
    if (th.throttled) {
      throttledTotal++;
      log(
        `节流 ${source}：指纹（${th.fingerprint.slice(0, 50)}…）冷却窗内重复，本条不入队` +
          `（窗口内已压掉 ${th.suppressed} 条，累计 ${throttledTotal} 条）`,
      );
      return send({
        errcode: 0,
        errmsg: "throttled",
        throttled: true,
        suppressed_in_window: th.suppressed,
        retry_in_sec: th.retryInSec,
      });
    }
    if (th.suppressed > 0) {
      log(`放行 ${source}：指纹冷却窗已过（上个窗口压掉 ${th.suppressed} 条重复）`);
    }

    // 文件名/created_at 走 localStamp()，与 client/push.py 完全一致（见该函数注释：
    // 两套命名混在一个目录里会让 flush 的字典序排错）
    const stamp = localStamp();
    const name = `${stamp.dashed}-${Math.random().toString(16).slice(2, 8)}.json`;
    const maxText = CFG.max_text || 3800;
    const body = text.length > maxText ? `${text.slice(0, maxText)}\n…（正文过长已截断，完整版见服务器日志）` : text;
    fs.writeFileSync(
      path.join(PENDING, name),
      JSON.stringify(
        {
          id: name,
          created_at: stamp.text,
          source,
          title: String(title).slice(0, 120),
          text: body,
          ...(mediaAbs ? { file: mediaAbs } : {}),
        },
        null,
        2,
      ),
    );
    log(`入队 ${name}（${source}）`);

    mirrorDingtalk(title, text, source).catch((e) => log("钉钉镜像失败", String(e)));
    flushQueue(`bridge:${source}`).catch((e) => log("flush 异常", String(e)));
    return send({ errcode: 0, errmsg: "queued" }); // 钉钉 webhook 调用方只认 errcode==0
  });
});

// 备用通道：配了 app_key + app_secret + user_ids 才同时往钉钉单聊镜像一份
async function mirrorDingtalk(title, text, source) {
  const dt = CFG.dingtalk || {};
  if (!(dt.app_key && dt.app_secret && (dt.user_ids || []).length)) return;
  const tokRes = await fetch(
    `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(dt.app_key)}&appsecret=${encodeURIComponent(dt.app_secret)}`,
  ).then((r) => r.json());
  if (tokRes.errcode !== 0) return log("钉钉 gettoken 失败", tokRes.errmsg);
  const r = await fetch("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-acs-dingtalk-access-token": tokRes.access_token },
    body: JSON.stringify({
      robotCode: dt.app_key,
      userIds: dt.user_ids.slice(0, 20),
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({ title: title || source, text: String(text).slice(0, 3800) }),
    }),
  }).then((x) => x.json());
  log("钉钉镜像结果", JSON.stringify(r).slice(0, 200));
}

// ------------------------------------------------------------------ 启动
async function main() {
  await client.init();
  loadPeer();

  // 附件开关要一眼可见：默认关闭，配了 media_roots 才发（见 MEDIA_ROOTS 注释）。
  log(
    MEDIA_ROOTS.length
      ? `附件已启用，白名单：${MEDIA_ROOTS.join(", ")}（单文件上限 ${Math.round(MEDIA_MAX_BYTES / 1048576)}MB）`
      : "附件未启用（未配置 media_roots；带 file 的入队会 400 拒绝）",
  );

  const accounts = client.getAccounts();
  if (accounts.length && accounts[0].configured) {
    ACCOUNT = accounts[0].id;
    await client.start(ACCOUNT);
    log(`已启动消息接收，account=${ACCOUNT}，peer=${PEER || "(尚未收到过消息)"}`);
  } else {
    log("未登录：先跑 `npm run login`（或 node bridge/login.mjs）扫码，再重启本服务");
  }

  server.listen(PORT, HOST, () => log(`HTTP 桥监听 ${HOST}:${PORT}（/push /dingtalk /notify /health）`));
  setInterval(() => flushQueue("timer").catch(() => {}), FLUSH_INTERVAL);
}

main().catch((e) => {
  log("启动失败", String(e?.stack || e));
  process.exit(1);
});
