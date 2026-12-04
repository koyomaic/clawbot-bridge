// 播报节流的回归测试：node tests/throttle.test.mjs （或 npm test）
//
// 为什么值得测：节流是「有意丢消息」，写错方向的代价是丢掉本该送达的播报。
// 2026-12-04 的原始场景直接当测试夹具 —— 同一 R1 信号 90 分钟 11 条
// （8 次入场 + 3 次关闭来回翻，每条只有数字在变）。
import assert from "node:assert/strict";
import { checkThrottle, fingerprint, neverThrottleRegExp } from "../bridge/throttle.mjs";

// 与 2026-12-04 实际推文同构：只有状态行、价位、时间在变
const watch = (state, price, dist, extra = "") =>
  `### MA 入场信号\n\n**R1 空 · ${state}**\n\n` +
  `⚠ 赛马学费·无确认边缘（M轨经验闸门FAIL）·研究未证正期望（非确认边缘单，谨慎）\n\n` +
  `带 3403~3425 · 确认位 3397 · 09:00 到带 · 距带 ${dist} 点\n\n` +
  `> 现价 ${price} · 熔断状态未知 · 09:04${extra}`;

const COOLDOWN = 15 * 60 * 1000;
const T0 = 1_000_000; // 任意基准时刻
const NEVER = neverThrottleRegExp();

