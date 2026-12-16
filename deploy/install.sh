#!/bin/bash
# install.sh — 一键安装 clawbot-bridge
#
#   ./deploy/install.sh                                  # 数据与日志放在仓库目录内
#   sudo ./deploy/install.sh --root /var/lib/clawbot     # 数据与日志放别处（推荐生产用法）
#   ./deploy/install.sh --no-systemd                     # 只装依赖 + 建目录 + 生成 config.json
#   sudo ./deploy/install.sh --force-unit                # systemd unit 已存在时也按模板重写
#
# 幂等：重复执行不会覆盖已有的 config.json、登录凭证与 systemd unit
#       （unit 里本地调过的 MemoryMax 等参数不会被冲掉；要按模板重写加 --force-unit）。
set -euo pipefail

BRIDGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRIDGE_ROOT="$BRIDGE_DIR"
USE_SYSTEMD=1
FORCE_UNIT=0
UNIT_NAME="clawbot-bridge.service"

while [ $# -gt 0 ]; do
  case "$1" in
    --root) BRIDGE_ROOT="$2"; shift 2 ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    --force-unit) FORCE_UNIT=1; shift ;;
    --unit) UNIT_NAME="$2"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "未知参数：$1"; exit 2 ;;
  esac
done

echo "==> 仓库目录：$BRIDGE_DIR"
echo "==> 数据根目录：$BRIDGE_ROOT"

# 1) 依赖
if [ ! -d "$BRIDGE_DIR/node_modules/wechat-channel" ]; then
  echo "==> npm install"
  (cd "$BRIDGE_DIR" && npm install --no-audit --no-fund)
else
  echo "==> 依赖已存在，跳过 npm install"
fi

# 2) 目录
mkdir -p "$BRIDGE_ROOT/data/outbox/pending" "$BRIDGE_ROOT/data/outbox/sent" "$BRIDGE_ROOT/logs" "$BRIDGE_ROOT/state"
chmod 700 "$BRIDGE_ROOT/state" 2>/dev/null || true   # 里面是微信登录凭证

# 3) 配置
CFG="$BRIDGE_ROOT/config.json"
if [ ! -f "$CFG" ]; then
  cp "$BRIDGE_DIR/config.example.json" "$CFG"
  chmod 600 "$CFG"
  echo "==> 已生成 $CFG（含示例路由，请按需修改；此文件不会入库）"
else
  echo "==> 配置已存在，保留不动：$CFG"
fi

# 4) systemd
if [ "$USE_SYSTEMD" = "1" ]; then
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "!! 本机没有 systemd，跳过服务安装（可用 npm start 前台跑，或自己配 supervisor）"
  else
    UNIT="/etc/systemd/system/$UNIT_NAME"
    if [ "$(id -u)" != "0" ]; then
      echo "!! 安装 systemd 服务需要 root：sudo $0 --root $BRIDGE_ROOT"
      echo "   （已跳过服务安装，其余步骤完成）"
    else
      if [ -f "$UNIT" ] && [ "$FORCE_UNIT" != "1" ]; then
        # 2026-12-16：原来每次都按模板重写 unit，本地调过的 MemoryMax/MemoryHigh
        # （并发槽放开后必须调大）会被静默冲回模板值。改成默认保留，--force-unit 才重写。
        echo "==> systemd unit 已存在，保留不动：$UNIT"
        echo "    （本地改动不会被冲掉；要按模板重写请加 --force-unit）"
        systemctl daemon-reload
        systemctl enable "$UNIT_NAME" >/dev/null 2>&1 || true
      else
        sed -e "s|__BRIDGE_DIR__|$BRIDGE_DIR|g" \
            -e "s|__BRIDGE_ROOT__|$BRIDGE_ROOT|g" \
            -e "s|__BRIDGE_CONFIG__|$CFG|g" \
            -e "s|__BRIDGE_STATE__|$BRIDGE_ROOT/state|g" \
            "$BRIDGE_DIR/deploy/clawbot-bridge.service" > "$UNIT"
        systemctl daemon-reload
        systemctl enable "$UNIT_NAME" >/dev/null 2>&1 || true
        echo "==> 已安装并 enable $UNIT_NAME"
      fi
    fi
  fi
fi

cat <<EOF

安装完成。接下来三步：

  1) 扫码登录微信 ClawBot（先在手机微信里开启：我 → 设置 → 插件 → ClawBot）
       cd $BRIDGE_DIR
       BRIDGE_ROOT=$BRIDGE_ROOT BRIDGE_STATE=$BRIDGE_ROOT/state npm run login

  2) 启动桥
       sudo systemctl start $UNIT_NAME        # 或：npm start

  3) 在微信里给机器人发一条消息（比如「早」）激活回复上下文，然后自测播报：
       BRIDGE_ROOT=$BRIDGE_ROOT python3 $BRIDGE_DIR/client/push.py \\
         --title "自检" --text "播报链路已打通"

排查：
  curl -s http://127.0.0.1:8787/health
  BRIDGE_ROOT=$BRIDGE_ROOT python3 $BRIDGE_DIR/client/push.py --status
  tail -f $BRIDGE_ROOT/logs/bridge.log
EOF
