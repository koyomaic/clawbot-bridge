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
import { greetingRegExp, isFollowUp, isOperatorCommand, isResumeRequest, pickMode, pickRoutes, resumeRequest, scopeInstruction } from "./intent.mjs";
import { reviewRunIntent } from "./intent-review.mjs";
import { ChatContext, contextPrompt, routeKey } from "./chat-context.mjs";
import { AgentOutputParser, JsonlLineReader, briefError, cleanWeChatText, limitReply, limitReplyWithNotice, progressFromEvent } from "./reply.mjs";
import { parsePushPayload } from "./payload.mjs";
import { checkThrottle, neverThrottleRegExp } from "./throttle.mjs";
import { composeBody, degradeIfIncomplete, degradeNote } from "./push-meta.mjs";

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
// 声明为「预测」却缺字段、因而被降级成告警口径发出的条数（见 bridge/push-meta.mjs）。
// 只降级不丢消息，所以这个数不为 0 说明有生产者该补 meta 而没补。
let degradedTotal = 0;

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

async function canReply(target = {}) {
  const account = target.account || ACCOUNT;
  const peer = target.peer || PEER;
  if (!account) return { ok: false, reason: "no_account" };
  if (!peer) return { ok: false, reason: "missing_context" };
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
    const cap = await client.getReplyCapability(account, peer);
    return cap.canReply ? { ok: true } : { ok: false, reason: cap.reason };
  } catch (e) {
    return { ok: false, reason: `err:${e.message}` };
  }
}

