#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""push.py — 播报客户端：把消息投进微信 ClawBot 桥的待发队列

给 cron 任务 / 任意脚本用。**它不直接发微信**，因为 ClawBot（腾讯 iLink Bot API）
只能回复、不能主动推送：每条消息必须带 contextToken，且只在收到用户消息后 24 小时内有效。
所以这里只做两件事：①把消息落盘成队列条目（一条一文件，rename 原子，无锁竞争）；
②敲一下桥的 /notify 让它立刻尝试 flush（桥不可达也没关系，它有 60 秒定时器兜底）。

用户当天没发过消息 → 消息留在队列，下次他发消息时一次性补发。

路径与地址可用环境变量覆盖：
  BRIDGE_ROOT   数据根目录（默认：本文件上级目录的上一级）
  BRIDGE_URL    桥地址（默认：http://127.0.0.1:8787；也可写在 config.json 的 host/port）

用法：
  push.py --title "标题" --text "正文"
  push.py --title "标题" --file /path/to/report.md
  echo "正文" | push.py --title "标题" --stdin
  push.py --source nightly-report --title ... --text ...   # source 用于日志与排查
  push.py --status                                         # 查看队列积压与上下文状态

播报元数据（2026-12-18 用户要求「任何推送都要带合约号、预测的区间、预测时间」）：
  --kind prediction|alert   这条推送的性质（缺省 alert）
  --contract 合约号   --band 预测区间   --at 预测时间
  桥端会把三项渲染成正文里的标准行（bridge/push-meta.mjs）：
    · kind=prediction：三项必须是真实值，缺项由桥降级成「不适用」并在正文前加 ⚠ 说明；
    · kind=alert（缺省）：告警 / 状态 / 榜单这类没有预测值的推送，缺项显示「不适用」。
  本客户端只透传调用方给的值：占位词（无 / 暂无 / 不适用 …）一律当没给，绝不派生、绝不编造。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import uuid
import datetime as dt
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("BRIDGE_ROOT") or HERE.parent)
PENDING = ROOT / "data" / "outbox" / "pending"
SENT = ROOT / "data" / "outbox" / "sent"
PEER_FILE = ROOT / "data" / "peer.json"
CONFIG = Path(os.environ.get("BRIDGE_CONFIG") or (ROOT / "config.json"))

MAX_PENDING = int(os.environ.get("BRIDGE_MAX_PENDING") or 60)   # 超限丢最旧（时效优先）
MAX_TEXT = 3800                                                  # 超长由桥再分片，这里先兜一道

# ---- 播报元数据（与 bridge/push-meta.mjs 同一口径，两边各有一份实现，改动要同步）----
KIND_PREDICTION = "prediction"
KIND_ALERT = "alert"
FIELD_LABELS = {"contract": "合约", "band": "预测区间", "at": "预测时间"}
# 「看起来填了、其实等于没填」的值：预测类推送里出现这些一律按缺失处理，
# 否则「合约：无」会被当成真实合约号发出去，比不写更糟。
PLACEHOLDER = re.compile(r"^(不适用|无|暂无|未知|待定|未定|缺|空|—+|−+|-+|\?+|n/?a|none|null|undefined|nil)$",
                         re.I)


def clean_value(v) -> str:
    """单个字段清洗：非字符串/数字、空白、占位词 → ""；其余压成单行并限长。"""
    if isinstance(v, bool):
        return ""
    if isinstance(v, (int, float)):
        if v != v or v in (float("inf"), float("-inf")):
            return ""
        v = str(v)
    if not isinstance(v, str):
        return ""
    s = " ".join(v.split())
    if not s or PLACEHOLDER.match(s):
        return ""
    return s[:120]


def build_meta(kind: str = "", contract: str = "", band: str = "", at: str = "") -> dict:
    """归一化一份 meta。未知 kind 一律按 alert（只显示不适用），不因为写了奇怪的 kind 就跳过校验。"""
    k = (kind or "").strip().lower()
    if k not in (KIND_PREDICTION, KIND_ALERT):
        k = KIND_ALERT
    return {"kind": k, "contract": clean_value(contract), "band": clean_value(band), "at": clean_value(at)}


def missing_fields(meta: dict) -> list:
    return [k for k in FIELD_LABELS if not (meta or {}).get(k)]


def _bridge_url() -> str:
    if os.environ.get("BRIDGE_URL"):
        return os.environ["BRIDGE_URL"].rstrip("/")
    try:
        cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
        return f"http://{cfg.get('host', '127.0.0.1')}:{int(cfg.get('port', 8787))}"
    except Exception:
        return "http://127.0.0.1:8787"


