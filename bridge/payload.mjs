// HTTP 入队接口的报文解析 —— 单独成模块只有一个理由：**可测**。
//
// 2026-12-03 线上真出过这个 bug：钉钉 text 报文是 {"msgtype":"text","text":{"content":"..."}},
// 旧实现直接 `doc.text || ""` 取值，拿到的是**对象**，后面 `String(text)` 就把它变成
// 字面量 "[object Object]" 进了队列、发到了微信上。而且接口仍然回 errcode:0，
// 调用方以为成功了 —— 静默的数据损坏，最难查的那类。
//
// 这里的口径：任何非字符串的 text 都必须被明确地解开或明确地拒绝，绝不允许
// 靠 String() 兜底。

/** 从对象里安全取字符串字段 */
function str(v) {
  return typeof v === "string" ? v : "";
}

/**
 * 播报元数据（合约号 / 预测区间 / 预测时间）。
 *
 * 只认原生报文里的 `meta` 对象，且每个字段只收字符串或数字：
 *   · 不认顶层同名字段 —— 钉钉/外部 webhook 里 `at`、`contract` 这类键名很常见
 *     （`at` 往往是时间戳），认了就等于让外部报文往微信里塞一个假的「预测时间」。
 *   · 不做任何类型兜底（拒绝 String() 糊过去），非字符串/数字一律当没有。
 * 真正的校验与渲染在 bridge/push-meta.mjs，这里只负责把形状取出来。
 */
function metaOf(doc) {
  const m = doc && typeof doc.meta === "object" && doc.meta && !Array.isArray(doc.meta) ? doc.meta : {};
  const pick = (k) => {
    const v = m[k];
    return typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : "";
  };
  return { kind: pick("kind"), contract: pick("contract"), band: pick("band"), at: pick("at") };
}

/**
 * 解析 POST /push 与 POST /dingtalk 的报文。
 *
 * 支持四种形态：
 *   A) 本桥原生      {title, text, source, file?}  file=附件绝对路径（bot.mjs 白名单校验）
 *   B) 钉钉 text     {msgtype:"text", text:{content}}
 *   C) 钉钉 markdown {msgtype:"markdown", markdown:{title, text}}
 *   D) 钉钉 link / actionCard / feedCard（取标题+正文拼一段可读文本）
 *   E) 纯字符串 body（JSON 字符串字面量，或非 JSON 的裸文本）
 *
 * @param {string} raw 原始请求体
 * @param {string} [defaultSource] 没有 source 字段时用的来源标记
 * @returns {{title: string, text: string, source: string, file: string, meta: object, rejected: string|null}}
 *   rejected 非空表示报文没法解析成文本，调用方应当记日志（不要静默丢弃）。
 *   meta 是播报元数据（kind/contract/band/at），只来自原生报文的 meta 对象；没有就是全空，
 *   由 bridge/push-meta.mjs 归一化成「三项不适用」的告警口径。
 */
export function parsePushPayload(raw, defaultSource = "http") {
  // parsed 与 doc 分开记：JSON.parse("null") 成功但返回 null，
  // 只用 `doc === null` 判断会把它错当成「解析失败」而去走裸文本分支。
  let doc;
  let parsed = false;
  try {
    doc = JSON.parse(raw == null ? "" : String(raw));
    parsed = true;
  } catch {
    parsed = false;
  }

  // E) JSON 解析不出来：不是 `{`/`[` 开头就当裸文本收（curl -d 'hello' 这种）
  if (!parsed) {
    const body = String(raw ?? "").trim();
    if (!body) return { title: "", text: "", source: defaultSource, rejected: "empty body" };
    if (body[0] === "{" || body[0] === "[") {
      return { title: "", text: "", source: defaultSource, rejected: "malformed JSON" };
    }
    return { title: "", text: body, source: defaultSource, rejected: null };
  }

  // E') JSON 字符串字面量："hello"
  if (typeof doc === "string") {
    return { title: "", text: doc, source: defaultSource, rejected: null };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      title: "",
      text: "",
      source: defaultSource,
      rejected: `unsupported JSON payload: ${doc === null ? "null" : Array.isArray(doc) ? "array" : typeof doc}`,
    };
  }

  let title = str(doc.title);
  let text = "";
  // 附件路径：只有原生报文（A 分支）认，钉钉兼容载荷一概忽略 —— 附件是本机文件，
  // 外部 webhook 不应该能指定服务器上的路径。
  let file = "";

  // A) 原生：text 是字符串
  if (typeof doc.text === "string") {
    text = doc.text;
    file = str(doc.file);
  } else if (doc.text && typeof doc.text === "object") {
    // B) 钉钉 text：{content} —— 就是上面那个 bug 的位置，别再用 String() 糊过去
    text = str(doc.text.content) || str(doc.text.text);
    title = title || str(doc.text.title);
  }

  // C) 钉钉 markdown
  if (!text && doc.markdown && typeof doc.markdown === "object") {
    title = title || str(doc.markdown.title);
    text = str(doc.markdown.text);
  }

  // D) 钉钉 link / actionCard / feedCard：结构各异，统一拼成可读文本
  if (!text && doc.link && typeof doc.link === "object") {
    title = title || str(doc.link.title);
    text = [str(doc.link.text), str(doc.link.messageUrl) && `详情：${doc.link.messageUrl}`].filter(Boolean).join("\n");
  }
  if (!text && doc.actionCard && typeof doc.actionCard === "object") {
    const ac = doc.actionCard;
    title = title || str(ac.title);
    const btns = Array.isArray(ac.btns)
      ? ac.btns.map((b) => (b && typeof b === "object" ? `[${str(b.title)}](${str(b.actionURL)})` : str(b))).filter(Boolean)
      : [];
    text = [str(ac.text), ...btns].filter(Boolean).join("\n");
  }
  if (!text && doc.feedCard && Array.isArray(doc.feedCard.links)) {
    text = doc.feedCard.links
      .map((l) => (l && typeof l === "object" ? `· ${str(l.title) || "(无标题)"}${str(l.messageURL) ? ` ${l.messageURL}` : ""}` : ""))
      .filter(Boolean)
      .join("\n");
  }

  // 兜底：msgtype 认不出来，但报文里有别的字符串字段可用
  if (!text) {
    const guess = ["content", "message", "body", "msg"].map((k) => str(doc[k])).find(Boolean);
    if (guess) text = guess;
  }

  const source = str(doc.source) || defaultSource;
  if (!String(text).trim()) {
    return {
      title,
      text: "",
      source,
      rejected: `no text field recognized (msgtype=${str(doc.msgtype) || "-"}, keys=${Object.keys(doc).join(",") || "-"})`,
    };
  }
  return { title, text, source, file, meta: metaOf(doc), rejected: null };
}