async function sendRaw(text, target = {}) {
  // 问答目标随任务固定，不能因另一位对端随后发消息而改投；播报不传 target，仍用最近上下文。
  const account = target.account || ACCOUNT;
  const peer = target.peer || PEER;
  if (!account || !peer) return false;
  for (const part of chunkText(text)) {
    let r;
    try {
      r = await client.sendText(account, peer, part);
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
      // 每条出站消息都带「合约 / 预测区间 / 预测时间」标准行（bridge/push-meta.mjs）：
      // 预测类必须是真实值，告警/状态类缺项如实写「不适用」，永远不编造。
      // 声明为预测却缺项的条目只降级、不丢弃 —— 正文前加 ⚠ 说明缺了什么。
      const { meta: docMeta, missing, degraded } = degradeIfIncomplete(doc.meta);
      if (degraded) {
        degradedTotal++;
        log(`降级 ${f}（${doc.source || "-"}）：声明为预测但缺少 ${missing.join("/")}，按「不适用」发送`);
      }
      const docText = degraded ? `${degradeNote(missing)}\n${doc.text ?? ""}` : doc.text ?? "";
      const body = composeBody({ title: doc.title, text: docText }, docMeta);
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
const runningItems = new Set();
const activeRouteKeys = new Set(); // 同一路由串行，避免两个进程同时续写同一个 OpenCode session
let CHAT_CONTEXT = null;
let CONTEXT_ERROR = "";
try {
  CHAT_CONTEXT = new ChatContext(path.join(ROOT, "data", "chat-context.sqlite"), {
    windowMs: (CFG.session_window_sec || 1800) * 1000,
    exclusive: true,
  });
} catch (e) {
  CONTEXT_ERROR = String(e?.message || e);
  if (e?.code === "BRIDGE_INSTANCE_LOCKED") {
    console.error(`[bridge] 拒绝启动第二个桥实例：${CONTEXT_ERROR}`);
    process.exit(1);
  }
  console.error(`[bridge] 问答持久化不可用，播报继续运行：${CONTEXT_ERROR}`);
}
process.once("exit", () => { try { CHAT_CONTEXT?.close(); } catch {} });
// 只清理真正的路由名和内部 agent ID；普通匹配词（玻璃、纯碱等）可能是正文内容。
const REPLY_LABELS = [...ROUTES, FALLBACK].filter(Boolean).flatMap((r) => [r.label, r.agent]);
const PROGRESS_AFTER_MS = (CFG.progress_after_sec || 180) * 1000;
const REPLY_MAX = CFG.reply_max || CFG.reply_tail || 3000;
// 限制子进程事件与答复在桥内的驻留量；最终 3000 字限制不应等到进程退出后才生效。
const AGENT_EVENT_MAX_BYTES = Math.max(65536, Number(CFG.agent_event_max_bytes) || 1048576);
const AGENT_TEXT_MAX_CHARS = Math.max(4096, Number(CFG.agent_text_max_chars) || 131072);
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
- 只输出最终答案，第一句就是结论；不要写「我查了」「找到了」「接下来」等过程旁白
- 一条消息只答当前问题，不顺带扩大范围；顺带发现的问题最多列成一条待办
- 微信纯文本：不用 Markdown 标题、星号、反引号或 Markdown 表格
- 直接对用户说「你」，不要称「用户」，不要自报助手/agent 名称，不暴露会话、工具等内部术语
`;

const RUN_SUFFIX =
  CFG.run_suffix ||
  `【用户明确要求执行完整跑批】
- 按本仓 SOP 完整执行，产出写到仓库既有位置
- 仍然**不要 git commit / git push**（归档由外层调度器统一负责）
- 完成后回复：结论 + 关键数字 + 产出文件路径 + 任何降级/FAIL/争议披露
- 中文；800 字以内，不要贴长表格或大段日志
- 只输出最终答案，第一句就是结论，不发过程旁白；直接对用户说「你」
- 微信纯文本，不自报助手/agent 名称，不暴露会话、工具等内部术语
`;

const FALLBACK_SUFFIX =
  CFG.fallback_suffix ||
  `【兜底边界 B（2026-12-17 用户裁定）】
- 先分清意图：提问只读作答并给方案，不改代码/配置/数据，不重启服务，不扩大成执行任务
- 明确指令直接动手，不二次确认；一条消息只办这一件事，办完汇报，顺带发现的问题列为待办
- 重启或停服务、改定时任务、提交或推送代码、删文件：必须能在本轮或此前对话中找到用户明确授权；没有就只给方案，不执行。已有明确授权时不再反问
- 你实际做了什么动作（改了哪个文件、跑了什么命令）一句话交代；查不到或失败照实说，不编造
- 只输出最终答案，第一句就是结论；不写过程旁白，不称「用户」，直接说「你」
- 不自报助手/agent 名称，不暴露会话、工具等内部术语；微信纯文本，不用 Markdown 标记
- 默认 800 字以内，一条消息只办一件事
`;

const LOCK_NOT_STARTED_MARKERS = new Set([
  "slot-run: launch-state=not-started",
  "lock-run: launch-state=not-started",
]);

function runAgent(route, userText, mode = "chat", scope = null, opts = {}) {
  return new Promise((resolve) => {
    const promptFile = path.join("/tmp", `clawbot-prompt-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.md`);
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
    const scopeBlock = scope ? `${scope}\n\n` : "";
    const historyBlock = contextPrompt(opts.history || []);
    fs.writeFileSync(
      promptFile,
      (CFG.prompt_prefix || "用户在即时通讯里问：\n\n") + historyBlock + scopeBlock + userText + "\n\n" + suffix,
      { mode: 0o600, flag: "wx" },
    );
    const title = mode === "run" ? `${route.label || "chat"}·跑批` : route.label || "chat";
    const sessionArg = opts.sessionId ? `--session ${JSON.stringify(opts.sessionId)} ` : "";
    const inner =
      `cd ${JSON.stringify(route.repo)} && timeout --kill-after=10s ${timeout} ${AGENT_BIN} run ` +
      `--format json --agent ${route.agent} --auto --archived --standalone ` +
      sessionArg +
      (model ? `--model ${model} ` : "") +
      `--title ${JSON.stringify(title)} "$(cat ${promptFile})"`;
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
            "/bin/bash",
            [
              path.join(HERE, "lock-run.sh"),
              LOCK_FILE,
              String(CFG.lock_wait_sec || 600),
              String(title),
              inner,
            ],
            { env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
          );
    let stderr = "";
    let sawEvent = false;
    let observedSessionId = opts.sessionId || "";
    const parser = new AgentOutputParser({ maxTextChars: AGENT_TEXT_MAX_CHARS });
    const consumeEvent = (line) => {
      const event = parser.push(line);
      if (!event) return;
      const foundSession = event.sessionID || event.part?.sessionID || "";
      if (foundSession && !observedSessionId) {
        observedSessionId = foundSession;
        try { opts.onSession?.(foundSession); } catch {}
      }
      if (!sawEvent) {
        sawEvent = true;
        try { opts.onProgress?.("理解问题"); } catch {}
      }
      const progress = progressFromEvent(event);
      if (progress) {
        try { opts.onProgress?.(progress); } catch {}
      }
    };
    const lineReader = new JsonlLineReader(consumeEvent, { maxBytes: AGENT_EVENT_MAX_BYTES });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      // JSON 事件会带完整工具输出，逐行解析后立刻释放原始数据，只留有界答复和进度摘要。
      // 单条事件过大时丢弃到下一换行，不把超长 stdout 重新拼回内存。
      lineReader.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-262144);
    });
    child.on("close", (code) => {
      lineReader.finish();
      if (lineReader.droppedLines) log(`跳过 ${lineReader.droppedLines} 条超大 JSONL 事件（>${AGENT_EVENT_MAX_BYTES} 字节）`);
      try { fs.unlinkSync(promptFile); } catch {}
      resolve({ code, parsed: parser.result({ interrupted: code !== 0 }), stderr, sessionId: observedSessionId, droppedLines: lineReader.droppedLines });
    });
    child.on("error", (e) => {
      lineReader.finish();
      try { fs.unlinkSync(promptFile); } catch {}
      resolve({ code: -1, parsed: parser.result({ interrupted: true }), stderr: String(e.message || e), sessionId: observedSessionId, droppedLines: lineReader.droppedLines });
    });
  });
}

function isLockNotStarted(code, body, stderr) {
  // 75 也可能是 agent 自己的退出码；只有单锁/多槽包装脚本独占写出的等锁标记才能证明未启动。
  const lines = String(stderr || "").split(/\r?\n/);
  return code === 75 && !body && lines.some((line) => LOCK_NOT_STARTED_MARKERS.has(line));
}

function elapsedText(from) {
  const secs = Math.max(0, Math.round((Date.now() - Number(from || Date.now())) / 1000));
  if (secs < 60) return `${secs} 秒`;
  return `${Math.floor(secs / 60)} 分 ${secs % 60} 秒`;
}

function taskSummary(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > 36 ? `${s.slice(0, 36)}…` : s;
}

// 从入队开始计时：同一路由上一条跑很久时，后一条虽然在排队，也不能无声等过 3 分钟。
function sendAutomaticProgress(item) {
  if (item.finishing || item.progressSent) return;
  item.progressSent = true;
  const started = Boolean(item.startedAt);
  const elapsed = elapsedText(started ? item.startedAt : item.enqueuedAt);
  const stage = started ? `目前正在${item.lastStep || "处理中"}` : "目前还在排队等执行空档";
  const pending = sendRaw(
    `还没办完：${taskSummary(item.text)}。已${started ? "处理" : "等待"} ${elapsed}，${stage}；完成后直接回你。`,
    { peer: item.peer, account: item.account },
  ).catch((e) => log("进度提示发送异常", String(e)));
  item.progressPromise = pending;
  pending.finally(() => {
    if (item.progressPromise === pending) item.progressPromise = null;
  });
}

// 终答与已开始的自动进度串行；finishing 先落旗，阻止 timer 竞态再发一条过期进度。
async function deliverChatReply(item, text) {
  item.finishing = true;
  if (item.progressTimer) clearTimeout(item.progressTimer);
  if (item.progressPromise) await item.progressPromise;
  return sendRaw(text, { peer: item.peer, account: item.account });
}

function progressReply(peer) {
  const current = [...runningItems].find((item) => item.peer === peer);
  const queued = chatQueue.filter((item) => item.peer === peer);
  if (current) {
    return (
      `还没办完：${taskSummary(current.text)}。已处理 ${elapsedText(current.startedAt)}，` +
      `目前正在${current.lastStep || "处理中"}。` +
      (queued.length ? `后面还有 ${queued.length} 项排队。` : "完成后直接回你。")
    );
  }
  if (queued.length) {
    return `还没开始：${taskSummary(queued[0].text)}。当前有 ${queued.length} 项排队，轮到就处理。`;
  }
  const last = CHAT_CONTEXT?.latest(peer);
  if (last) {
    if (last.delivered === false) {
      return last.status === "success"
        ? `上一项已处理完，但答复没有成功发到微信：${taskSummary(last.text)}。你发「继续」，我只重述已有结果，不重复执行。`
        : `上一项的处理结果也没有成功发到微信：${taskSummary(last.text)}。你发「继续」就接着处理。`;
    }
    if (last.status === "partial" || last.status === "interrupted") {
      return `上一项在中断前已把已有内容发你：${taskSummary(last.text)}。你发「继续」就接着办。`;
    }
    if (last.status === "failed") {
      return `上一项没办成：${taskSummary(last.text)}。你发「继续」就重新排队。`;
    }
    return `上一项已办完，答复已发：${taskSummary(last.text)}。`;
  }
  return "现在没有正在处理的任务。";
}

async function handleCommand(text, peer, account) {
  const t = String(text || "").trim();

  if (GREETING.test(t)) {
    const pend = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).length;
    const hhmm = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    return (
      (CFG.greeting_ack ||
        `收到（${hhmm}），播报回复上下文已刷新，待发的播报会继续尝试投递。`) +
      (pend ? `\n当前还有 ${pend} 条待补发，正在发。` : "")
    );
  }

  if (/^(进度|搞定了吗|搞定了没|好了吗|完成了吗|办好了吗|办好了没|怎么样了|做的怎么样了|做得怎么样了)[？?！!。.\s]*$/i.test(t)) {
    return progressReply(peer);
  }

  if (/^(状态|status|队列)$/i.test(t)) {
    const pend = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).length;
    const sentN = fs.readdirSync(SENT).filter((f) => f.endsWith(".json")).length;
    const holders = lockHolders();
    const cap = await canReply({ peer, account });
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
    const lines = [
      CFG.help_header || "可用指令：",
      "· 状态 —— 账户/上下文/队列/锁/内存",
      "· 进度 / 搞定了吗 —— 当前任务办到哪一步",
      "· 继续 —— 续办未完成任务；无会话且不能确认未启动的跑批会要求再次确认",
    ];
    for (const r of ROUTES) {
      lines.push(`· ${(r.match || []).join("/")} —— ${r.label || r.agent}（例：「${(r.match || [])[0]} ${CFG.help_example_suffix || "现在怎么看"}」）`);
    }
    if (!ROUTES.length) lines.push("（未配置问答路由，本桥只做播报）");
    if (FALLBACK) {
      lines.push(
        "· 其他任何问题 —— 服务器状态、查日志、跑命令、通用问答都能接，不会拒答",
      );
    }
    if (ROUTES.length) {
      lines.push(
        "\n说明：问品种问题默认走问答——只读当天/最近的产出作答，不改台账、不跑 SOP，1~3 分钟；" +
          "要跑完整日度流程请明说，例如「FG 重跑一遍夜盘」「MA 出一下今天的卡」。",
      );
    }
    lines.push("\n提示：微信 ClawBot 只能回复不能主动推，每天给机器人发一条消息（比如「早」）当天播报才发得出去。");
    return lines.join("\n");
  }

  return null;
}

// ------------------------------------------------------------------ 持久化任务与续办
function routeForTurn(turn) {
  // 持久化 route 只用于审计和重建文字边界，绝不能在被配置删除后继续提供可执行 repo/agent。
  // 运行中的内存任务没有单独 routeKey 字段，可从当前 route 计算后再与现配置核对。
  const key = turn.routeKey || routeKey(turn.route);
  return [...ROUTES, FALLBACK].filter(Boolean).find((route) => routeKey(route) === key) || null;
}

function newTask({ peer, account, route, text, promptText = text, mode, scope = null, groupId, resume = null }) {
  const group = groupId || `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  return {
    id: `${group}-${Math.random().toString(16).slice(2, 10)}`,
    groupId: group,
    peer,
    account,
    route,
    text,
    promptText,
    resumeSessionId: resume?.sessionId || "",
    resumed: Boolean(resume),
    launchState: "",
    originalTaskId: resume?.taskId || "",
    mode,
    scope,
    enqueuedAt: Date.now(),
    startedAt: 0,
    lastStep: "等待执行空档",
    progressSent: false,
    sessionId: resume?.sessionId || "",
  };
}

function queueTasks(items, supersedeTurns = []) {
  if (!CHAT_CONTEXT) throw new Error(CONTEXT_ERROR || "问答持久化不可用");
  // 先持久化，再回执、再入内存队列；任何一步崩溃都不会出现“已受理但无记录”。
  CHAT_CONTEXT.accept(items.map((item) => ({ ...item, taskId: item.id })), supersedeTurns.filter(Boolean));
  for (const item of items) {
    item.progressTimer = setTimeout(() => sendAutomaticProgress(item), PROGRESS_AFTER_MS);
    chatQueue.push(item);
  }
}

function activeTasks(peer) {
  return [...runningItems, ...chatQueue].filter((item) => item.peer === peer)
    .sort((a, b) => b.enqueuedAt - a.enqueuedAt);
}

// 同一联系人的整个续办流程互斥，覆盖候选读取、补发等待、接替落库和回执。
// 只靠 SQLite 约束虽能挡住重复 successor，却会让第二条「继续」收到误导性的存储异常。
const resumeLocks = new Map();
async function withResumeLock(peer, fn) {
  const previous = resumeLocks.get(peer) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  resumeLocks.set(peer, current);
  try {
    return await current;
  } finally {
    if (resumeLocks.get(peer) === current) resumeLocks.delete(peer);
  }
}

const OPERATION_SCOPE = "【本条含调度或操作请求】只办理调度/操作部分，不要替业务仓执行跑批，也不要代答品种研判；若原话还包含业务跑批，请提示用户单独发送该跑批指令。";

function scopeForRecovery(turn, route) {
  // 新记录必须原样继承，尤其不能因为同组只剩一个未完成分支就清空分仓/操作边界。
  if (turn.scope) return turn.scope;
  // 旧记录没存 scope 时，混合调度/操作请求按最保守边界恢复，不能放大成业务跑批授权。
  if (isOperatorCommand(turn.text)) return OPERATION_SCOPE;
  const family = CHAT_CONTEXT.taskFamily(turn);
  const currentKey = routeKey(route);
  const seen = new Set([currentKey]);
  const others = [];
  const addOther = (original, fallbackLabel = "原任务的其他分仓") => {
    const key = routeKey(original);
    if (seen.has(key)) return;
    seen.add(key);
    others.push(original?.label || original?.agent || fallbackLabel);
  };
  // 从原任务组的全部路由推导，包含已经成功送达的分支；不能只看本次剩余分支。
  for (const item of family) {
    if (item.taskId !== turn.taskId) addOther(routeForTurn(item) || item.route);
  }
  // 更旧的记录可能没有 groupId，只剩一个分支。原话中仍能识别的其他路由只用于重建文字边界，
  // 不提供任何可执行 repo/agent；这样至少不会把别的品种误当成本分支的职责。
  for (const original of pickRoutes(turn.text, ROUTES, null)) addOther(original);
  return others.length ? scopeInstruction(route.label || route.agent, others) : null;
}

function recoveryOptions(turn, route) {
  const family = CHAT_CONTEXT?.taskFamily(turn) || [turn];
  const originalRoutes = new Set(family.map((item) => item.routeKey || routeKey(item.route)));
  for (const original of pickRoutes(turn.text, ROUTES, null)) originalRoutes.add(routeKey(original));
  return {
    isFallback: routeKey(route) === routeKey(FALLBACK || {}),
    runPattern: CFG.run_pattern,
    route,
    // 无 groupId 的旧记录无法证明原消息是不是多路由，必须始终逐子句识别授权。
    // 单路由旧话如「FG 重跑一遍」仍可恢复；无边界的「再跑」则保守降级为只读。
    multi: originalRoutes.size > 1 || !turn.groupId,
  };
}

function modeForRecovery(turn, route) {
  if (turn.mode === "run" || turn.mode === "chat") return turn.mode;
  // 旧记录缺 mode 时必须按原路由、原任务组逐子句恢复，不能只扫描剩余未完成分支。
  return pickMode(turn.text, recoveryOptions(turn, route));
}

async function handleResume(target, peer, requestText = "继续") {
  const active = activeTasks(peer);
  if (active.length) {
    await sendRaw(progressReply(peer), target);
    return;
  }
  if (!CHAT_CONTEXT) {
    await sendRaw("问答暂时无法续办：持久化存储异常。播报不受影响，请稍后再试。", target);
    return;
  }
  const candidates = CHAT_CONTEXT.resumableGroup(peer);
  if (!candidates.length) {
    const previous = CHAT_CONTEXT.latest(peer);
    await sendRaw(previous ? `上一项已办完：${taskSummary(previous.text)}。有新问题或新任务请直接说。` : "现在没有需要续办的任务。", target);
    return;
  }

  // 成功但未送达：只补发持久化的原答复，绝不再次调用 agent。
  for (const turn of candidates.filter((item) => item.status === "success" && !item.delivered)) {
    const delivered = await sendRaw(turn.answer, { peer, account: turn.account || target.account });
    CHAT_CONTEXT.markDelivered(turn.taskId, delivered);
    if (!delivered) log(`续办补发仍未送达（task=${turn.taskId}）`);
  }

  const unfinished = candidates.filter((item) => ["partial", "failed", "interrupted"].includes(item.status));
  if (!unfinished.length) return;
  const routes = unfinished.map(routeForTurn);
  if (routes.some((route) => !route)) {
    await sendRaw("上一项任务的路由已不在当前配置里，为避免接错任务，没有自动续办。请把原需求重新发一次。", target);
    return;
  }
  const plans = unfinished.map((turn, index) => {
    const route = routes[index];
    const restored = { ...turn, mode: modeForRecovery(turn, route) };
    const resumed = resumeRequest(requestText, restored, recoveryOptions(turn, route));
    return { turn, route, resumed };
  });
  const blocked = plans.filter((plan) => plan.resumed?.needsRestartConfirmation);
  if (blocked.length) {
    await sendRaw(
      `有 ${blocked.length} 项跑批没有保存可续接会话，且已经启动或无法确认是否启动，可能已有部分执行。` +
        "为避免重复操作，我没有从头重跑。请核对已有产出；确认允许从头重跑后，发「确认从头重跑」。",
      target,
    );
    return;
  }
  if (plans.some((plan) => !plan.resumed)) {
    await sendRaw("上一项任务状态已经变化，这次没有续办。请再发一次「继续」获取最新状态。", target);
    return;
  }
  const groupId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const items = plans.map(({ turn, route, resumed }) => newTask({
    peer,
    account: target.account,
    route,
    text: resumed.text,
    promptText: resumed.promptText,
    mode: resumed.mode,
    scope: scopeForRecovery(turn, route),
    groupId,
    resume: { ...resumed, taskId: turn.taskId },
  }));
  try {
    queueTasks(items, unfinished);
  } catch (e) {
    log("续办任务落库失败", String(e?.message || e));
    await sendRaw(
      e?.code === "RESUME_SUPERSEDE_CONFLICT"
        ? "上一项任务刚被另一次续办接替，这次没有重复执行。发「进度」可查看当前处理状态。"
        : "续办暂时无法受理：任务存储异常。没有重新执行原任务，请稍后再试。",
      target,
    );
    return;
  }
  await sendRaw(`收到，继续处理尚未完成的 ${items.length} 项；已完成的答复只补发，不重复执行。完成后直接回你。`, target);
  pumpChat().catch((e) => log("pumpChat 异常", String(e)));
}

// ------------------------------------------------------------------ 消息入口
// client.start() 期间可能立刻收到消息；先等 SQLite 完成 running/queued 恢复，
// 否则一条抢先到达的「继续」会看到旧 running 状态并误判为无需续办。
let finishRecovery;
const recoveryBarrier = new Promise((resolve) => { finishRecovery = resolve; });
client.on("message", async (msg) => {
  await recoveryBarrier;
  if (!msg) return;
  // 上下文刷新必须放在 msg.text 判断**之前**（2026-12-04 设计修正）：
  // 旧版第一行 `if (!msg || !msg.text) return;` 意味着一条语音/表情不但零回复，
  // 还不触发 savePeer / 退避解除 / 积压补发 —— 哪天「保活消息」发的是语音，
  // 当天全部播报就跟着陪葬，且没有任何提示。非文本消息照样携带新的 contextToken。
  if (msg.from) savePeer(msg.from, msg.accountId);
  if (msg.accountId) ACCOUNT = msg.accountId;
  const target = { peer: msg.from || PEER, account: msg.accountId || ACCOUNT };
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
        target,
      );
    }
    return;
  }

  const peer = target.peer || "default";
  const cmd = await handleCommand(msg.text, peer, target.account);
  if (cmd) {
    await sendRaw(cmd, target);
    return;
  }

  if (isResumeRequest(msg.text)) {
    await withResumeLock(peer, () => handleResume(target, peer, String(msg.text)));
    return;
  }

  // 多品种逐路由授权；调度操作只交 fallback，不把它暗含成业务仓跑批授权。
  let operatorCommand = isOperatorCommand(msg.text);
  const businessRoutes = pickRoutes(msg.text, ROUTES, null);
  if (operatorCommand && !FALLBACK) {
    // 混合调度/操作消息不能因缺少兜底而降级给业务仓，更不能把其中暗含的跑批子句当成独立授权。
    log("调度/操作请求缺少兜底通道，未交业务路由执行");
    await sendRaw(
      "这条包含调度或操作请求，但当前没有对应的办理通道。我没有交给业务仓，也没有执行跑批；请把品种问题或跑批需求单独发送。",
      target,
    );
    return;
  }
  const active = activeTasks(peer);
  const previous = active[0] || CHAT_CONTEXT?.latest(peer) || null;
  let routes = operatorCommand && FALLBACK ? [FALLBACK] : [...businessRoutes];
  let inherited = false;
  if (!routes.length && isFollowUp(msg.text) && previous) {
    const restored = routeForTurn(previous);
    if (restored) {
      routes = [restored];
      inherited = true;
    }
  }
  if (!routes.length && FALLBACK) routes = [FALLBACK];
  if (!routes.length) {
    log("无路由且未配置 fallback，回退提示");
    await sendRaw(
      CFG.unrouted_reply || "本桥未配置兜底助手，没认出该交给谁处理。发「帮助」看可用关键词与指令。",
      target,
    );
    return;
  }
  let multi = routes.length > 1;
  let isFallback = routes.length === 1 && routeKey(routes[0]) === routeKey(FALLBACK || {});
  let modes = routes.map((route) => pickMode(msg.text, { isFallback, runPattern: CFG.run_pattern, route, multi }));
  const reviewCandidates = routes.flatMap((route, index) =>
    modes[index] === "run" ? [{ id: `r${index}`, label: route.label || route.agent }] : []
  );
  // 不再扩充中文同义词枚举。规则初筛出的疑似跑批交给兜底模型按整句语义复核；
  // 模型只能降级候选，不能把原本 chat 的路由升级成 run。异常/超时/非法输出全部只读。
  if (!operatorCommand && !isFallback && CFG.intent_review !== false && reviewCandidates.length) {
    let decision = null;
    try {
      decision = await reviewRunIntent(String(msg.text), reviewCandidates, {
        route: FALLBACK,
        agentBin: AGENT_BIN,
        model: FALLBACK?.model || CFG.model,
        timeoutSec: CFG.intent_review_timeout || 20,
      });
    } catch (e) {
      // 分类器自身异常（例如临时文件不可写）也只能失去跑批授权，不能中断后按规则结果继续跑。
      log("模型意图复核异常，疑似跑批全部按只读问答处理", String(e?.message || e));
    }
    if (!decision) {
      log("模型意图复核不可用，疑似跑批全部按只读问答处理");
      modes = modes.map(() => "chat");
    } else if (decision.operator) {
      operatorCommand = true;
      routes = [FALLBACK];
      multi = false;
      isFallback = true;
      modes = ["chat"];
      log("模型识别出混合操作请求，转交兜底且不下发业务跑批");
    } else {
      const allowed = new Set(decision.runRouteIds);
      modes = modes.map((mode, index) => mode === "run" && allowed.has(`r${index}`) ? "run" : "chat");
    }
  }
  const groupId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const items = routes.map((route, index) => {
    const mode = modes[index];
    const scope = operatorCommand && businessRoutes.length
      ? OPERATION_SCOPE
      : multi
        ? scopeInstruction(route.label || route.agent, routes.filter((_, i) => i !== index).map((r) => r.label || r.agent))
        : null;
    return newTask({ peer, account: target.account, route, text: String(msg.text), mode, scope, groupId });
  });
  try {
    queueTasks(items);
  } catch (e) {
    log("新任务落库失败", String(e?.message || e));
    await sendRaw("问答暂时无法受理：任务存储异常。没有启动任何任务，播报不受影响，请稍后再试。", target);
    return;
  }
  if (inherited) log(`追问继承上一轮路由：${(previous.routeKey || routeKey(previous.route)).replace("\n", " / ")}`);
  const ahead = Math.max(0, busy + chatQueue.length - routes.length);
  const mem = memAvailableKB();
  const holders = lockHolders();
  const notes = [];
  if (ahead > 0) notes.push(`前面还有 ${ahead} 项在处理`);
  if (mem < MIN_MEM_KB) notes.push(`本机可用内存只剩 ${Math.round(mem / 1024)}MB，会偏慢`);
  if (holders.length) notes.push(`跑批槽被占：${holders.join("、")}，要排队等空槽`);
  const names = routes.map((r) => r.label || r.agent).join(" + ");
  const wantsRun = items.some((item) => item.mode === "run");
  const what = isFallback
    ? operatorCommand ? "办理中（预计 3~10 分钟）" : "处理中（通常 1~3 分钟）"
    : wantsRun
      ? multi ? "按各品种分别处理（只有明确授权的分支才跑批）" : "完整跑批中（按 SOP 执行、会写仓库产出，约 10~30 分钟）"
      : "问答中（只读现有产出，不跑批不改台账，通常 1~3 分钟）";
  const parallel = multi && CHAT_CONCURRENCY > 1;
  log(`路由 → ${names}（${items.map((item) => item.mode).join("+")}）：${String(msg.text).slice(0, 60)}`);
  await sendRaw(
    `收到，${what}${multi ? `，${parallel ? `${routes.length} 路并行处理` : `${routes.length} 路排队串行`}` : ""}，完成后${multi ? "分几条" : "直接"}回你。` +
      (notes.length ? `\n（${notes.join("；")}）` : ""),
    target,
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

// 问答队列泵：不同路由可并行；同一路由串行，因为后一条可能要续接前一条的会话。
async function pumpChat() {
  while (busy < CHAT_CONCURRENCY && chatQueue.length) {
    const index = chatQueue.findIndex((item) => !activeRouteKeys.has(routeKey(item.route)));
    if (index < 0) break;
    const [item] = chatQueue.splice(index, 1);
    const key = routeKey(item.route);
    busy++;
    activeRouteKeys.add(key);
    runningItems.add(item);
    handleChat(item)
      .catch((e) => log("pumpChat 异常", String(e)))
      .finally(() => {
        busy--;
        activeRouteKeys.delete(key);
        runningItems.delete(item);
        flushQueue("问答结束").catch(() => {});
        pumpChat().catch((e) => log("pumpChat 异常", String(e)));
      });
  }
}

async function handleChat(item) {
  const { route, text, promptText, scope } = item;
  const t0 = Date.now();
  item.startedAt = t0;
  let continuedSession = "";
  try {
    CHAT_CONTEXT.markRunning(item.id, t0);
    // 续办一个未启动的失败任务时，不能越过它去接更早的同路由 session。
    const prior = item.resumed ? null : CHAT_CONTEXT.continuable(item.peer, route, t0, item.id);
    continuedSession = item.resumed ? item.resumeSessionId : prior?.sessionId || "";
    const history = CHAT_CONTEXT.history(item.peer, {
      now: t0,
      excludeGroup: item.groupId,
      excludeSessionId: continuedSession,
    });
    if (continuedSession) log(`续接 ${route.label || route.agent}：${continuedSession}`);
    else if (history.length) log(`跨路由承接 ${history.length} 轮最近对话 → ${route.label || route.agent}`);

    const result = await runAgent(route, promptText, item.mode, scope, {
      sessionId: continuedSession,
      history,
      onProgress: (step) => { item.lastStep = step; },
      onSession: (sessionId) => {
        item.sessionId = sessionId;
        try { CHAT_CONTEXT.saveSession(item.id, sessionId); } catch (e) { log("session 持久化失败", String(e?.message || e)); }
      },
    });
    const { code, parsed, stderr, droppedLines = 0 } = result;
    const sessionId = parsed.sessionId || result.sessionId || item.sessionId || "";
    item.sessionId = sessionId;
    const secs = Math.round((Date.now() - t0) / 1000);
    let body = cleanWeChatText(parsed.text, { labels: REPLY_LABELS });
    if (parsed.textTruncated && body) body += "\n…（原始答复过长，已省略后半部分）";
    const tag = route.label || route.agent;
    // 只有 slot-run 明确写出等锁标记、退出码 75 且没有正文时才记 not-started。
    // agent 自己也可退出 75；首事件前超时、非零退出、输出丢失乃至 spawn 异常都按可能已启动处理。
    const notStarted = isLockNotStarted(code, body, stderr);
    const launchState = notStarted ? "not-started" : "started";
    item.launchState = launchState;
    // 超大事件可能正是最终答复；有丢行时绝不能把旧结论记成正常 success。
    const status = code === 0 && body && !droppedLines ? "success" : body ? "partial" : "failed";
    const errorReason = parsed.error || briefError(stderr);
    const restartConfirmationNeeded = item.mode === "run" && !sessionId && launchState !== "not-started";
    const restartHint = "请核对已有产出；确认允许从头重跑后，发「确认从头重跑」。";
    const dropNotice = droppedLines
      ? `有 ${droppedLines} 条输出事件超过安全上限，未能完整读取；以上可能不是完整最终结论。` +
        (restartConfirmationNeeded ? restartHint : "你发「继续」可核对续办。")
      : "";
    let reply;
    let notice = "";

    if (code === 124) {
      if (body) {
        reply = body;
        notice = `这次在${parsed.lastStep}中断，以上是中断前已经写出的内容；未完成部分没有硬编。` +
          (restartConfirmationNeeded ? restartHint : "你发「继续」可接着处理。");
      } else {
        reply = `这次在${parsed.lastStep}中断，还没有形成可靠结论。` +
          (restartConfirmationNeeded ? `这项跑批可能已经启动。${restartHint}` : "你发「继续」，我接着处理。");
      }
    } else if (notStarted) {
      reply = "这项任务一直在等执行空档，本次没有跑起来。你发「继续」，我会重新排队。";
    } else if (code !== 0 && !body) {
      reply = `没办成：${errorReason}。` + (restartConfirmationNeeded ? `\n这项跑批可能已经启动。${restartHint}` : "");
    } else if (code !== 0) {
      reply = body;
      notice = `这次处理在${parsed.lastStep}未完整结束；以上是已经写出的内容，未完成部分没有硬编。\n失败原因：${errorReason}` +
        (restartConfirmationNeeded ? `\n${restartHint}` : "");
    } else if (droppedLines) {
      reply = body || "这次有输出事件超过安全上限，没有形成可确认完整的答复。";
      notice = dropNotice;
    } else if (!body) {
      reply = "这次没有形成可发送的答复。" + (restartConfirmationNeeded ? restartHint : "你发「继续」，我会接着处理。");
    } else {
      reply = body;
    }
    if (dropNotice && notice && notice !== dropNotice) notice += `\n${dropNotice}`;
    else if (dropNotice && !notice) notice = dropNotice;

    const limited = notice ? limitReplyWithNotice(reply, notice, REPLY_MAX) : limitReply(reply, REPLY_MAX);
    const finalReply = cleanWeChatText(limited, { labels: REPLY_LABELS });
    log(
      `回复 ${tag}（${item.mode}，退出码 ${code}，用时 ${secs}s，${status}）：` +
        `${finalReply.slice(0, 200).replace(/\s+/g, " ")}`,
    );
    // 终态和完整答复先持久化，再尝试微信发送。崩溃发生在发送窗口时，重启只补发原文，
    // 不会把已经完成的 agent（尤其跑批）误标成需要重新执行的 interrupted。
    CHAT_CONTEXT.record({
      taskId: item.id,
      peer: item.peer,
      account: item.account,
      groupId: item.groupId,
      routeKey: routeKey(route),
      route,
      text,
      promptText,
      scope,
      answer: finalReply,
      sessionId,
      resumed: item.resumed,
      launchState,
      mode: item.mode,
      status,
      delivered: false,
      enqueuedAt: item.enqueuedAt,
      startedAt: t0,
      completedAt: Date.now(),
    });
    let delivered = false;
    try {
      delivered = await deliverChatReply(item, finalReply);
    } catch (e) {
      log(`答复发送异常 ${tag}（peer=${item.peer}）：${String(e?.message || e)}`);
    }
    if (!delivered) log(`答复未送达 ${tag}（peer=${item.peer}）；上下文不会记成已发送`);
    try {
      CHAT_CONTEXT.markDelivered(item.id, delivered);
    } catch (e) {
      // 已持久化 success + answer + delivered=false 时，后续只会补发，不会重跑 agent。
      CONTEXT_ERROR = String(e?.message || e);
      log("送达状态保存失败", CONTEXT_ERROR);
    }
  } catch (e) {
    log(`处理异常 ${route.label || route.agent}：${String(e?.message || e)}`);
    const answer = `没办成：${briefError(String(e?.message || e))}。`;
    try {
      CHAT_CONTEXT.record({
        taskId: item.id,
        peer: item.peer,
        account: item.account,
        groupId: item.groupId,
        routeKey: routeKey(route),
        route,
        text,
        promptText,
        scope,
        answer,
        sessionId: item.sessionId || continuedSession,
        resumed: item.resumed,
        launchState: item.launchState || "",
        mode: item.mode,
        status: "failed",
        delivered: false,
        enqueuedAt: item.enqueuedAt,
        startedAt: t0,
        completedAt: Date.now(),
      });
    } catch (saveError) {
      CONTEXT_ERROR = String(saveError?.message || saveError);
      log("任务异常终态保存失败", CONTEXT_ERROR);
    }
    let delivered = false;
    try {
      delivered = await deliverChatReply(item, answer);
    } catch (sendError) {
      log(`异常答复发送失败：${String(sendError?.message || sendError)}`);
    }
    try { CHAT_CONTEXT.markDelivered(item.id, delivered); } catch {}
  } finally {
    if (item.progressTimer) clearTimeout(item.progressTimer);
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
      chat: {
        running: runningItems.size,
        queued: chatQueue.length,
        concurrency: CHAT_CONCURRENCY,
        context_turns: CHAT_CONTEXT?.turns.length || 0,
        persistence: CHAT_CONTEXT ? "ok" : "degraded",
        persistence_error: CONTEXT_ERROR.slice(0, 160),
      },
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
      // 播报元数据：degraded_total 是「声明为预测却缺字段、被降级成不适用口径发出」的条数。
      // 不为 0 说明有生产者该补 meta 而没补（只降级、不丢消息，所以消息照发）。
      meta: {
        degraded_total: degradedTotal,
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
    const { title, text, source, file, meta: parsedMeta, rejected } = parsePushPayload(
      raw,
      req.url === "/dingtalk" ? "dingtalk-shim" : "http",
    );

    if (rejected) {
      // 明确报错，不要回 errcode:0 假装成功 —— 静默的数据损坏比失败难查得多。
      // dt_push.py 一类调用方会检查 errcode 并把 errmsg 打到 stderr，这样才看得见。
      log(`入队被拒（${req.url}）：${rejected}`);
      return send({ errcode: 400, errmsg: rejected }, 400);
    }

    // 播报元数据（合约号 / 预测区间 / 预测时间，见 bridge/push-meta.mjs）：
    //   · 钉钉兼容报文一律不给 meta —— 外部 webhook 不该决定这条推送说的是哪个合约、预测哪一天。
    //   · 原生报文声明 kind=prediction 就必须三项齐全；缺项直接 400 拒绝，不静默降级：
    //     HTTP 调用方能立刻看到失败并修正（文件队列那条路由 client/push.py 只告警、不丢消息，
    //     由 flushQueue 发送时降级成「不适用」并在正文前加 ⚠）。
    const { meta: docMeta, missing, degraded } = degradeIfIncomplete(
      req.url === "/dingtalk" ? undefined : parsedMeta,
    );
    if (degraded) {
      log(`入队被拒（${req.url}）：声明为预测但缺少 ${missing.join("/")}（source=${source}）`);
      return send({ errcode: 400, errmsg: `prediction push missing fields: ${missing.join(",")}` }, 400);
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
          // 元数据随条目落盘：flush 时按它渲染「合约 / 预测区间 / 预测时间」标准行。
          // 落的是归一化后的值（占位词已清成空串），钉钉兼容报文一律是三项全空的告警口径。
          meta: {
            kind: docMeta.kind,
            contract: docMeta.contract,
            band: docMeta.band,
            at: docMeta.at,
          },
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

// ------------------------------------------------------------------ 启动恢复
async function recoverPersistentTasks() {
  if (!CHAT_CONTEXT) return;
  const { queued, interrupted } = CHAT_CONTEXT.recover();
  for (const turn of queued) {
    const route = routeForTurn(turn);
    if (!route) {
      CHAT_CONTEXT.record({
        ...turn,
        status: "failed",
        answer: "服务恢复时找不到原任务路由，没有重新执行。请把原需求重新发一次。",
        completedAt: Date.now(),
      });
      continue;
    }
    const item = {
      id: turn.taskId,
      groupId: turn.groupId,
      peer: turn.peer,
      account: turn.account || ACCOUNT,
      route,
      text: turn.text,
      promptText: turn.promptText || turn.text,
      resumeSessionId: turn.sessionId || "",
      resumed: turn.resumed,
      launchState: turn.launchState || "",
      mode: modeForRecovery(turn, route),
      scope: scopeForRecovery(turn, route),
      enqueuedAt: turn.enqueuedAt || Date.now(),
      startedAt: 0,
      lastStep: "等待执行空档",
      progressSent: false,
      sessionId: turn.sessionId || "",
    };
    item.progressTimer = setTimeout(() => sendAutomaticProgress(item), PROGRESS_AFTER_MS);
    chatQueue.push(item);
  }
  // running 可能已经产生副作用：只告知中断，绝不自动重跑；由用户发「继续」明确续办。
  for (const turn of interrupted) {
    const notice = `服务恢复后发现上一项处理中断：${taskSummary(turn.text)}。没有自动重跑；你发「继续」，我再核对已有进度后续办。`;
    const delivered = await sendRaw(notice, { peer: turn.peer, account: turn.account || ACCOUNT });
    CHAT_CONTEXT.markDelivered(turn.taskId, delivered, notice);
  }
  if (queued.length || interrupted.length) {
    log(`SQLite 任务恢复：重新排队 ${queued.length} 项，等待明确续办 ${interrupted.length} 项`);
  }
  if (chatQueue.length) pumpChat().catch((e) => log("恢复队列执行异常", String(e)));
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
  try {
    await recoverPersistentTasks();
  } finally {
    finishRecovery();
  }
  setInterval(() => flushQueue("timer").catch(() => {}), FLUSH_INTERVAL);
}

main().catch((e) => {
  log("启动失败", String(e?.stack || e));
  process.exit(1);
});
