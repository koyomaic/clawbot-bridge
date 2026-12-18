// chat-context.mjs — 微信问答的 SQLite 任务/对话存储与短期续接上下文。
//
// 受理、运行、session、终答与送达状态都持久化；内存数组只用于健康页展示最近几轮。
// 同一路由 30 分钟内复用 OpenCode session；换路由只带已送达的近期摘要。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function routeKey(route) {
  return `${route?.repo || ""}\n${route?.agent || ""}`;
}

function cleanRoute(route = {}) {
  return {
    label: String(route?.label || ""),
    repo: String(route?.repo || ""),
    agent: String(route?.agent || ""),
    ...(Array.isArray(route?.match) ? { match: route.match.map(String) } : {}),
  };
}

function cleanTurn(turn, opts = {}) {
  const legacy = Boolean(opts.legacy);
  const now = legacy ? 0 : Date.now();
  const route = cleanRoute(turn.route);
  const startedAt = Number(turn.startedAt || turn.enqueuedAt || turn.completedAt || now);
  const completedAt = Number(turn.completedAt || turn.startedAt || turn.enqueuedAt || now);
  return {
    taskId: String(turn.taskId || ""),
    peer: String(turn.peer || ""),
    account: String(turn.account || ""),
    groupId: String(turn.groupId || ""),
    routeKey: String(turn.routeKey || routeKey(route)),
    route,
    text: String(turn.text || ""),
    promptText: String(turn.promptText || turn.text || ""),
    scope: String(turn.scope || ""),
    answer: String(turn.answer || ""),
    sessionId: String(turn.sessionId || ""),
    resumed: Boolean(turn.resumed),
    // started = 已调用过 agent；not-started = 明确因等锁未启动。空值是旧记录/未知，续办须保守处理。
    launchState: turn.launchState === "started" || turn.launchState === "not-started" ? turn.launchState : "",
    // 旧记录缺 mode 时保留未知，由续办逻辑从原请求推断，不能擅自降级成 chat。
    mode: turn.mode === "run" || turn.mode === "chat" ? turn.mode : "",
    status: String(turn.status || (turn.answer ? "success" : "failed")),
    // 旧记录不知道是否送达时按未送达处理：宁可重发已有文字，也不重复执行原操作。
    delivered: legacy && turn.delivered == null ? false : turn.delivered !== false,
    enqueuedAt: Number(turn.enqueuedAt || turn.startedAt || turn.completedAt || now),
    startedAt,
    completedAt,
    updatedAt: Number(turn.updatedAt || now),
    revision: Math.max(0, Number(turn.revision) || 0),
  };
}

function fromRow(row) {
  let route = {};
  try { route = JSON.parse(row.route_json || "{}"); } catch {}
  return {
    id: Number(row.id),
    taskId: row.task_id || "",
    peer: row.peer,
    account: row.account || "",
    groupId: row.group_id,
    routeKey: row.route_key,
    route,
    text: row.text,
    promptText: row.prompt_text || row.text,
    scope: row.scope || "",
    answer: row.answer,
    sessionId: row.session_id,
    resumed: Boolean(row.resumed),
    launchState: row.launch_state || "",
    mode: row.mode,
    status: row.status,
    delivered: Boolean(row.delivered),
    enqueuedAt: Number(row.enqueued_at || row.started_at || 0),
    startedAt: Number(row.started_at || 0),
    completedAt: Number(row.completed_at || 0),
    updatedAt: Number(row.updated_at || 0),
    revision: Number(row.revision || 0),
  };
}

const COLUMNS = [
  "task_id", "peer", "account", "group_id", "route_key", "route_json", "text", "prompt_text", "scope", "answer",
  "session_id", "resumed", "launch_state", "mode", "status", "delivered", "enqueued_at", "started_at", "completed_at", "updated_at", "revision",
];

