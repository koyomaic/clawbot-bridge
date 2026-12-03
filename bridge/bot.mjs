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
    const r = await client.sendText(ACCOUNT, PEER, part);
    if (!r || r.success === false) {
      log("sendText 失败", JSON.stringify(r));
      return false;
    }
    await new Promise((res) => setTimeout(res, CFG.send_interval_ms || 600));
  }
  return true;
}

// ------------------------------------------------------------------ 队列 flush
async function flushQueue(reason) {
  const cap = await canReply();
  const files = fs.readdirSync(PENDING).filter((f) => f.endsWith(".json")).sort();
  if (!cap.ok) {
    if (files.length) log(`flush 跳过（${cap.reason}），积压 ${files.length} 条`);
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
    if (!(await sendRaw(body))) break;
    fs.renameSync(fp, path.join(SENT, f));
    sent++;
    log(`flush 已发 ${f}（${doc.source || "-"}）`);
  }
  if (sent) log(`flush 完成 ${sent} 条（触发：${reason}）`);
  return { sent };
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

function pickRoute(text) {
  const t = String(text || "").toLowerCase();
  for (const r of ROUTES) {
    if ((r.match || []).some((k) => t.includes(String(k).toLowerCase()))) return r;
  }
  // 没命中关键词 → 交给兜底助手，**不拒答**。
  //
  // 2026-12-03 的教训不是「不该兜底」，而是「兜底目标选错了」：早期版本把认不出的消息
  // 甩给某个业务研判 agent，结果一句「hi」拉起一次完整跑批——白烧 token、占住互斥锁、
  // 还触发了业务侧未授权的写操作。正确解法是兜底给一个与业务仓无关的通用助手：
  // 它照样什么都能答、能动，但不会污染业务数据。
  return FALLBACK;
}

const GREETING = CFG.greeting_pattern
  ? new RegExp(CFG.greeting_pattern, "i")
  : /^(hi|hello|hey|yo|ping|test|ok|早|早安|早上好|你好|您好|在吗|在么|在不在|测试|激活|收到)[\s!！。.~]*$/i;

let busy = false;
// 问答串行队列：兜底会接住所有消息，所以并发提问是常态 —— 排队处理，而不是回「稍后再问」
const chatQueue = [];

function runAgent(route, userText) {
  return new Promise((resolve) => {
    const promptFile = path.join("/tmp", `clawbot-prompt-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.md`);
    // 每条路由可以自带 prompt_suffix / timeout / model；兜底助手默认不禁任何动作
    // （业务路由的默认后缀里有「不要提交 git」，兜底助手不该继承这条）
    const suffix =
      route.prompt_suffix ||
      (route === FALLBACK
        ? "要求：中文；结论给人话 + 裸数字；你实际做了什么动作（改了哪个文件、跑了什么命令、提交了什么）要交代清楚；查不到或跑失败照实说并给出试过的路径，不要编造；默认 800 字以内（微信聊天，别贴长表格/代码块）。\n"
        : CFG.prompt_suffix ||
          "要求：结论给人话 + 裸数字；数据缺失显式披露，不要编造；不要提交 git；回复控制在 800 字以内（聊天消息，不要贴长表格/代码块）。\n");
    const timeout = route.chat_timeout || CHAT_TIMEOUT;
    const model = route.model || CFG.model;
    fs.writeFileSync(
      promptFile,
      (CFG.prompt_prefix || "用户在即时通讯里问：\n\n") + userText + "\n\n" + suffix,
    );
    const inner =
      `cd ${JSON.stringify(route.repo)} && timeout ${timeout} ${AGENT_BIN} run ` +
      `--agent ${route.agent} --auto --archived --standalone ` +
      (model ? `--model ${model} ` : "") +
      `--title ${JSON.stringify(route.label || "chat")} "$(cat ${promptFile})"`;
    // 等锁默认 10 分钟：定时跑批可能要跑十几分钟，等它比直接失败更符合「不拒答」
    const child = spawn("flock", ["-w", String(CFG.lock_wait_sec || 600), LOCK_FILE, "/bin/bash", "-c", inner], {
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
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
    let cur = "空闲";
    try { cur = fs.readFileSync(BUSY_FILE, "utf-8").trim(); } catch {}
    const cap = await canReply();
    return (
      `桥接状态\n账户：${ACCOUNT || "未登录"}\n回复上下文：${cap.ok ? "可用" : cap.reason}\n` +
      `播报队列：待发 ${pend} / 已发 ${sentN}\n互斥锁：${cur}\n可用内存：${Math.round(memAvailableKB() / 1024)} MB`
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
    lines.push("\n提示：微信 ClawBot 只能回复不能主动推，每天给机器人发一条消息（比如「早」）当天播报才发得出去。");
    return lines.join("\n");
  }

  return null;
}

// ------------------------------------------------------------------ 消息入口
client.on("message", async (msg) => {
  if (!msg || !msg.text) return;
  savePeer(msg.from, msg.accountId);
  ACCOUNT = msg.accountId;
  log(`收到消息 from=${msg.from}: ${String(msg.text).slice(0, 80)}`);

  // 收到消息 = 上下文刷新，先把积压的定时播报补发出去
  flushQueue("收到用户消息").catch((e) => log("flush 异常", String(e)));

  const cmd = await handleCommand(msg.text);
  if (cmd) {
    await sendRaw(cmd);
    return;
  }

  const route = pickRoute(msg.text);
  if (!route) {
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
  chatQueue.push({ route, text: String(msg.text) });
  const pos = chatQueue.length;
  const mem = memAvailableKB();
  const holder = lockHolder();
  const notes = [];
  if (pos > 1) notes.push(`前面还有 ${pos - 1} 条在处理`);
  if (mem < MIN_MEM_KB) notes.push(`本机可用内存只剩 ${Math.round(mem / 1024)}MB，会偏慢`);
  if (holder) notes.push(`定时跑批「${holder}」占着互斥锁，要排队等它`);
  await sendRaw(
    `收到 → ${route.label || route.agent} 处理中，通常 1~5 分钟，跑完直接回你。` +
      (notes.length ? `\n（${notes.join("；")}）` : ""),
  );
  pumpChat().catch((e) => log("pumpChat 异常", String(e)));
});

// 当前持有全局跑批锁的任务名（没有则 null）
function lockHolder() {
  try {
    return fs.readFileSync(BUSY_FILE, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

// 串行处理问答队列：一条跑完再跑下一条（本机内存小，且与定时跑批共用一把锁）
async function pumpChat() {
  if (busy) return;
  const item = chatQueue.shift();
  if (!item) return;
  const { route, text } = item;
  busy = true;
  const t0 = Date.now();
  try {
    const { code, out } = await runAgent(route, text);
    const secs = Math.round((Date.now() - t0) / 1000);
    const body = (out || "").trim();
    const tag = route.label || route.agent;
    if (code === 124) {
      await sendRaw(`${tag} 超时被杀（用时 ${secs}s）。问题可以拆小一点再问，或发「状态」看本机负载。`);
    } else if (code !== 0) {
      await sendRaw(`${tag} 执行失败（退出码 ${code}，用时 ${secs}s）。输出末段：\n${body.slice(-1200) || "(无输出)"}`);
    } else {
      await sendRaw(`${tag}（用时 ${secs}s）\n\n${body.slice(-(CFG.reply_tail || 3000)) || "(无输出)"}`);
    }
  } catch (e) {
    await sendRaw(`${route.label || route.agent} 处理异常：${String(e?.message || e)}`);
  } finally {
    busy = false;
  }
  flushQueue("问答结束").catch(() => {});
  if (chatQueue.length) pumpChat().catch((e) => log("pumpChat 异常", String(e)));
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
    let doc = {};
    try { doc = JSON.parse(raw || "{}"); } catch {}

    // 三种入参形态：
    //   A) 本桥原生：{title, text, source}
    //   B) 钉钉自定义机器人 webhook：{msgtype:"markdown", markdown:{title,text}} / {msgtype:"text", text:{content}}
    //   C) 纯字符串 body（当 text 处理）
    let title = doc.title || "";
    let text = typeof doc === "string" ? doc : doc.text || "";
    if (!text && doc.msgtype === "markdown" && doc.markdown) {
      title = title || doc.markdown.title || "";
      text = doc.markdown.text || "";
    } else if (!text && doc.msgtype === "text" && doc.text) {
      text = typeof doc.text === "string" ? doc.text : doc.text.content || "";
    } else if (!text && typeof raw === "string" && raw.trim() && raw.trim()[0] !== "{") {
      text = raw;
    }
    const source = doc.source || (req.url === "/dingtalk" ? "dingtalk-shim" : "http");

    if (!String(text).trim()) return send({ errcode: 0, errmsg: "empty ignored" });

    const name =
      new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14) +
      "-" + Math.random().toString(16).slice(2, 8) + ".json";
    fs.writeFileSync(
      path.join(PENDING, name),
      JSON.stringify(
        {
          id: name,
          created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
          source,
          title: String(title).slice(0, 120),
          text: String(text).slice(0, CFG.max_text || 3800),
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
