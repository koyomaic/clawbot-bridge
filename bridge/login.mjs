// login.mjs — 微信 ClawBot 扫码登录（一次性；凭证落在 $BRIDGE_STATE，默认 <repo>/state）
//
//   npm run login              首次登录
//   npm run login -- --force   换号 / 凭证失效后重登
//
// 终端会打印二维码（ASCII）与二维码原始 URL。ASCII 扫不出来就把 URL 发到手机微信里打开，
// 或丢进任意二维码生成器再扫。
//
// 前置：手机微信 → 我 → 设置 → 插件 → 开启「ClawBot」
// 登录成功后：重启桥接进程（systemctl restart clawbot-bridge 或 npm start）
import { WeixinClient } from "wechat-channel";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.BRIDGE_ROOT || path.resolve(HERE, "..");
const STATE_DIR = process.env.BRIDGE_STATE || path.join(ROOT, "state");
fs.mkdirSync(STATE_DIR, { recursive: true });

const client = new WeixinClient({
  stateDir: STATE_DIR,
  log: (m) => console.log(`[login] ${m}`),
  errorLog: (m) => console.error(`[login][err] ${m}`),
});

await client.init();

const force = process.argv.includes("--force");
const accounts = client.getAccounts();
if (accounts.length && accounts[0].configured && !force) {
  console.log(`已存在登录账户：${accounts[0].id}（要重新登录加 --force）`);
  process.exit(0);
}

console.log(`开始扫码登录（默认 8 分钟超时，凭证目录 ${STATE_DIR}）……`);
const result = await client.login({
  timeoutMs: Number(process.env.BRIDGE_LOGIN_TIMEOUT_MS || 480000),
  force,
});

if (result.success && result.account) {
  console.log(`\n登录成功：account=${result.account.id}`);
  console.log("下一步：");
  console.log("  1) 重启桥接进程（systemctl restart clawbot-bridge）");
  console.log("  2) 在微信里给机器人发一条消息（比如「早」）激活回复上下文");
  console.log("  3) 之后 24 小时内的定时播报才能送达");
  process.exit(0);
} else {
  console.error(`登录失败：${JSON.stringify(result)}`);
  process.exit(1);
}
