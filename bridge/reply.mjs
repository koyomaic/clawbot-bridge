// reply.mjs — OpenCode JSONL 输出解析、进度描述与微信纯文本整理。
//
// 桥的 stdout 不再是给用户看的终端日志：--format json 的事件流里既有工具调用，
// 也有最终答复。只取最后一个有正文的 assistant message，避免把「查完了」「正在看」
// 等过程旁白发到微信。解析与整理均为纯函数，便于回归测试。

const TOOL_LABELS = {
  read: "读取资料",
  grep: "查找资料",
  glob: "查找资料",
  shell: "核对本机数据",
  edit: "修改文件",
  write: "写入结果",
  websearch: "检索资料",
  webfetch: "读取网页",
  codegraph_codegraph_explore: "核对代码",
};

function toolLabel(name) {
  const key = String(name || "").toLowerCase();
  return TOOL_LABELS[key] || "执行处理步骤";
}

/** 把一条 JSON 事件转成对用户可说的进度；没有可报告进展时返回空串。 */
export function progressFromEvent(event) {
  if (!event || typeof event !== "object") return "";
  if (event.type === "tool_use") return toolLabel(event.part?.tool);
  if (event.type === "text" && event.part?.text) return "整理最终答复";
  return "";
}

/**
 * 流式解析 opencode run --format json 的 JSONL。
 * 桥逐行喂入事件即可，不必把完整工具日志留在内存里；返回事件供进度提示复用。
 */
export class AgentOutputParser {
  constructor(opts = {}) {
    this.messages = new Map(); // 只保留最新正文与最近完整答复，避免所有分片无限累积
    this.lastFinishedId = ""; // 最近一个 step_finish(reason=stop) 且有正文的 message
    this.sessionId = "";
    this.lastTextId = "";
    this.lastTextIndex = -1;
    this.lastTool = null;
    this.error = "";
    this.eventCount = 0;
    this.index = 0;
    this.maxTextChars = Math.max(64, Number(opts.maxTextChars) || 131072);
    this.maxMessageChars = Math.max(32, Math.floor(this.maxTextChars / 2));
    this.droppedTextChars = 0;
  }

  get bufferedTextChars() {
    return [...this.messages.values()].reduce((n, message) => n + message.text.length, 0);
  }

  pruneMessages() {
    const keep = new Set([this.lastTextId, this.lastFinishedId]);
    for (const id of this.messages.keys()) if (!keep.has(id)) this.messages.delete(id);
  }

  push(line) {
    const s = String(line || "").trim();
    if (!s) return null;
    let event;
    try {
      event = JSON.parse(s);
    } catch {
      this.index++;
      return null;
    }
    if (!event || typeof event !== "object") {
      this.index++;
      return null;
    }
    this.eventCount++;
    this.sessionId = this.sessionId || event.sessionID || event.part?.sessionID || "";
    if (event.type === "text" && typeof event.part?.text === "string") {
      const id = event.part.messageID || "last";
      const chunk = event.part.text;
      // 空白尾 message 不是新答案，不能抹掉上一条已有正文；已有 message 中间的
      // 空白分片仍保留，避免把跨分片的单词粘在一起。
      if (chunk.trim() || this.messages.has(id)) {
        if (!this.messages.has(id)) this.messages.set(id, { text: "", truncated: false });
        const message = this.messages.get(id);
        const kept = chunk.slice(0, Math.max(0, this.maxMessageChars - message.text.length));
        message.text += kept;
        this.droppedTextChars += chunk.length - kept.length;
        if (kept.length < chunk.length) message.truncated = true;
        if (message.text.trim()) {
          this.lastTextId = id;
          this.lastTextIndex = this.index;
        }
        this.pruneMessages();
      }
    }
    if (event.type === "step_finish" && event.part?.reason === "stop" && event.part?.messageID) {
      const id = event.part.messageID;
      if (this.messages.get(id)?.text.trim()) {
        this.lastFinishedId = id;
        this.pruneMessages();
      }
    }
    if (event.type === "tool_use") {
      // 只留描述进度所需的字段；event 里可能带着数 MB 的完整工具输出。
      this.lastTool = {
        tool: event.part?.tool,
        status: event.part?.state?.status,
        index: this.index,
      };
    }
    if (event.type === "error") {
      const error = event.error || event.part?.error || {};
      const candidate = error.data?.message || error.message || event.message || event.part?.text;
      if (typeof candidate === "string" && candidate.trim()) this.error = candidate.trim().slice(0, 240);
    }
    this.index++;
    return event;
  }

