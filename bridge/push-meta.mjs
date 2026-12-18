// 播报元数据：每一条出站推送都要带「合约号 / 预测区间 / 预测时间」。
//
// 起因（2026-12-18 用户要求）：「任何推送的图片或者消息，都要带合约号、预测的区间、预测时间，
// 不然容易懵。」—— 读者在微信里看到一条推送，无法判断说的是哪个合约、预测哪一段、预测哪一天。
//
// 口径（用户 2026-12-18 裁定「告警标不适用」）：
//   · kind = "prediction"：预测/交易类推送，三项必须是**真实值**。缺任一项都不允许冒充预测，
//     由调用方降级成 alert（正文前加 ⚠ 说明缺了什么），**不编造、不丢消息**。
//   · kind = "alert"：告警 / 状态 / 哨兵 / 榜单这类本来就没有预测值的推送。缺项一律显示
//     「不适用」，有真实值的字段照常显示（例如盯盘提醒有合约和执行日，但没有预测区间）。
//   · 老队列条目（没有 meta 字段）：按 alert 处理，三项显示「不适用」——宁可少说，不可丢消息。
//
// 本模块只做纯函数：归一化、校验、渲染、拼正文。落盘与发送由 bot.mjs 负责，便于单测。

export const NA = "不适用";
export const KIND_PREDICTION = "prediction";
export const KIND_ALERT = "alert";

/** 字段名 → 微信里显示的中文标签 */
export const FIELD_LABELS = { contract: "合约", band: "预测区间", at: "预测时间" };
export const FIELDS = ["contract", "band", "at"];

// 「看起来像填了、其实等于没填」的值：预测类推送里出现这些一律按缺失处理，
// 否则「合约：无」会被当成真实合约号发出去，比不写更糟。
const PLACEHOLDER = /^(不适用|无|暂无|未知|待定|未定|缺|空|—+|−+|-+|\?+|n\/?a|none|null|undefined|nil)$/i;

/** 单个字段清洗：非字符串/空白/占位词 → ""；其余压成单行并限长 */
export function cleanValue(v) {
  if (typeof v === "number" && Number.isFinite(v)) v = String(v);
  if (typeof v !== "string") return "";
  const s = v.replace(/\s+/g, " ").trim();
  if (!s || PLACEHOLDER.test(s)) return "";
  return s.slice(0, 120);
}

/**
 * 归一化一份 meta。未知 kind 一律按 alert（只显示不适用），绝不因为写了奇怪的 kind 就跳过校验。
 * @returns {{kind: string, contract: string, band: string, at: string, declared: boolean}}
 */
export function normalizeMeta(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const kindRaw = typeof src.kind === "string" ? src.kind.trim().toLowerCase() : "";
  return {
    kind: kindRaw === KIND_PREDICTION ? KIND_PREDICTION : KIND_ALERT,
    contract: cleanValue(src.contract),
    band: cleanValue(src.band),
    at: cleanValue(src.at),
    declared: Object.keys(src).length > 0,
  };
}

/** 三项里哪些是空的（占位词也算空） */
export function missingFields(meta) {
  const m = normalizeMeta(meta);
  return FIELDS.filter((k) => !m[k]);
}

/** 声明为预测、但三项是否齐全 */
export function isPredictionComplete(meta) {
  return missingFields(meta).length === 0;
}

/** 渲染成微信正文里的那一行标准头 */
export function renderMetaLine(meta) {
  const m = normalizeMeta(meta);
  return FIELDS.map((k) => `${FIELD_LABELS[k]}：${m[k] || NA}`).join(" ｜ ");
}

/**
 * 声明为预测却缺项 → 降级成 alert，并返回缺了哪些字段。
 * 已经入库的消息只降级、不丢弃：读者仍然拿得到内容，只是三项里缺的那几项如实写「不适用」。
 * @returns {{meta: object, missing: string[], degraded: boolean}}
 */
export function degradeIfIncomplete(meta) {
  const m = normalizeMeta(meta);
  if (m.kind !== KIND_PREDICTION) return { meta: m, missing: [], degraded: false };
  const missing = missingFields(m);
  if (!missing.length) return { meta: m, missing: [], degraded: false };
  return { meta: { ...m, kind: KIND_ALERT }, missing, degraded: true };
}

/** 降级说明（放在正文最前面，让读者知道这条本来想按预测发） */
export function degradeNote(missing) {
  const names = missing.map((k) => FIELD_LABELS[k] || k).join("、");
  return `⚠ 本条按预测播报声明，但缺少：${names}；已按「${NA}」显示，未编造。`;
}

/**
 * 拼出最终发到微信的正文：标题行 + 标准元数据行 + 正文。
 * 元数据行永远存在 —— 这就是「任何推送都带三项」的落点。
 */
export function composeBody({ title = "", text = "" } = {}, meta) {
  const head = title ? `【${title}】\n` : "";
  return `${head}${renderMetaLine(meta)}\n${text ?? ""}`;
}