export class ChatContext {
  constructor(file, opts = {}) {
    this.file = file;
    this.windowMs = Number(opts.windowMs) || 30 * 60 * 1000;
    this.maxTurns = Math.max(4, Number(opts.maxTurns) || 20);
    this.turns = [];
    this.lockDb = null;
    this.closed = false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (opts.exclusive) this.acquireInstanceLock();
    // 先按 0600 建库，避免原请求和答复在创建瞬间使用宽松 umask。
    const fd = fs.openSync(file, "a", 0o600);
    fs.closeSync(fd);
    fs.chmodSync(file, 0o600);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    // 建表、补列、回填和索引必须处于同一写事务：并发首次打开时，另一进程
    // 不能读到“旧表结构”后重复 ALTER TABLE，也不能提前看到半套 schema。
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS chat_turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          peer TEXT NOT NULL,
          group_id TEXT NOT NULL,
          route_key TEXT NOT NULL,
          route_json TEXT NOT NULL,
          text TEXT NOT NULL,
          answer TEXT NOT NULL,
          session_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          delivered INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          completed_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      this.ensureColumns();
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_turns_task_id
          ON chat_turns(task_id) WHERE task_id <> '';
        CREATE INDEX IF NOT EXISTS idx_chat_turns_peer_time
          ON chat_turns(peer, completed_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_chat_turns_route_time
          ON chat_turns(peer, route_key, completed_at DESC, id DESC);
      `);
    });
    this.insertStatement = this.db.prepare(`
      INSERT INTO chat_turns (${COLUMNS.join(", ")})
      VALUES (${COLUMNS.map(() => "?").join(", ")})
    `);
    this.secureFiles();
    this.migrateJson();
    this.refreshTurns();
  }

  /** 可选的跨进程单实例锁；崩溃时由 OS/SQLite 自动释放，不留 stale pid 文件。 */
  acquireInstanceLock() {
    const file = `${this.file}.instance`;
    const fd = fs.openSync(file, "a", 0o600);
    fs.closeSync(fd);
    fs.chmodSync(file, 0o600);
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout = 100; PRAGMA journal_mode = WAL; PRAGMA locking_mode = EXCLUSIVE;");
      db.exec("CREATE TABLE IF NOT EXISTS instance_lock (id INTEGER PRIMARY KEY CHECK (id = 1));");
      db.exec("BEGIN EXCLUSIVE");
      this.lockDb = db;
      for (const suffix of ["", "-wal", "-shm"]) {
        try { fs.chmodSync(`${file}${suffix}`, 0o600); } catch {}
      }
    } catch (e) {
      try { db.close(); } catch {}
      const error = new Error(`另一个桥实例正在使用 ${this.file}，或实例锁不可用：${e.message}`);
      error.code = "BRIDGE_INSTANCE_LOCKED";
      throw error;
    }
  }

  ensureColumns() {
    const existing = new Set(this.db.prepare("PRAGMA table_info(chat_turns)").all().map((row) => row.name));
    const additions = {
      task_id: "TEXT NOT NULL DEFAULT ''",
      account: "TEXT NOT NULL DEFAULT ''",
      prompt_text: "TEXT NOT NULL DEFAULT ''",
      scope: "TEXT NOT NULL DEFAULT ''",
      resumed: "INTEGER NOT NULL DEFAULT 0",
      launch_state: "TEXT NOT NULL DEFAULT ''",
      enqueued_at: "INTEGER NOT NULL DEFAULT 0",
      updated_at: "INTEGER NOT NULL DEFAULT 0",
      revision: "INTEGER NOT NULL DEFAULT 0",
    };
    for (const [name, type] of Object.entries(additions)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE chat_turns ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("UPDATE chat_turns SET enqueued_at = started_at WHERE enqueued_at = 0");
    this.db.exec("UPDATE chat_turns SET updated_at = completed_at WHERE updated_at = 0");
    this.db.exec("UPDATE chat_turns SET task_id = 'legacy-' || id WHERE task_id = ''");
  }

  secureFiles() {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try { fs.chmodSync(`${this.file}${suffix}`, 0o600); } catch {}
    }
  }

  values(turn) {
    return [
      turn.taskId, turn.peer, turn.account, turn.groupId, turn.routeKey, JSON.stringify(turn.route),
      turn.text, turn.promptText, turn.scope, turn.answer, turn.sessionId, turn.resumed ? 1 : 0,
      turn.launchState, turn.mode, turn.status, turn.delivered ? 1 : 0,
      turn.enqueuedAt, turn.startedAt, turn.completedAt, turn.updatedAt, turn.revision,
    ];
  }

  insert(turn) {
    this.insertStatement.run(...this.values(turn));
  }

  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }

  refreshTurns() {
    this.turns = this.db.prepare("SELECT * FROM chat_turns ORDER BY id DESC LIMIT ?")
      .all(this.maxTurns).reverse().map(fromRow);
  }

  /** 一次性导入旧版 JSON；原文件保留。结构异常时不写迁移完成标记。 */
  migrateJson() {
    const jsonFile = this.file.replace(/\.(?:sqlite3?|db)$/i, "") + ".json";
    let turns = [];
    let exists = true;
    try {
      const doc = JSON.parse(fs.readFileSync(jsonFile, "utf-8"));
      if (doc?.version !== 1 || !Array.isArray(doc.turns)) {
        throw new Error("旧对话上下文必须是 {version:1, turns:[...]}");
      }
      if (doc.turns.some((turn) => !turn || typeof turn !== "object" || Array.isArray(turn) || typeof turn.text !== "string")) {
        throw new Error("旧对话上下文含无效任务记录");
      }
      turns = doc.turns;
    } catch (e) {
      if (e?.code === "ENOENT") exists = false;
      else throw new Error(`旧对话上下文迁移失败：${e.message}`);
    }
    this.transaction(() => {
      // 多进程同时首次打开时，拿到写事务后必须重查，不能靠事务外检查。
      if (this.db.prepare("SELECT value FROM chat_meta WHERE key = 'json_migrated'").get()) return;
      if (exists) turns.forEach((turn, index) => this.insert(cleanTurn({ ...turn, taskId: turn.taskId || `legacy-${index}` }, { legacy: true })));
      this.db.prepare("INSERT INTO chat_meta(key, value) VALUES ('json_migrated', ?)")
        .run(new Date().toISOString());
    });
    this.secureFiles();
  }

  fresh(turn, now = Date.now()) {
    const at = Number(turn?.completedAt || turn?.startedAt || 0);
    return at > 0 && now - at >= 0 && now - at <= this.windowMs;
  }

  recent(peer, now = Date.now(), limit = 50) {
    return this.db.prepare(`
      SELECT * FROM chat_turns
      WHERE peer = ? AND status <> 'superseded'
      ORDER BY completed_at DESC, id DESC LIMIT ?
    `).all(peer, Math.max(1, limit)).map(fromRow).filter((turn) => this.fresh(turn, now));
  }

  latest(peer, now = Date.now()) {
    return this.recent(peer, now)[0] || null;
  }

  /** 新提问只自动续接同路由最新终态；失败/未送达会阻断更早会话，尚未执行的 queued 不会。 */
  continuable(peer, route, now = Date.now(), excludeTaskId = "") {
    const row = this.db.prepare(`
      SELECT * FROM chat_turns
      WHERE peer = ? AND route_key = ? AND (? = '' OR task_id <> ?)
        AND status <> 'queued'
      ORDER BY completed_at DESC, id DESC LIMIT 1
    `).get(peer, routeKey(route), String(excludeTaskId), String(excludeTaskId));
    const turn = row ? fromRow(row) : null;
    return turn?.status === "success" && turn.delivered && turn.sessionId && this.fresh(turn, now) ? turn : null;
  }

  /** 最新任务组恢复未完成分支；成功未送达的补发资格不被后续任务组或展示条数覆盖。 */
  resumableGroup(peer, now = Date.now()) {
    // 不能用 recent() 的 50 条展示窗口：第 51 条仍可能处于有效期且等待补发。
    // 直接在 SQLite 限定同一个 30 分钟窗口，再取最新终态任务组与全部未送达成功答复。
    const terminal = this.db.prepare(`
      SELECT * FROM chat_turns
      WHERE peer = ? AND status NOT IN ('superseded', 'queued', 'running')
        AND COALESCE(NULLIF(completed_at, 0), started_at) >= ?
        AND COALESCE(NULLIF(completed_at, 0), started_at) <= ?
      ORDER BY completed_at DESC, id DESC
    `).all(peer, now - this.windowMs, now).map(fromRow);
    if (!terminal.length) return [];
    const newest = terminal[0];
    const group = newest.groupId || `task:${newest.taskId || newest.id}`;
    const unfinished = terminal.filter((turn) => {
      const sameGroup = (turn.groupId || `task:${turn.taskId || turn.id}`) === group;
      return sameGroup && ["partial", "failed", "interrupted"].includes(turn.status);
    });
    const undelivered = terminal.filter((turn) =>
      turn.status === "success" && turn.delivered === false && Boolean(turn.answer)
    );
    const seen = new Set();
    return [...undelivered, ...unfinished]
      .sort((a, b) => a.id - b.id)
      .filter((turn) => {
        if (seen.has(turn.id)) return false;
        seen.add(turn.id);
        return true;
      });
  }

  /** 原任务组的全部路由，包括已成功且已送达的分支；供续办恢复原始分仓边界。 */
  taskFamily(turn) {
    const rows = turn?.groupId
      ? this.db.prepare("SELECT * FROM chat_turns WHERE peer = ? AND group_id = ? ORDER BY id").all(turn.peer, turn.groupId)
      : this.db.prepare("SELECT * FROM chat_turns WHERE peer = ? AND task_id = ? ORDER BY id").all(turn?.peer || "", turn?.taskId || "");
    return rows.map(fromRow);
  }

  /** 换路由时直接查 SQLite，其他 peer 的新消息不会挤掉当前 peer 的可恢复上下文。 */
  history(peer, opts = {}) {
    const now = opts.now || Date.now();
    const limit = Math.max(1, Number(opts.limit) || 4);
    return this.recent(peer, now).filter((turn) =>
      turn.answer && turn.delivered && ["success", "partial"].includes(turn.status) &&
      turn.groupId !== opts.excludeGroup &&
      (!opts.excludeSessionId || turn.sessionId !== opts.excludeSessionId)
    ).slice(0, limit).reverse();
  }

  /** 受理即落库；可选地在同一事务里把被续办的旧任务标记为已接替。 */
  accept(items, supersedeTurns = []) {
    this.transaction(() => {
      for (const item of items) {
        const clean = cleanTurn({
          ...item,
          answer: "",
          sessionId: item.resumeSessionId || "",
          status: "queued",
          delivered: false,
          startedAt: item.enqueuedAt,
          completedAt: item.enqueuedAt,
          updatedAt: Date.now(),
        });
        if (!clean.taskId) throw new Error("持久化任务缺少 taskId");
        this.insert(clean);
      }
      const supersede = this.db.prepare(`
        UPDATE chat_turns SET status = 'superseded', updated_at = ?, revision = revision + 1
        WHERE task_id = ? AND peer = ? AND status = ? AND revision = ?
      `);
      for (const expected of supersedeTurns.filter(Boolean)) {
        // 调用方必须传入此前实际读到的完整快照。状态和单调版本任一变化都整批回滚，
        // 因而两条并发「继续」即使读过同一候选，也只有一条能创建 successor。
        if (typeof expected === "string" || !expected?.taskId || !expected?.status || !Number.isInteger(expected?.revision)) {
          throw new Error("续办接替缺少旧任务状态/版本快照");
        }
        const result = supersede.run(
          Date.now(), String(expected.taskId), String(expected.peer || ""),
          String(expected.status), expected.revision,
        );
        if (result.changes !== 1) {
          const error = new Error(`旧任务已被其他续办或状态更新接替：${expected.taskId}`);
          error.code = "RESUME_SUPERSEDE_CONFLICT";
          throw error;
        }
      }
    });
    this.refreshTurns();
    this.secureFiles();
  }

  markRunning(taskId, startedAt = Date.now()) {
    this.db.prepare(`
      UPDATE chat_turns SET status = 'running', started_at = ?, completed_at = ?, updated_at = ?, revision = revision + 1
      WHERE task_id = ? AND status = 'queued'
    `).run(startedAt, startedAt, startedAt, String(taskId));
    this.refreshTurns();
  }

  saveSession(taskId, sessionId) {
    if (!sessionId) return;
    this.db.prepare("UPDATE chat_turns SET session_id = ?, updated_at = ?, revision = revision + 1 WHERE task_id = ?")
      .run(String(sessionId), Date.now(), String(taskId));
  }

  markDelivered(taskId, delivered, answer = null) {
    this.db.prepare(`
      UPDATE chat_turns SET delivered = ?, answer = CASE WHEN ? IS NULL THEN answer ELSE ? END,
        updated_at = ?, revision = revision + 1 WHERE task_id = ?
    `).run(delivered ? 1 : 0, answer == null ? null : String(answer), answer == null ? null : String(answer), Date.now(), String(taskId));
    this.refreshTurns();
  }

  /** 重启只自动恢复 queued；running 一律标记 interrupted，等待用户明确续办。 */
  recover(now = Date.now()) {
    let queued = [];
    let interrupted = [];
    this.transaction(() => {
      queued = this.db.prepare("SELECT * FROM chat_turns WHERE status = 'queued' ORDER BY id").all().map(fromRow);
      const running = this.db.prepare("SELECT * FROM chat_turns WHERE status = 'running' ORDER BY id").all().map(fromRow);
      const update = this.db.prepare(`
        UPDATE chat_turns SET status = 'interrupted', delivered = 0, completed_at = ?, updated_at = ?, revision = revision + 1
        WHERE task_id = ? AND status = 'running'
      `);
      for (const turn of running) update.run(now, now, turn.taskId);
      interrupted = running.map((turn) => ({
        ...turn,
        status: "interrupted",
        delivered: false,
        completedAt: now,
        updatedAt: now,
        revision: turn.revision + 1,
      }));
    });
    this.refreshTurns();
    return { queued, interrupted };
  }

  record(turn) {
    const clean = cleanTurn({ ...turn, updatedAt: Date.now() });
    if (clean.taskId) {
      const result = this.db.prepare(`
        UPDATE chat_turns SET peer = ?, account = ?, group_id = ?, route_key = ?, route_json = ?,
          text = ?, prompt_text = ?, scope = ?, answer = ?, session_id = ?, resumed = ?, launch_state = ?, mode = ?, status = ?, delivered = ?,
          enqueued_at = ?, started_at = ?, completed_at = ?, updated_at = ?, revision = revision + 1
        WHERE task_id = ?
      `).run(...this.values(clean).slice(1, -1), clean.taskId);
      if (!result.changes) this.insert(clean);
    } else {
      this.insert(clean);
    }
    this.refreshTurns();
    this.secureFiles();
    return clean;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } finally {
      if (this.lockDb) {
        try { this.lockDb.exec("ROLLBACK"); } catch {}
        try { this.lockDb.close(); } catch {}
      }
    }
  }
}

/** 拼进 prompt 的跨路由上下文；不向上下文暴露 agent 名称，也不注入整段长期档案。 */
export function contextPrompt(turns) {
  if (!turns?.length) return "";
  const body = turns.map((turn) =>
    `你：${String(turn.text || "").slice(0, 2000)}\n此前答复：${String(turn.answer || "").slice(0, 3000)}`
  ).join("\n\n");
  return (
    "【最近几轮对话，仅用于理解指代与承接，不要复述】\n" +
    body +
    "\n【最近几轮对话结束】\n" +
    "当前消息优先；如果它是在追问，就直接接着回答，不要重新盘点环境或翻桥日志。\n\n"
  );
}
