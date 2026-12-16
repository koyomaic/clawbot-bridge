#!/bin/bash
# patch-wechat-channel-aeskey.sh — 修 wechat-channel@1.1.0 出站媒体 aes_key 编码错误
#
# 症状（2026-12-09 实战踩到）：bot 发的图片在微信里显示「图片已过期或已被清理」。
# 根因：sender-media.js 把 uploader 返回的 hex 字符串 aeskey 先 Buffer.from(hex,"hex")
# 转成 16 原始字节，sender.js 再 base64 → 发出 base64(原始字节)；而腾讯官方
# openclaw-weixin（src/cdn/upload.ts + send.ts）的口径是 aeskey 保持 hex 字符串、
# Buffer.from(hex文本).base64 = base64(hex文本)。手机微信图片管线按官方口径解 key，
# 拿到错 key → 解密失败 → 统一显示「已过期或已被清理」。文件管线宽容所以 html
# 附件没暴露问题，图片管线不容错。
#
# 修法：删掉三处（video/image/file）的 hex→Buffer 转换，让 sender.js 的
# Buffer.from(aeskey).toString("base64") 作用于 hex 文本，与官方逐字节一致。
#
# 用法：npm install/update 之后重跑本脚本即可（幂等：已打过则跳过）。
set -euo pipefail
F="$(dirname "$0")/../node_modules/wechat-channel/dist/messaging/sender-media.js"
[ -f "$F" ] || { echo "找不到 $F（先 npm install）"; exit 1; }
if grep -q 'Buffer.from(uploaded.aeskey, "hex")' "$F"; then
  sed -i 's/aeskey: Buffer\.from(uploaded\.aeskey, "hex"),/aeskey: uploaded.aeskey,/g' "$F"
  echo "已打补丁：$F"
else
  echo "补丁已在（无需重复）：$F"
fi
grep -n 'aeskey: uploaded.aeskey,' "$F"