def enqueue(title: str, text: str, source: str = "manual", media: str = "", meta: dict | None = None) -> Path:
    PENDING.mkdir(parents=True, exist_ok=True)
    SENT.mkdir(parents=True, exist_ok=True)
    text = (text or "").strip()
    if len(text) > MAX_TEXT:
        text = text[:MAX_TEXT] + "\n…（正文过长已截断，完整版见服务器日志）"
    doc = {
        "id": f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}",
        "created_at": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source": source,
        "title": (title or "").strip()[:120],
        "text": text,
        # 播报元数据：桥端 flush 时按它渲染「合约 / 预测区间 / 预测时间」标准行。
        # 老条目没有这个键，桥按「三项不适用」的告警口径渲染，不会丢消息。
        "meta": meta if isinstance(meta, dict) else build_meta(),
    }
    if media:
        doc["file"] = media   # 桥端 flush 时先发附件再发正文
    name = dt.datetime.now().strftime("%Y%m%d-%H%M%S") + f"-{uuid.uuid4().hex[:6]}.json"
    path = PENDING / name
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)   # 原子落盘：桥不会读到半截文件
    _trim()
    return path


def _trim() -> None:
    files = sorted(PENDING.glob("*.json"))
    while len(files) > MAX_PENDING:
        old = files.pop(0)
        try:
            old.unlink()
            print(f"[push] 队列超限，丢弃最旧：{old.name}", file=sys.stderr)
        except Exception:
            break


def notify_bridge() -> bool:
    """敲一下桥，让它立刻 flush。失败只提示，不报错（定时器会兜底）。"""
    import urllib.request

    try:
        req = urllib.request.Request(_bridge_url() + "/notify", data=b"{}",
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=3) as resp:
            resp.read(200)
        return True
    except Exception as e:
        print(f"[push] 桥未响应（{type(e).__name__}），等定时器补发", file=sys.stderr)
        return False


def status() -> int:
    pending = sorted(PENDING.glob("*.json")) if PENDING.exists() else []
    sent = sorted(SENT.glob("*.json")) if SENT.exists() else []
    last_peer = "从未收到过消息（无法主动推送）"
    if PEER_FILE.exists():
        try:
            p = json.loads(PEER_FILE.read_text(encoding="utf-8"))
            last_peer = f"{p.get('peer')} @ {p.get('at')}"
        except Exception:
            pass
    print(f"待发 {len(pending)} 条 | 已发 {len(sent)} 条 | 最近可回复上下文：{last_peer}")
    for f in pending[-8:]:
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
            print(f"  - [{d.get('created_at')}] {d.get('source')}: {d.get('title')}")
        except Exception:
            print(f"  - {f.name}（解析失败）")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="微信 ClawBot 播报队列客户端")
    ap.add_argument("--title", default="")
    ap.add_argument("--text", default="")
    ap.add_argument("--file", default="", help="读取文件内容作为正文")
    ap.add_argument("--media", default="", help="附件文件的路径（桥端按 media_roots 白名单校验后随消息发出）")
    ap.add_argument("--stdin", action="store_true", help="从 stdin 读正文")
    ap.add_argument("--source", default="manual", help="来源标记，便于排查")
    ap.add_argument("--kind", default="", choices=["", KIND_ALERT, KIND_PREDICTION],
                    help="推送性质：prediction=预测（三项必须真实齐全）；alert=告警/状态（缺省，缺项显示不适用）")
    ap.add_argument("--contract", default="", help="合约号（原文里的真实值，没有就不给）")
    ap.add_argument("--band", default="", help="预测区间（原文里写明的区间，没有就不给）")
    ap.add_argument("--at", default="", help="预测时间（原文里写明的目标交易日/执行日，没有就不给）")
    ap.add_argument("--status", action="store_true", help="查看队列与上下文状态")
    a = ap.parse_args()

    if a.status:
        return status()

    text = a.text
    if a.file:
        p = Path(a.file)
        if not p.exists():
            print(f"[push] 文件不存在：{p}", file=sys.stderr)
            return 1
        text = p.read_text(encoding="utf-8", errors="replace")
    elif a.stdin:
        text = sys.stdin.read()

    if not text.strip() and a.media:
        text = "（正文见附件）"   # 桥端拒绝空正文；纯附件播报给个占位

    if not text.strip():
        print("[push] 正文为空，不入队", file=sys.stderr)
        return 1

    media = ""
    if a.media:
        p = Path(a.media)
        if not p.is_file():
            print(f"[push] 附件不存在：{p}", file=sys.stderr)
            return 1
        media = str(p.resolve())

    meta = build_meta(a.kind, a.contract, a.band, a.at)
    if meta["kind"] == KIND_PREDICTION:
        miss = missing_fields(meta)
        if miss:
            # 只吵、不丢：仍然入队，由桥在发送时降级成「不适用」并在正文前加 ⚠ 说明。
            # 这里绝不能替调用方补值 —— 编出来的合约/区间比不写更糟。
            print("[push] ⚠ 声明为预测但缺少：%s；桥会按「不适用」降级发送（未编造）"
                  % "、".join(FIELD_LABELS[k] for k in miss), file=sys.stderr)

    path = enqueue(a.title or a.source, text, a.source, media=media, meta=meta)
    print(f"[push] 已入队 {path.name}（title={a.title or a.source} source={a.source}"
          f"{' +附件 ' + media if media else ''}）")
    notify_bridge()
    return 0


if __name__ == "__main__":
    sys.exit(main())
