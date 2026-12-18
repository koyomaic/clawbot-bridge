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
function splitClauses(text) {
  return String(text ?? "").match(/[^，,。；;！!？?\n]+(?:[，,。；;！!？?\n]+|$)/g) || [];
}

function isQuestionOrStatus(clause) {
  const t = String(clause || "").trim();
  const bare = t.replace(/[？?！!。.~\s]+$/g, "").replace(/(?:了)?[啊呀呐吧啦喽咯]+$/g, "");
  return (
    /[？?]/.test(t) ||
    /(为什么|为何|怎么回事|如何|怎么|怎样|是否|有没有|能否|可否|能不能|要不要|好不好|行不行|可以吗|行吗|成吗|了吗|么|吗|嘛)/.test(t) ||
    /(?:了|过)?(?:没|没有)$/.test(bare) ||
    /(?:重跑|重新跑|再跑|跑一遍|跑一次|跑一下|跑批|出卡|生成|重新生成).{0,12}(?:呢|咋样|怎么样)$/.test(bare) ||
    /(?:重跑|重新跑|再跑|跑一遍|跑一次|跑一下|跑批|出卡|生成|重新生成).{0,8}(?:完成|跑完|出完|结束|好了|完了)(?:了|啦|咯)?$/.test(bare) ||
    /(?:重跑|重新跑|再跑|跑一遍|跑一次|跑一下|跑批|出卡|生成|重新生成)(?:了|啦|咯)$/.test(bare)
  );
}

function isNegativeRunClause(clause) {
  const t = String(clause || "");
  return (
    /(不要|先别|别再|别|不用|不需要|用不着|不许|无需|无须|禁止|取消|停止|暂停|算了|请勿|严禁|勿|莫|不得|不可|不容许|不准|不能|不允许|不可以|不想|不愿|不打算|不应该|不该|不希望|不准备|不计划|没必要|不必)/.test(t) ||
    /不(?:再|要|用|需|需要|必|准|许|可|能|先)?\s*(?:重跑|重新跑|再跑|跑一遍|跑一次|跑一下|跑批|执行|出|生成|重新生成|开跑|起跑)/.test(t)
  );
}

function isExistingResultRequest(clause) {
  const t = String(clause || "");
  return (
    /(重跑|重新跑|再跑|跑一遍|跑批|出卡|生成|重新生成).{0,10}(结果|产出|报告|文件|日志|记录).{0,12}(发|给|看|索取|查看|下载|整理|总结)/.test(t) ||
    /(发|给|看|索取|查看|下载|整理|总结).{0,12}(重跑|重新跑|再跑|跑一遍|跑批|出卡|生成|重新生成).{0,10}(结果|产出|报告|文件|日志|记录)/.test(t)
  );
}

function affirmativeRunClause(clause, pattern) {
  const t = String(clause || "").trim();
  return Boolean(
    t &&
    pattern.test(t) &&
    !isQuestionOrStatus(t) &&
    !isNegativeRunClause(t) &&
    !isExistingResultRequest(t)
  );
}

/**
 * 多路由时必须逐子句授权：某个品种说「重跑」，不能让同条消息里的其他品种也跑。
 * 未点名的独立跑批子句不会扩散到所有路由；单路由/继承路由仍识别「再跑」。
 */
export function pickMode(text, opts = {}) {
  if (opts.isFallback) return "chat";
  const pattern = runIntentRegExp(opts.runPattern);
  let clauses = splitClauses(text);
  if (opts.route && opts.multi) {
    const scoped = clauses.filter((clause) =>
      (opts.route.match || []).some((keyword) => keywordMatches(clause, keyword))
    );
    // 多路由里与当前品种无关的「再跑」不构成授权，保持只读。
    clauses = scoped;
  }
  return clauses.some((clause) => affirmativeRunClause(clause, pattern)) ? "run" : "chat";
}

export function isGreeting(text, customPattern) {
  return greetingRegExp(customPattern).test(String(text ?? "").trim());
}

/**
 * 明确的服务器/调度操作，即使句子里带品种名也交给能动手且有边界的 fallback。
 * 提问不算操作：例如「玻璃的定时任务为什么没跑」仍是只读排查。
 */
