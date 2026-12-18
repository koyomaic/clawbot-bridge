// 播报元数据的回归测试：node tests/push-meta.test.mjs （或 npm test）
//
// 锁住 2026-12-18 用户要求：「任何推送的图片或者消息，都要带合约号、预测的区间、预测时间，
// 不然容易懵。」这里只测纯函数（归一化 / 校验 / 渲染 / 拼正文），不碰队列、不发微信。
//
// 三条不许破的规矩：
//   1. 元数据行永远存在 —— 老条目（没有 meta）也照发，只是三项写「不适用」；
//   2. 声明 prediction 却缺项 → 降级成 alert，缺的项写「不适用」，正文前加 ⚠，绝不编造、绝不丢消息；
//   3. kind 只认声明：没声明 prediction 的，绝不因为「凑齐了三项」就升级成预测。
import assert from "node:assert/strict";
import {
  NA,
  KIND_ALERT,
  KIND_PREDICTION,
  cleanValue,
  normalizeMeta,
  missingFields,
  isPredictionComplete,
  renderMetaLine,
  degradeIfIncomplete,
  degradeNote,
  composeBody,
} from "../bridge/push-meta.mjs";

let failures = 0;
const ok = (label, cond, extra = "") => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}${extra && !cond ? ` → ${extra}` : ""}`);
};

console.log("== A) 单值清洗：占位词一律按缺失 ==");
{
  ok("真实合约保留", cleanValue("FG2703") === "FG2703");
  ok("真实区间保留", cleanValue("875–885") === "875–885");
  ok("数字转字符串", cleanValue(20261218) === "20261218");
  ok("非有限数字按缺失", cleanValue(NaN) === "" && cleanValue(Infinity) === "");
  ok("布尔按缺失（true 不该变成合约号）", cleanValue(true) === "" && cleanValue(false) === "");
  ok("对象/数组/null 按缺失", cleanValue({}) === "" && cleanValue([]) === "" && cleanValue(null) === "");
  // 占位词表与 client/push.py、调度器 lib.sh 的 _pm_real、bin/brief_card.py 的 real() 保持同一份
  for (const p of ["不适用", "无", "暂无", "未知", "待定", "未定", "缺", "空", "—", "−", "-", "?", "n/a", "N/A", "none", "null", "undefined", "nil"]) {
    ok(`占位词「${p}」按缺失`, cleanValue(p) === "", cleanValue(p));
  }
  ok("空白压成单行", cleanValue("  MA0\t\n  主连 ") === "MA0 主连");
  ok("超长截到 120", cleanValue("x".repeat(500)).length === 120);
  ok("空串仍是空", cleanValue("   ") === "");
}

console.log("== B) 归一化：未知 kind 一律 alert，声明标记如实保留 ==");
{
  const m = normalizeMeta({ kind: "prediction", contract: "FG2703", band: "875–885", at: "2026-12-18" });
  ok("预测三项齐全", m.kind === KIND_PREDICTION && m.contract === "FG2703" && m.band === "875–885" && m.at === "2026-12-18", JSON.stringify(m));
  ok("declared=true", m.declared === true);
  for (const k of [" forecast ", "预测", "pred", "", undefined, 1, null]) {
    ok(`未知 kind ${JSON.stringify(k)} 按 alert`, normalizeMeta({ kind: k }).kind === KIND_ALERT);
  }
  ok("声明大小写不敏感（PREDICTION 仍是预测）", normalizeMeta({ kind: " PREDICTION " }).kind === KIND_PREDICTION);
  ok("老条目（无 meta）→ alert + declared=false", (() => {
    const o = normalizeMeta(undefined);
    return o.kind === KIND_ALERT && o.declared === false && o.contract === "" && o.band === "" && o.at === "";
  })());
  ok("数组/字符串 raw 不炸", normalizeMeta([]).kind === KIND_ALERT && normalizeMeta("meta").kind === KIND_ALERT);
  ok("占位词在归一化时就清掉", normalizeMeta({ contract: "无", band: "—", at: "n/a" }).contract === "");
}

console.log("== C) 缺项判定 ==");
{
  ok("三项齐全 → 无缺项", missingFields({ contract: "FG2703", band: "875–885", at: "2026-12-18" }).length === 0);
  ok("缺区间 → 只报 band", JSON.stringify(missingFields({ contract: "FG2703", at: "2026-12-18" })) === '["band"]');
  ok("占位词算缺", missingFields({ contract: "不适用", band: "875–885", at: "2026-12-18" }).length === 1);
  ok("isPredictionComplete 与缺项一致", isPredictionComplete({ contract: "a", band: "b", at: "c" }) === true
    && isPredictionComplete({ contract: "a", band: "", at: "c" }) === false);
}

console.log("== D) 渲染：三项永远都在，缺的写「不适用」 ==");
{
  ok("齐全照实显示", renderMetaLine({ kind: "prediction", contract: "FG2703", band: "875–885", at: "2026-12-18" })
    === "合约：FG2703 ｜ 预测区间：875–885 ｜ 预测时间：2026-12-18");
  ok("告警带真实合约、其余不适用", renderMetaLine({ kind: "alert", contract: "MA0" })
    === `合约：MA0 ｜ 预测区间：${NA} ｜ 预测时间：${NA}`);
  ok("老条目三项全不适用", renderMetaLine(undefined) === `合约：${NA} ｜ 预测区间：${NA} ｜ 预测时间：${NA}`);
  ok("三项顺序固定", renderMetaLine({ at: "2026-12-18", band: "875–885", contract: "FG2703" }).startsWith("合约：FG2703 ｜ 预测区间：875–885"));
}

console.log("== E) 降级：声明预测却缺项 → alert + ⚠，不编造、不丢消息 ==");
{
  const full = degradeIfIncomplete({ kind: "prediction", contract: "FG2703", band: "875–885", at: "2026-12-18" });
  ok("三项齐全不降级", full.degraded === false && full.meta.kind === KIND_PREDICTION && full.missing.length === 0);

  const miss = degradeIfIncomplete({ kind: "prediction", contract: "FG2703", band: "", at: "2026-12-18" });
  ok("缺区间 → 降级成 alert", miss.degraded === true && miss.meta.kind === KIND_ALERT, JSON.stringify(miss));
  ok("缺的项如实报出来", JSON.stringify(miss.missing) === '["band"]');
  ok("真实值原样保留（没被清掉）", miss.meta.contract === "FG2703" && miss.meta.at === "2026-12-18");
  ok("缺的项渲染成不适用", renderMetaLine(miss.meta) === `合约：FG2703 ｜ 预测区间：${NA} ｜ 预测时间：2026-12-18`);

  const ph = degradeIfIncomplete({ kind: "prediction", contract: "无", band: "875–885", at: "2026-12-18" });
  ok("占位词也触发降级", ph.degraded === true && JSON.stringify(ph.missing) === '["contract"]');

  const al = degradeIfIncomplete({ kind: "alert", contract: "FG2703", band: "875–885", at: "2026-12-18" });
  ok("告警不降级", al.degraded === false && al.meta.kind === KIND_ALERT);
  ok("告警绝不升级成预测（哪怕三项齐全）", al.meta.kind !== KIND_PREDICTION);

  const note = degradeNote(["band", "at"]);
  ok("降级说明写清缺了什么", note.includes("预测区间") && note.includes("预测时间") && note.includes(NA), note);
  ok("降级说明带 ⚠", note.startsWith("⚠"), note);
}

console.log("== F) 拼正文：标题 + 元数据行 + 正文 ==");
{
  const body = composeBody({ title: "【RSI】FG研判", text: "多 · FG2703" },
    { kind: "prediction", contract: "FG2703", band: "875–885", at: "2026-12-18" });
  const lines = body.split("\n");
  ok("第一行是标题", lines[0] === "【【RSI】FG研判】", lines[0]);
  ok("第二行是元数据行", lines[1] === "合约：FG2703 ｜ 预测区间：875–885 ｜ 预测时间：2026-12-18", lines[1]);
  ok("正文跟在后面", body.endsWith("多 · FG2703"));
  ok("没有标题也不留空行", composeBody({ text: "正文" }, undefined) === `合约：${NA} ｜ 预测区间：${NA} ｜ 预测时间：${NA}\n正文`);
  ok("正文为空也不炸", composeBody({ title: "t", text: null }, { contract: "MA0" }).endsWith("合约：MA0 ｜ 预测区间：不适用 ｜ 预测时间：不适用\n"));
}

console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
assert.equal(failures, 0, `${failures} 项失败`);