  result(opts = {}) {
    let selectedId = this.lastTextId;
    if (opts.interrupted) {
      // 正常结束取最后一个 message；中断时若最后一段只是「我再核对一下」这类新开头，
      // 优先取最近一个 reason=stop 的完整答复，避免把已经形成的结论丢掉。
      if (this.messages.get(this.lastFinishedId)?.text.trim()) selectedId = this.lastFinishedId;
    }
    const text = selectedId ? this.messages.get(selectedId)?.text.trim() || "" : "";
    let lastStep = "处理过程中";
    if (this.lastTool && this.lastTool.index > this.lastTextIndex) {
      const label = toolLabel(this.lastTool.tool);
      lastStep = this.lastTool.status === "completed" ? `${label}之后、整理结论前` : `${label}时`;
    } else if (this.lastTextIndex >= 0) {
      lastStep = "整理答复时";
    }
    return {
      text,
      sessionId: this.sessionId,
      lastStep,
      eventCount: this.eventCount,
      error: this.error,
      textTruncated: Boolean(this.messages.get(selectedId)?.truncated),
    };
  }
}

/** 有界 JSONL 行缓冲：超长事件丢弃到下一换行，之后的正常事件仍可继续解析。 */
export class JsonlLineReader {
  constructor(onLine, opts = {}) {
    this.onLine = typeof onLine === "function" ? onLine : () => {};
    this.maxBytes = Math.max(1024, Number(opts.maxBytes) || 1048576);
    this.rest = "";
    this.discarding = false;
    this.droppedLines = 0;
  }

  get bufferedBytes() {
    return Buffer.byteLength(this.rest);
  }

  push(chunk) {
    const input = String(chunk ?? "");
    let offset = 0;
    while (offset < input.length) {
      const newline = input.indexOf("\n", offset);
      const end = newline < 0 ? input.length : newline;
      if (this.discarding) {
        if (newline < 0) return;
        this.discarding = false;
        offset = newline + 1;
        continue;
      }
      const piece = input.slice(offset, end);
      if (this.bufferedBytes + Buffer.byteLength(piece) > this.maxBytes) {
        this.rest = "";
        this.droppedLines++;
        if (newline < 0) {
          this.discarding = true;
          return;
        }
        // 当前完整行超限，连同换行一起丢弃，继续处理下一行。
      } else if (newline < 0) {
        this.rest += piece;
        return;
      } else {
        const line = (this.rest + piece).replace(/\r$/, "");
        this.rest = "";
        if (line.trim()) this.onLine(line);
      }
      offset = newline + 1;
    }
  }

  finish() {
    if (!this.discarding && this.rest.trim()) this.onLine(this.rest.replace(/\r$/, ""));
    this.rest = "";
    this.discarding = false;
  }
}