export function isOperatorCommand(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  // 疑问句默认只读；但「把日报改到 20:45，再看看为什么没跑」同时含有明确指令，
  // 不能因为后半句有「为什么」就把前半句的授权也抹掉。
  const hasQuestion = /(为什么|为何|怎么回事|如何|怎么|怎样|怎么看|什么原因|了吗|嘛[？?]?$|吗[？?]?$)/.test(t);
  const questionLed = /^(?:请问[，,：:\s]*)?(?:为什么|为何|怎么回事|如何|怎么|怎样|怎么看)/.test(t);
  const separateCommand = /[，,；;。]\s*(?:(?!请问)请|麻烦|帮我|给我)?\s*(?:给我\s*)?(?:把|将|修改|修复|重启|停掉|停止|提交|推送|删除|归档)/.test(t);
  // 「提交了吗 / 改好了没」是在问完成状态，不是再次授权；若后面另有独立指令仍可执行后者。
  if (/(?:了吗|了没|了没有)[？?！!。.\s]*$/.test(t) && !separateCommand) return false;
  if (questionLed && !separateCommand) return false;
  const beforeQuestion = t.split(/为什么|为何|怎么回事|如何|怎么|怎样|怎么看|什么原因|了吗|嘛[？?]?$|吗[？?]?$/)[0];
  const hasImperative =
    /(?:^|[，,；;。]\s*)(?:(?!请问)请|麻烦|帮我|给我)?\s*(?:给我\s*)?(?:把|将)/.test(t) ||
    /^(?:(?!请问)请|帮我|给我|麻烦)?\s*(?:给我\s*)?(?:修改|修复|修一下|重启|停掉|停止|提交|推送|删除|归档|发|来份|来一份)\s*\S.*\S/.test(beforeQuestion);
  // 「能把日报改到 20:45 吗」是礼貌请求；「改到 20:45 了吗」则在上面按完成状态处理。
  const politeRequest = /^(?:请问\s*)?(?:能|可以|能否|可否)\s*(?:帮我\s*|给我\s*)?(?:把|将|修改|修复|重启|提交|推送|删除|归档|发)/.test(t);
  const explicitLead = /^(?:(?:请|麻烦|帮我|给我)\s*){0,2}(?:把|将)/.test(t);
  // 「重启为什么失败」「删除文件怎么恢复」都是提问；只有独立的后续子句才保留操作授权。
  if (hasQuestion && !separateCommand && !politeRequest && !explicitLead) return false;
  if (hasQuestion && !hasImperative && !politeRequest && !separateCommand) return false;
  if (separateCommand) return true;
  return (
    /(改|调整|设置|设定|换成|挪到|提前|推迟|延后|取消|禁用|停用|关闭|启用|开启).{0,24}(时间|点|定时|cron|crontab|归档|推送|播报|\d{1,2}[:：]\d{2})/i.test(t) ||
    /(定时|cron|crontab|归档|推送|播报).{0,24}(改|调整|设置|设定|换成|挪到|提前|推迟|延后|取消|禁用|停用|关闭|启用|开启)/i.test(t) ||
    /^(?:请|帮我|给我|麻烦)?\s*(?:把|将)?\s*.{0,24}(归档|重启|停掉|停服务|停止.{0,8}服务|提交|推送|删除.{0,8}文件)/i.test(t) ||
    /(加|添加|接入|纳入).{0,16}(PK|pk|定时|播报|推送)/.test(t) ||
    /(现价|行情|数据|数据源|接口|脚本|代码).{0,24}(修改|修复|修一下|修补|更换|换掉|替代源)/.test(t) ||
    /(修改|修复|修一下|修补|更换|换掉|替代源).{0,24}(现价|行情|数据|数据源|接口|脚本|代码)/.test(t) ||
    /^(?:(?:请|麻烦|帮我|给我)\s*){0,2}(?:把|将)?\s*(?:发|发一下|发来|发我|给我看|给我看看|来份|来一份).{0,20}(报告|日报|周报|全文|完整版|详细版)/.test(t) ||
    /(报告|日报|周报|全文|完整版|详细版).{0,12}(发我|发给我|发来|给我)/.test(t) ||
    /(想看|要看|索要|索取).{0,12}(报告|日报|周报|全文|完整版|详细版)/.test(t)
  );
}

/** 无 session 的跑批只有明确记录为 not-started 才能直接续办，其余状态都须再次明确授权。 */
export function isRestartConfirmation(text) {
  return /^确认从头重跑[？?！!。.\s]*$/.test(String(text || "").trim());
}

/** 精确的续办指令；「继续持有吗」只是追问，不能恢复并重复上一项任务。 */
export function isResumeRequest(text) {
  return /^(?:继续|继续处理|继续办|继续跑|接着|接着来|接着处理|接着办|接着做)[？?！!。.\s]*$/.test(String(text || "").trim()) ||
    isRestartConfirmation(text);
}

/**
 * 续办未完成任务时恢复原始请求、原跑批模式和原 session。
 * 已正常完成且已送达的任务不在这里恢复，避免一句「继续」把跑批再执行一遍。
 */
