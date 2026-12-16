// HTTP 入队报文解析的回归测试：node tests/payload.test.mjs （或 npm test）
//
// 这里锁住的是一个真发生过的线上 bug：钉钉 text 报文 {"msgtype":"text","text":{"content":"..."}}
// 被旧实现 `doc.text || ""` 取成对象，String() 之后变成字面量 "[object Object]" 进了队列、
// 发到了微信上，而接口照样回 errcode:0 —— 调用方以为成功，没人发现。
import assert from "node:assert/strict";
import { parsePushPayload } from "../bridge/payload.mjs";

let failures = 0;
const ok = (label, cond, extra = "") => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}${extra && !cond ? ` → ${extra}` : ""}`);
};

console.log("== A) 本桥原生 {title,text,source} ==");
{
  const r = parsePushPayload(JSON.stringify({ title: "夜拍", text: "MA 收盘 3385", source: "ma-night" }));
  ok("title/text/source 都取到", r.title === "夜拍" && r.text === "MA 收盘 3385" && r.source === "ma-night", JSON.stringify(r));
  ok("没被拒", r.rejected === null);
}
{
  const r = parsePushPayload(JSON.stringify({ text: "只有正文" }), "dingtalk-shim");
  ok("缺省 source 用传入的默认值", r.source === "dingtalk-shim", r.source);
}
{
  // 附件字段：原生报文才透传（白名单校验在 bot.mjs，这里只锁解析形状）
  const r = parsePushPayload(JSON.stringify({ text: "报告见附件", file: "/root/projects/fg_researcher/reports/x/report.html" }));
  ok("file 透传", r.file === "/root/projects/fg_researcher/reports/x/report.html", JSON.stringify(r.file));
  ok("没带附件时 file 为空", parsePushPayload(JSON.stringify({ text: "纯文本" })).file === "");
  const dt = parsePushPayload(JSON.stringify({ msgtype: "text", text: { content: "钉钉" }, file: "/etc/passwd" }));
  ok("钉钉载荷不透传 file（外部 webhook 不能指定本地路径）", dt.file === "", JSON.stringify(dt.file));
}

console.log("== B) 钉钉 text 报文（就是出过 bug 的那个形状）==");
{
  const body = { msgtype: "text", text: { content: "FG 夜盘已完成" } };
  const r = parsePushPayload(JSON.stringify(body));
  ok("取出 content 而不是对象", r.text === "FG 夜盘已完成", JSON.stringify(r.text));
  ok("绝不出现 [object Object]", !r.text.includes("[object Object]"), r.text);
  ok("没被拒", r.rejected === null);
}
{
  // 带 at 字段（dt_push.py 配了 at_mobiles 时会加），不能干扰解析
  const body = { msgtype: "text", text: { content: "带 at" }, at: { atMobiles: ["138...0000"] } };
  ok("at 字段不干扰", parsePushPayload(JSON.stringify(body)).text === "带 at");
}

console.log("== C) 钉钉 markdown 报文 ==");
{
  const body = { msgtype: "markdown", markdown: { title: "FG 日报", text: "**结论**\n- 偏空" } };
  const r = parsePushPayload(JSON.stringify(body));
  ok("title 来自 markdown.title", r.title === "FG 日报", r.title);
  ok("text 来自 markdown.text", r.text === "**结论**\n- 偏空", r.text);
}

console.log("== D) link / actionCard / feedCard ==");
{
  const r = parsePushPayload(JSON.stringify({ msgtype: "link", link: { title: "行情", text: "摘要", messageUrl: "https://x.cn/1" } }));
  ok("link 拼出正文+链接", r.title === "行情" && r.text.includes("摘要") && r.text.includes("https://x.cn/1"), r.text);
}
{
  const r = parsePushPayload(JSON.stringify({ msgtype: "actionCard", actionCard: { title: "选择", text: "要跑吗", btns: [{ title: "跑", actionURL: "https://x.cn/go" }] } }));
  ok("actionCard 带按钮", r.text.includes("要跑吗") && r.text.includes("[跑](https://x.cn/go)"), r.text);
}
{
  const r = parsePushPayload(JSON.stringify({ msgtype: "feedCard", feedCard: { links: [{ title: "甲", messageURL: "https://x.cn/a" }, { title: "乙", messageURL: "https://x.cn/b" }] } }));
  ok("feedCard 列多条", r.text.includes("甲") && r.text.includes("乙"), r.text);
}

console.log("== E) 裸文本 / JSON 字符串字面量 ==");
ok("裸文本", parsePushPayload("hello world").text === "hello world");
ok("JSON 字符串字面量", parsePushPayload('"quoted"').text === "quoted");
ok("裸文本用默认 source", parsePushPayload("hi", "dingtalk-shim").source === "dingtalk-shim");

console.log("== F) 认不出来时必须明确拒绝，绝不 String() 兜底 ==");
for (const [label, raw] of [
  ["空 body", ""],
  ["空 JSON", "{}"],
  ["坏 JSON", "{not json"],
  ["只有 msgtype", '{"msgtype":"text"}'],
  ["未知 msgtype", '{"msgtype":"audio","audio":{"mediaId":"@x"}}'],
  ["数组", "[1,2,3]"],
  ["null", "null"],
]) {
  const r = parsePushPayload(raw);
  ok(label, r.rejected !== null && r.text === "", JSON.stringify(r));
}
{
  // 拒绝原因要能指导排查，别只说「无效」
  const r = parsePushPayload('{"msgtype":"audio","audio":{"mediaId":"@x"}}');
  ok("拒绝原因带 msgtype 与字段名", r.rejected.includes("audio") && r.rejected.includes("keys="), r.rejected);
}

console.log("== G) 兜底字段：content/message/body/msg ==");
for (const k of ["content", "message", "body", "msg"]) {
  ok(k, parsePushPayload(JSON.stringify({ [k]: `via ${k}` })).text === `via ${k}`);
}

console.log("== H) 任何情况下都不许把对象字符串化进 text ==");
{
  // 这是本测试存在的唯一理由：构造一堆 text 为对象的报文，逐个断言
  const shapes = [
    { text: { content: "a" } },
    { text: { foo: "bar" } },
    { text: [1, 2] },
    { text: { nested: { deep: true } } },
    { msgtype: "text", text: {} },
  ];
  for (const s of shapes) {
    const r = parsePushPayload(JSON.stringify(s));
    ok(`shape ${JSON.stringify(s).slice(0, 34)}`, !r.text.includes("[object Object]"), r.text);
  }
}

assert.equal(typeof parsePushPayload("x"), "object");
console.log(failures === 0 ? "\n✅ 全部通过" : `\n❌ ${failures} 条不符`);
process.exit(failures === 0 ? 0 : 1);
