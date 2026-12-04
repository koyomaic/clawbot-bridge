// 播报节流 —— 同一「指纹」的推送在冷却窗口内只入队一条。
//
// 起因（2026-12-04 实测）：MA 盯盘对同一个 R1 信号在 90 分钟里推了 11 条
// （8 次入场 + 3 次关闭来回翻），每条都重复整段 boilerplate。微信里刷成这样，
// 用户第一条反应是「乱七八糟」，而不是「盯盘真勤快」。
//
// 指纹怎么取：把标题+正文里的**数字全部抹掉**（价位/时间/百分比/距带点数），
// 剩下的骨架就是指纹。盯盘推文的结构性文字几乎不变，只有数字在跳 ——
// 价格漂移不触发，状态/文字变化（到价了 ↔ 信号成立 ↔ 信号过期）指纹不同、照常放行，
// 更正/改写过的文本自然也放行。
//
// 安全类**永不节流**（见 NEVER_THROTTLE_SOURCE）：止损破位、铁律出场、挂单触及、
// 数据故障这类消息宁重复勿丢失。注意这组关键词必须足够「特异」——
// MA 盯盘的常规推文里就有「熔断状态未知」「闸门FAIL」字样，把它们放进豁免表
// 等于把节流整个废掉。
//
// 冷却是**滚动窗口**：从上一次推送尝试（含被节流的）重新起算。
// 「同一信号 15 分钟内最多打扰一次」的口径，翻转频繁时压得比首锚点更狠。
//
// 本模块只做判定，不落盘、不计时（时钟由 opts.now 注入，可测）；
// 状态 Map 由调用方持有，进程重启即清零 —— 只丢 15 分钟的记忆，可接受。

/** 豁免关键词：命中任意一个就不节流（宁重复，勿丢失） */
export const NEVER_THROTTLE_SOURCE =
  "止损(已|被)?(破|触)|破止损|触及止损|跟踪止损|铁律|全清" +
  "|挂单.{0,6}(触及|成交)|数据故障|跌停|涨停" +
  "|死线|哨兵|自检|告警|失败|ERROR|FATAL";

export function neverThrottleRegExp(custom) {
  return new RegExp(custom || NEVER_THROTTLE_SOURCE, "i");
}

/** 数字（含全角、小数）抹成 #，空白全去掉 → 指纹 */
export function fingerprint(text) {
  return String(text ?? "")
    .replace(/[0-9０-９]+(?:\.[0-9０-９]+)?/g, "#")
    .replace(/\s+/g, "")
    .slice(0, 200);
}

/**
 * 判定一条待入队的播报要不要节流。
 *
 * @param {string} title 标题（可空）
 * @param {string} text 正文
 * @param {Map<string, {at: number, suppressed: number}>} seen
 *   指纹 → { 上次尝试时刻 ms, 本冷却窗内已压掉条数 }。由调用方持有并跨条复用。
 * @param {{cooldownMs?: number, never?: RegExp|null, now?: number}} [opts]
 *   cooldownMs ≤ 0 表示节流整体关闭（默认 0：公开仓不默认改变行为，部署方自行开启）。
 * @returns {{throttled: boolean, fingerprint: string, suppressed: number, retryInSec?: number}}
 *   suppressed —— 本条被节流时：窗口内已累计压掉的条数（含本条）；
 *                 本条放行时：上个窗口共压掉多少条（给日志/统计用，0 表示没压过）。
 */
export function checkThrottle(title, text, seen, opts = {}) {
  const now = opts.now ?? Date.now();
  const cooldownMs = opts.cooldownMs ?? 0;
  const never = opts.never || null;
  const whole = `${title || ""}\n${text || ""}`;
  const fp = fingerprint(whole);
  const rec = seen.get(fp);

  if (cooldownMs <= 0 || (never && never.test(whole))) {
    seen.set(fp, { at: now, suppressed: 0 });
    return { throttled: false, fingerprint: fp, suppressed: 0 };
  }

  if (rec && now - rec.at < cooldownMs) {
    const suppressed = (rec.suppressed || 0) + 1;
    seen.set(fp, { at: now, suppressed }); // 滚动窗口：从最后一次尝试重新计时
    return {
      throttled: true,
      fingerprint: fp,
      suppressed,
      retryInSec: Math.max(1, Math.ceil((cooldownMs - (now - rec.at)) / 1000)),
    };
  }

  const carried = rec ? rec.suppressed || 0 : 0; // 放行时把上窗的压掉数带出去
  seen.set(fp, { at: now, suppressed: 0 });

  // 状态防泄漏：长跑进程里盯盘指纹就几十个，但兜底住任何来源
  if (seen.size > 1000) {
    const oldest = [...seen.entries()].sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < oldest.length - 500; i++) seen.delete(oldest[i][0]);
  }
  return { throttled: false, fingerprint: fp, suppressed: carried };
}
