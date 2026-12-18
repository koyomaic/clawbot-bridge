// 仅用于隔离集成测试：不触网，记录桥实际尝试发送的微信文本。
import { EventEmitter } from "node:events";
import fs from "node:fs";

export class WeixinClient extends EventEmitter {
  async init() {}

  getAccounts() {
    return [{ id: "test-account", configured: true }];
  }

  async start() {
    let messages = [{ text: process.env.MOCK_MESSAGE || "玻璃现在怎么看" }];
    if (process.env.MOCK_MESSAGES) messages = JSON.parse(process.env.MOCK_MESSAGES);
    if (process.env.MOCK_SYNC_MESSAGE) {
      const message = JSON.parse(process.env.MOCK_SYNC_MESSAGE);
      this.emit("message", {
        from: message.from || "test-peer",
        accountId: message.accountId || "test-account",
        text: message.text,
      });
    }
    for (const [index, message] of messages.entries()) {
      setTimeout(() => {
        this.emit("message", {
          from: message.from || "test-peer",
          accountId: message.accountId || "test-account",
          text: message.text,
        });
      }, Number(message.delay ?? 20 + index * 100));
    }
  }

  async getReplyCapability() {
    return { canReply: true };
  }

  async sendText(account, peer, text) {
    if (text.startsWith("还没办完") && process.env.MOCK_PROGRESS_DELAY_MS) {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.MOCK_PROGRESS_DELAY_MS)));
    }
    if (process.env.MOCK_SEND_DELAY_PATTERN && new RegExp(process.env.MOCK_SEND_DELAY_PATTERN).test(text)) {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.MOCK_SEND_DELAY_MS || 1000)));
    }
    let success = true;
    const pattern = process.env.MOCK_SEND_FAIL_PATTERN;
    if (pattern && new RegExp(pattern).test(text)) {
      const left = Number(this._failuresLeft ?? process.env.MOCK_SEND_FAILURES ?? 1);
      if (left > 0) {
        success = false;
        this._failuresLeft = left - 1;
      }
    }
    fs.appendFileSync(
      process.env.MOCK_SEND_FILE,
      JSON.stringify({ account, peer, text, success, at: Date.now() }) + "\n",
    );
    return { success };
  }
}