/** 一次性解析完整 JSONL；真实桥接流程使用上面的流式解析器。 */
export function parseAgentOutput(raw, opts = {}) {
  const parser = new AgentOutputParser();
  for (const line of String(raw || "").split(/\r?\n/)) parser.push(line);
  return parser.result(opts);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 微信不渲染 Markdown：保留内容，去掉标记，表格改成全角竖线的纯文本行。 */
export function cleanWeChatText(raw, opts = {}) {
  let text = String(raw || "").replace(/\r\n?/g, "\n");
  text = text.replace(/\x1b\[[0-9;]*m/g, "");
  text = text.replace(/^\s*```[\w-]*\s*$/gm, "");

  const lines = text.split("\n");
  const isDivider = (line) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((x) => x.trim());
  const tableRows = new Set();
  const dividerRows = new Set();
  // 只有「表头 + Markdown 分隔行 + 同列数数据」才是表格。单独出现的 | 或 ||
  // 很可能是 shell 管道、逻辑表达式，不能为了去 Markdown 标记而改动原义。
  for (let i = 1; i < lines.length; i++) {
    if (!isDivider(lines[i]) || !lines[i - 1].includes("|")) continue;
    const header = cellsOf(lines[i - 1]);
    if (header.length < 2 || cellsOf(lines[i]).length !== header.length) continue;
    tableRows.add(i - 1);
    dividerRows.add(i);
    for (let j = i + 1; j < lines.length && lines[j].includes("|"); j++) {
      if (cellsOf(lines[j]).length !== header.length) break;
      tableRows.add(j);
    }
  }
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (dividerRows.has(i)) continue;
    if (tableRows.has(i)) {
      // 首尾竖线在 Markdown 里都可省略；统一转换成微信纯文本。
      rows.push(cellsOf(line).join(" ｜ "));
      continue;
    }
    rows.push(line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^(\s*)[-*+]\s+/, "$1· "));
  }
  text = rows.join("\n");

  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1（$2）");
  text = text.replace(/`+/g, "").replace(/__/g, "").replace(/~~/g, "");
  // 星号也可能是乘法/幂运算。只清理成对且两端不粘连数字的 Markdown 强调，
  // 因而 2*3*4、2**10、2 ** 3 ** 4 都保持原样，**重点** 与 *重点* 仍转纯文本。
  text = text.replace(/(?<!\d)\*\*(\S(?:[^*\n]*\S)?)\*\*(?!\d)/g, "$1");
  text = text.replace(/(?<!\d)\*([^\s*](?:[^*\n]*[^\s*])?)\*(?!\d)/g, "$1");

  // 路由名只在日志出现。模型偶尔自报家门时，去掉句首标签与自我介绍，不动正文里的品种名。
  const labelSources = (opts.labels || []).filter(Boolean).map((label) =>
    // 「FG 玻璃」也覆盖模型写成「FG玻璃」的无空格变体。
    escapeRegExp(label).replace(/\s+/g, "\\s*")
  );
  for (const e of labelSources) {
    text = text.replace(new RegExp(`^\\s*(?:【${e}】|\\[${e}\\]|${e}[：:])\\s*`), "");
    text = text.replace(new RegExp(`^\\s*(?:我是|我作为|这里是)\\s*(?:你的)?${e}(?:助手|研究员)?[，,：:]?\\s*`), "");
  }
  text = text.replace(/^\s*(?:我是|我作为|这里是)\s*(?:你的)?[\w\u4e00-\u9fff -]{0,40}?(?:助手|研究员|agent)[，,：:]?\s*/i, "");
  // 内部身份标签可能出现在答复末尾。已知路由名/agent ID 精确匹配，也兼容无冒号、
  // 「内部/负责/作答」等前缀及括号后缀；只删除独立身份行，不碰正文中的品种名。
  const identityValue = labelSources.length ? `(?:${labelSources.join("|")}|[\\w.-]+)` : `[\\w.-]+`;
  const identityActor = `(?:(?:作答|处理|执行|负责)\\s*(?:(?:agent|助手|研究员|模型)\\s*)?|(?:agent|助手|研究员|模型)\\s*)`;
  const identityLine = new RegExp(
    `^\\s*(?:(?:内部|本次|当前)\\s*)?${identityActor}(?:[：:]\\s*)?${identityValue}` +
    `(?:\\s*[（(][^）)\\n]{0,20}[）)])?\\s*[。.!！；;]*\\s*$`,
    "i",
  );
  text = text.split("\n").filter((line) => !identityLine.test(line)).join("\n");

  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 最终答复过长时保留开头的结论，不再取 stdout 的末尾。 */
export function limitReply(raw, max = 3000) {
  const text = String(raw || "").trim();
  const limit = Math.max(300, Number(max) || 3000);
  if (text.length <= limit) return text;
  const note = "\n…（内容较长，后半部分未发）";
  let cut = limit - note.length;
  const newline = text.lastIndexOf("\n", cut);
  if (newline > Math.floor(cut * 0.7)) cut = newline;
  return text.slice(0, cut).trimEnd() + note;
}

/** 截断正文时为中断/失败说明预留空间，不能最后把安全提示本身截没。 */
export function limitReplyWithNotice(raw, notice, max = 3000) {
  const limit = Math.max(300, Number(max) || 3000);
  const suffix = String(notice || "").trim();
  if (!suffix) return limitReply(raw, limit);
  if (!String(raw || "").trim()) return limitReply(suffix, limit);
  const bodyLimit = Math.max(300, limit - suffix.length - 2);
  const combined = `${limitReply(raw, bodyLimit)}\n\n${suffix}`;
  // 极小自定义上限下也优先保留状态与原因，而不是把它截掉。
  return combined.length <= limit ? combined : limitReply(suffix, limit);
}

/** 失败时只摘一行可读原因；绝不把整段 JSONL 或堆栈发给用户。 */
export function briefError(stderr, fallback = "处理没有完成") {
  const clean = String(stderr || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !/^\s*at\s+/.test(x) && !/^\s*\d{4}-\d{2}-\d{2}T/.test(x));
  return (clean.at(-1) || fallback).slice(0, 240);
}