let failures = 0;
const check = (label, actual, expected) => {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label.padEnd(46, " ")} → ${actual}（期望 ${expected}）`);
};

console.log("== 指纹：数字抹掉，文字骨架保留 ==");
check(
  "价位不同 → 同指纹",
  fingerprint(watch("信号成立，可进场", "3396", 7)) === fingerprint(watch("信号成立，可进场", "3395", 8)),
  true,
);
check(
  "子状态不同 → 异指纹（翻转放行靠它）",
  fingerprint(watch("到价了，等确认，别抢跑", "3410", 7)) !== fingerprint(watch("信号成立，可进场", "3396", 7)),
  true,
);
check("全角数字也抹", fingerprint("现价 ３３９６ 点") === fingerprint("现价 3402 点"), true);

console.log("== 同指纹冷却窗内节流（滚动窗口） ==");
{
  const seen = new Map();
  const r1 = checkThrottle("MA 入场信号", watch("信号成立，可进场", "3396", 7), seen, {
    cooldownMs: COOLDOWN,
    now: T0,
  });
  check("首条放行", r1.throttled, false);
  const r2 = checkThrottle("MA 入场信号", watch("信号成立，可进场", "3395", 8), seen, {
    cooldownMs: COOLDOWN,
    now: T0 + 6 * 60_000,
  });
  check("6 分钟后同指纹节流", r2.throttled, true);
  check("suppressed 计数 = 1", r2.suppressed, 1);
  const r3 = checkThrottle("MA 入场信号", watch("信号成立，可进场", "3394", 9), seen, {
    cooldownMs: COOLDOWN,
    now: T0 + 12 * 60_000,
  });
  check("12 分钟（距首条）仍节流", r3.throttled, true); // 距上次尝试 6 分钟 < 15：滚动窗口
  const r4 = checkThrottle("MA 入场信号", watch("信号成立，可进场", "3394", 9), seen, {
    cooldownMs: COOLDOWN,
    now: T0 + 12 * 60_000 + 16 * 60_000,
  });
  check("距上次尝试 16 分钟 → 放行", r4.throttled, false);
  check("放行时带出上窗压掉数", r4.suppressed, 2);
}

console.log("== 子状态翻转：不同指纹各走各的冷却 ==");
{
  const seen = new Map();
  checkThrottle("MA 入场信号", watch("到价了，等确认，别抢跑", "3410", 7), seen, {
    cooldownMs: COOLDOWN,
    now: T0,
  });
  const r = checkThrottle("MA 入场信号", watch("信号成立，可进场", "3396", 7), seen, {
    cooldownMs: COOLDOWN,
    now: T0 + 2 * 60_000,
  });
  check("2 分钟后状态翻转 → 放行（真转换不吞）", r.throttled, false);
}

console.log("== 2026-12-04 实录序列（11 条）压成几条 ==");
{
  const seen = new Map();
  // 时刻(分) → 状态：0:到价 44:成立 46:到价 50:成立 52:到价 56:成立 61:关闭 63:成立 67:关闭 68:成立 86:关闭
  const seq = [
    [0, "到价了，等确认，别抢跑"],
    [44, "信号成立，可进场"],
    [46, "到价了，等确认，别抢跑"],
    [50, "信号成立，可进场"],
    [52, "到价了，等确认，别抢跑"],
    [56, "信号成立，可进场"],
    [61, "信号过期（离带），不追"],
    [63, "信号成立，可进场"],
    [67, "信号过期（离带），不追"],
    [68, "信号成立，可进场"],
    [86, "信号过期（离带），不追"],
  ];
  let sent = 0;
  for (const [min, state] of seq) {
    const r = checkThrottle(
      "MA 入场信号",
      watch(state, String(3400 + (min % 13)), Math.abs(12 - (min % 13))),
      seen,
      { cooldownMs: COOLDOWN, now: T0 + min * 60_000 },
    );
    if (!r.throttled) sent++;
  }
  console.log(`  11 条实录 → 放行 ${sent} 条（状态骨架不同各走各窗；同骨架 15 分钟内只留 1 条）`);
  check("放行数在 3~6 之间（压掉一半以上，且首末状态都送达）", sent >= 3 && sent <= 6, true);
}

console.log("== 安全类永不节流（宁重复勿丢失） ==");
{
  const seen = new Map();
  const safety = [
    ["FG 持仓预警", "止损已破：3312 跌破止损线 3320，立即出场"],
    ["FG 入场信号", "挂单✅已触及：3385 触及挂单价 3383，登记提醒"],
    ["FG 盯盘", "数据故障：连续 3 帧无行情，盯盘失明"],
    ["死线哨兵", "✅ 08:30 死线：三仓产出齐全"],
  ];
  for (const [title, text] of safety) {
    const first = checkThrottle(title, text, seen, { cooldownMs: COOLDOWN, now: T0, never: NEVER });
    const dup = checkThrottle(title, text, seen, {
      cooldownMs: COOLDOWN,
      now: T0 + 30_000,
      never: NEVER,
    });
    check(`${title}：同文 30 秒后仍放行`, first.throttled === false && dup.throttled === false, true);
  }
}

console.log("== 常规盯盘 boilerplate 不在豁免表（熔断状态未知/闸门FAIL 不算安全词） ==");
check(
  "「熔断状态未知」不豁免",
  NEVER.test(watch("信号成立，可进场", "3396", 7)),
  false,
);
check("「闸门FAIL」不豁免", NEVER.test("M轨经验闸门FAIL"), false);

console.log("== 关闭与边界 ==");
{
  const seen = new Map();
  const off = checkThrottle("t", "整体关闭时的文本", seen, { cooldownMs: 0, now: T0 });
  check("cooldownMs=0 整体关闭", off.throttled, false);
  const a = checkThrottle("t", "边界测试文本", seen, { cooldownMs: COOLDOWN, now: T0 });
  const b = checkThrottle("t", "边界测试文本", seen, { cooldownMs: COOLDOWN, now: T0 + COOLDOWN });
  check("恰好在冷却边界 → 放行（>= 视为已过）", a.throttled === false && b.throttled === false, true);
}

console.log("== 更正文本天然不受影响 ==");
{
  const seen = new Map();
  checkThrottle("MA 研判", "今日看空，目标 3320", seen, { cooldownMs: COOLDOWN, now: T0, never: NEVER });
  const fix = checkThrottle("MA 研判（更正）", "更正：上条目标价笔误，应为 3325，其余不变", seen, {
    cooldownMs: COOLDOWN,
    now: T0 + 60_000,
    never: NEVER,
  });
  check("更正（文字不同）→ 放行", fix.throttled, false);
}

console.log("== 自定义豁免正则 ==");
{
  const custom = neverThrottleRegExp("^ALWAYS$");
  check("自定义命中", custom.test("ALWAYS"), true);
  check("默认词不再适用", custom.test("止损已破"), false);
  assert.throws(() => neverThrottleRegExp("(未闭合"), SyntaxError);
}

console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