export function resumeRequest(text, previous, opts = {}) {
  if (!isResumeRequest(text) || !previous?.text) return null;
  const unfinished = ["partial", "failed", "interrupted"].includes(previous.status);
  const undelivered = previous.delivered === false;
  if (!unfinished && !undelivered) return null;
  const originalText = String(previous.text);
  // 成功但未送达由主流程直接重发 answer；这里不再要求用 agent 重新组织答复。
  if (!unfinished) return { redeliver: true, text: originalText, answer: String(previous.answer || ""), mode: "chat", sessionId: "" };
  const mode = previous.mode === "run" || previous.mode === "chat"
    ? previous.mode
    : pickMode(originalText, opts);
  const restartConfirmed = isRestartConfirmation(text);
  const missingRunSession = mode === "run" && !previous.sessionId;
  // failed/partial 也可能来自首事件前超时、非零退出或唯一终答事件丢失；状态名不能证明没启动。
  // 只有桥明确记录等锁专属标记、退出码 75 且无正文，才允许普通「继续」直接重新排队。
  const uncertainRunLaunch = missingRunSession && previous.launchState !== "not-started";
  const needsRestartConfirmation = uncertainRunLaunch && !restartConfirmed;
  let promptText = originalText;
  if (uncertainRunLaunch && restartConfirmed) {
    promptText = `上一项跑批没有保存可续接会话，且不能确认尚未启动，可能已有部分执行。用户现已明确确认从头重跑。先只读核对已有产出，保留仍有效的结果，避免无必要地重复步骤，再完成原始请求：\n${originalText}`;
  } else if (!uncertainRunLaunch && (previous.sessionId || previous.status === "interrupted")) {
    // running 后崩溃即可能已经产生副作用；有没有观测到 session 都不能按全新任务盲跑。
    promptText = `上一项请求没有完整结束，请先核对已有进度，从中断处继续，不要重复已经完成的步骤。原始请求：\n${originalText}`;
  }
  return {
    redeliver: false,
    text: originalText,
    promptText,
    mode,
    sessionId: String(previous.sessionId || ""),
    needsRestartConfirmation,
  };
}

/** 无新品种关键词的追问/续办：若 30 分钟内有上一轮，应继承上一轮路由。 */
export function isFollowUp(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  return (
    /^(继续|接着|接着来|然后呢|后来呢|为什么|为何|怎么办|怎么看|这个呢|那个呢|它呢|那呢|这笔|那笔|这个|那个|上述|同上|还有吗|所以呢)/.test(t) ||
    /^(还|仍|要不要|是否需要|是否可以).{0,18}(持有|拿着|平仓|止损|继续|处理|做|办)/.test(t) ||
    /^(再跑|再跑一次|再跑一遍|重跑|重跑一次|重跑一遍|重新跑|重新生成|继续跑)[？?！!。.\s]*$/.test(t) ||
    /^(继续持有吗|还拿着吗|要止损吗|要平仓吗|怎么处理|怎么办|怎么看)[？?！!。.\s]*$/.test(t)
  );
}

/** ASCII 关键词按整词匹配，避免 ma 命中 format、rsi 命中 parsing；中文仍按子串。 */
export function keywordMatches(text, keyword) {
  const t = String(text || "").toLowerCase();
  const k = String(keyword || "").trim().toLowerCase();
  if (!k) return false;
  if (!/^[\x00-\x7f]+$/.test(k)) return t.includes(k);
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(t)) return true;
  // 商品合约常写成 FG609 / MA605：品种关键词后直接接 3~4 位合约数字也算命中；
  // 其他字母或数字组合仍按整词处理，避免 format、parsing 等误中。
  return /^[a-z]+$/.test(k) && new RegExp(`(?<![a-z0-9_])${escaped}\\d{3,4}(?![a-z0-9_])`, "i").test(t);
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
 * 同一类问题两种回答质量。现在命中几条就分发几条，由队列在并发窗口内并行。
 *
 * 2026-12-03 的教训也适用在这里：没命中任何关键词时交给 fallback，**不拒答**。
 * 早期版本把认不出的消息甩给业务 agent，一句「hi」拉起一次完整跑批——白烧
 * token、占锁、还触发未授权写操作。正确解法是兜底给与业务仓无关的通用助手。
 *
 * @param {string} text 用户消息
 * @param {Array<{match?: string[], repo?: string, label?: string, agent?: string}>} routes
 * @param {object|null} fallback 兜底路由（一条都没命中时返回 [fallback]）
 * @returns {Array} 命中的路由（按配置顺序；同 repo+agent 只保留首个，防两条关键词命中同一路由跑两遍）
 */
export function pickRoutes(text, routes, fallback) {
  const hits = (routes || []).filter((r) => (r.match || []).some((k) => keywordMatches(text, k)));
  const seenRoute = new Set();
  const uniq = hits.filter((r) => {
    // 同 repo、同 agent 的重复关键词只跑一遍；同 repo 的不同 agent（例如创世/豆粕）不合并。
    const key = `${r.repo || r.label || ""}\n${r.agent || ""}`;
    if (seenRoute.has(key)) return false;
    seenRoute.add(key);
    return true;
  });
  if (uniq.length) return uniq;
  return fallback ? [fallback] : [];
}
