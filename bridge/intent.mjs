// 意图判定 —— 一条消息该走「问答」还是「跑批」，以及是不是「打招呼」。
//
// 单独成模块只有一个理由：**可测**。这两个正则直接决定会不会有人在你不知情的时候
// 拉起一次几十分钟的完整 SOP 并写业务台账（2026-12-03 真发生过：一句「hi」触发台账
// 重算了 49 行）。改一个字符都该重跑 `npm test`。
//
// 判定的偏向是刻意的：
//   · 漏判（用户想跑批，却走了问答）→ 代价是 agent 回一句「这个要跑批才准」，用户再说一遍
//   · 误判（随口一问，拉起完整跑批）→ 白烧 token、占住互斥锁、可能污染业务数据
// 所以默认正则偏保守：只认明确的「跑/重跑/执行 SOP」，以及带明确宾语的「出（一下）（今天的）卡」。
// 「今天出的卡怎么看」不算跑批意图（问的是已有产出）—— 中间那个「的」就是区别。

/** 明确表达「要跑完整流程」的说法 */
export const RUN_INTENT_SOURCE =
  "(跑一遍|跑一次|跑一下|重跑|重新跑|再跑|重新生成|开跑|起跑|跑批" +
  "|执行\\s*(完整|日度)?\\s*(SOP|跑批|四段式|流水线|流程)" +
  "|完整\\s*(跑批|SOP|流程)|日度\\s*(跑批|流程)" +
  "|出\\s*(一下|个|张)?\\s*((今天|今日|当天)的?)?\\s*(卡|研判|报告|简讯|信号)" +
  "|生成\\s*(一下)?\\s*((今天|今日|当天)的?)?\\s*(卡|研判|报告|简讯|信号)" +
  "|run_daily|pipeline)";

/** 打招呼/激活类：只刷新回复上下文，不起 agent */
export const GREETING_SOURCE =
  "^(hi|hello|hey|yo|ping|test|ok|早|早安|早上好|你好|您好|在吗|在么|在不在|测试|激活|收到)[\\s!！。.~]*$";

export function runIntentRegExp(custom) {
  return new RegExp(custom || RUN_INTENT_SOURCE, "i");
}

export function greetingRegExp(custom) {
  return new RegExp(custom || GREETING_SOURCE, "i");
}

/**
 * 判定这条消息该用哪种模式。
 * @param {string} text 用户消息
 * @param {{isFallback?: boolean, runPattern?: string}} [opts]
 *   isFallback —— 兜底助手不参与「问答/跑批」区分：它本来就是拿来动手的，
 *                 给它套「禁止写文件」等于把它废掉。
 * @returns {"run"|"chat"}
 */
export function pickMode(text, opts = {}) {
  if (opts.isFallback) return "chat";
  return runIntentRegExp(opts.runPattern).test(String(text ?? "")) ? "run" : "chat";
}

export function isGreeting(text, customPattern) {
  return greetingRegExp(customPattern).test(String(text ?? "").trim());
}

/**
 * 多路由扇出时的「分仓说明」：每个 agent 只答自己负责的仓。
 *
 * 起因（2026-12-04 实测）：「甲醇和玻璃总结下今天」扇出给 FG + MA 两个 agent 后，
 * **两边都把两个品种答了一遍**（各仓 agent 的工具腿都能实时查全市场行情，
 * 不只读本仓产出）——用户收到 4 节、一半是重复。路由分发解决的是「谁答」，
 * 这段指令解决的是「谁**不**答」。
 *
 * @param {string} mine 本路由的标签（如 "FG 玻璃"）
 * @param {string[]} others 其余命中路由的标签
 * @returns {string} 拼进 prompt 的说明段；单路由（others 为空）返回空串
 */
export function scopeInstruction(mine, others) {
  const rest = (others || []).filter(Boolean);
  if (!mine || !rest.length) return "";
  return (
    `【分仓说明】用户这条消息命中多个品种，已并行分发给 ${rest.length + 1} 个 agent 分仓回答。\n` +
    `你负责「${mine}」；${rest.map((o) => `「${o}」`).join("、")} 由其他 agent 同时回答。\n` +
    `你只回答 ${mine} 相关部分；消息里涉及其他品种的内容一律不答：不要替其他品种总结，` +
    `不要给出其他品种的行情、数据或研判，也不要解释「数据不在本仓」——直接略过，` +
    `用户会另行收到其他仓的专门回复。`
  );
}

/**
 * 一条消息命中**所有**匹配的路由（不只第一个）。
 *
 * 起因（2026-12-04 实测）：「下午怎么看？甲醇和玻璃」这类一句话问多个品种的，
 * 旧 pickRoute 只取首个命中（FG），MA 那半边全看 FG agent 是否碰巧跨仓去读 ——
 * 同一类问题两种回答质量。现在命中几条就串行跑几条，回复天然带各自路由标签。
 *
 * 2026-12-03 的教训也适用在这里：没命中任何关键词时交给 fallback，**不拒答**。
 * 早期版本把认不出的消息甩给业务 agent，一句「hi」拉起一次完整跑批——白烧
 * token、占锁、还触发未授权写操作。正确解法是兜底给与业务仓无关的通用助手。
 *
 * @param {string} text 用户消息
 * @param {Array<{match?: string[], repo?: string, label?: string, agent?: string}>} routes
 * @param {object|null} fallback 兜底路由（一条都没命中时返回 [fallback]）
 * @returns {Array} 命中的路由（按配置顺序；同 repo 只保留首个，防两条关键词命中同一仓跑两遍）
 */
export function pickRoutes(text, routes, fallback) {
  const t = String(text || "").toLowerCase();
  const hits = (routes || []).filter((r) =>
    (r.match || []).some((k) => t.includes(String(k).toLowerCase())),
  );
  const seenRepo = new Set();
  const uniq = hits.filter((r) => {
    const key = r.repo || r.label || r.agent;
    if (seenRepo.has(key)) return false;
    seenRepo.add(key);
    return true;
  });
  if (uniq.length) return uniq;
  return fallback ? [fallback] : [];
}
