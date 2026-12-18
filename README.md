# clawbot-bridge

把**微信 ClawBot** 接进你自己的应用 —— 不需要 OpenClaw。

微信在 2026-03 上线了官方插件 **ClawBot**（微信 → 我 → 设置 → 插件），底层是腾讯的
**iLink Bot API**。官方给的路是接 OpenClaw，但协议本身是开放的：这个项目提供一个
**独立常驻的桥接进程**，把 ClawBot 变成你任何脚本、cron 任务、监控告警的**播报出口**，
外加一个可选的**微信问答入口**（关键词路由到任意 CLI agent）。

```
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![platform](https://img.shields.io/badge/platform-Linux-lightgrey.svg)](#)
```

> **English TL;DR** — WeChat's official *ClawBot* plugin exposes Tencent's iLink Bot API.
> Upstream only ships an OpenClaw channel plugin. `clawbot-bridge` is a **standalone**
> daemon (no OpenClaw required) that turns ClawBot into a **notification sink** for your
> cron jobs / scripts / alerts, plus an optional **inbound router** that maps WeChat
> keywords to any CLI agent (defaults to `opencode run`). It solves the one thing that
> breaks naive integrations: **iLink can only *reply*, never push** — so outbound messages
> are queued on disk and flushed whenever a valid reply context exists.

---

## 目录

- [必读：ClawBot 只能回复，不能主动推送](#必读clawbot-只能回复不能主动推送)
- [它能干什么](#它能干什么)
- [架构](#架构)
- [快速开始](#快速开始)
- [三种接入方式](#三种接入方式)
- [微信问答路由（可选）](#微信问答路由可选)
- [配置项](#配置项)
- [部署与运维](#部署与运维)
- [故障排查](#故障排查)
- [安全与合规](#安全与合规)
- [已知限制](#已知限制)

---

## 必读：ClawBot 只能回复，不能主动推送

这是所有 iLink 集成都会踩的坑，也是本项目存在的主要理由。

微信要求**每条发出的消息都携带 `contextToken`**，而这个 token 只能从**你收到的消息**里拿到，
且**24 小时**后过期。也就是说：

| 场景 | 能不能发 |
|---|---|
| 用户刚给你发过消息，你回他 | ✅ 能 |
| 用户 3 小时前发过消息，你的 cron 现在要推日报 | ✅ 能（token 还在有效期） |
| 用户一整天没理你，你的 cron 要推日报 | ❌ **发不出去**（`missing_context` / `expired`） |
| 你想给用户发一条"主动"的营销消息 | ❌ 永远不行，协议层面就没这个能力 |

`wechat-channel` 把这个能力暴露为 `getReplyCapability()`，返回四种不可回复原因：
`missing_context`（从未收到该用户消息）、`expired`（超过 24 小时）、
`session_expired`（会话失效，需重新扫码）、`not_connected`（未连接）。

### 本项目的解法：落盘队列 + 上下文可用时补发

```
cron/脚本 ──► 队列文件（data/outbox/pending/*.json）
                     │
                     ├─ 上下文可用 ──► 立即发送 ──► 归档到 sent/
                     └─ 上下文不可用 ─► 原地等待
                                        │
                        用户下次发消息 ──┘──► 一次性补发（默认每轮最多 6 条）
```

三个 flush 触发点：**收到用户消息时**、**队列写入方敲 `/notify` 时**、**每 60 秒定时器**。

**实践建议**：养成每天早上给机器人发一句「早」的习惯 —— 打招呼类消息被单独识别，
只刷新上下文 + 回一句确认，**不会**触发任何跑批。这一句就换来了当天 24 小时内所有
定时播报的正常送达。

消息**不会因为发不出去而丢失**：队列上限默认 60 条，超限丢**最旧**的（时效优先），
所有收发都有日志可查。

---

## 它能干什么

**播报出口（核心）**

- 📤 **任意脚本 → 微信**：一个 Python 客户端 `client/push.py`，或直接 `curl` 打 HTTP 接口
- 🔁 **钉钉 webhook 无缝改道**：接住钉钉自定义机器人的 POST 载荷（`msgtype: text|markdown`），
  已有钉钉推送的项目**改一行配置**就能把播报转进微信，业务代码零改动
- 🧾 **可靠投递**：落盘队列、原子写入（`rename`）、发送后归档、超长自动分片（默认 1800 字/条）
- 📎 **附件**（可选，**默认关闭**）：队列条目带 `file` 绝对路径 → 走 `wechat-channel` 的
  `sendMedia`（图片/视频/文件），**先发附件再发正文**；配了 `media_roots` 白名单才发，
  白名单 + 大小上限防任意文件外发
- 📮 **双通道**：可选同时镜像到钉钉企业机器人单聊（微信发不出去时的兜底）

**问答入口（可选，`routes` 与 `fallback` 都留空即关闭）**

- 💬 **关键词路由**：微信里发「xxx 现在怎么看」→ 在指定目录无头起 `opencode run --agent <id>`
  → 结果直接回到微信
- 🔒 **与定时任务互斥**：问答和 cron 跑批共用同一套 `flock`（单锁，或 `lock_slots` 路并发槽），
  不会两个 LLM 会话抢内存
- 🧠 **只提示不拒答**：可用内存偏低、跑批槽被占着、前面还有排队 —— 都只在回执那句
  「收到，…」里附一条说明，然后照常执行（小内存机器上「拒绝起跑」几乎等于永久拒答）
- 🧷 **兜底不拒答**：没命中关键词的消息一律交给通用助手（`fallback`），任何提问都有实质回应
- 🔢 **问答排队不拒答**：并发提问进 `chatQueue` 排队（并发窗口 = `chat_concurrency`，默认等于
  `lock_slots`），不会被「正在忙」挡回去，只告诉你前面还有几条
- ✋ **问答 ≠ 跑批**：问业务 agent 默认只读现有产出作答，**不会**擅自跑整套日度 SOP 改台账；
  规则只初筛疑似跑批，默认再由兜底模型按整句语义确认；模型异常或无法确定时保持只读

**运维友好**

- systemd 单元模板 + 一键安装脚本，崩溃自动重启
- `/health` 一眼看清：登录账户、回复上下文、队列积压、可用内存
- 全链路日志：队列条目带 `source` 标记；问答记 `路由 → …` 与 `回复 <标签>（模式，退出码，用时）：<正文摘要>`
  （用户侧回复不带标签，排查看日志）

---

## 架构

```
                       ┌─────────────────────────────────────────────┐
   你的 cron / 脚本     │              clawbot-bridge                 │
  ┌──────────────┐     │                                             │
  │ push.py      │────►│  data/outbox/pending/*.json                 │      ┌──────────┐
  └──────────────┘     │            │                                │      │          │
                       │            ▼                                │      │  微信     │
  ┌──────────────┐     │  ┌──────────────────┐   contextToken 可用?  │      │ ClawBot  │
  │ 已有钉钉推送  │────►│  │  flush 调度器     │───────────────────────┼─────►│  联系人   │
  │ (webhook)    │ :8787│  │  · 收到消息时     │                       │      │          │
  └──────────────┘     │  │  · /notify 时     │   ◄───────────────────┼──────┤          │
                       │  │  · 每 60s         │      用户发来的消息     │      └──────────┘
  ┌──────────────┐     │  └──────────────────┘                       │           │
  │ curl / 其他   │────►│            │                                │           │
  └──────────────┘     │            ▼ (可选)                         │           ▼
                       │  关键词路由 ─► flock ─► opencode run ─► 回复  │      你的手机
                       │                                             │
                       │  (可选) 钉钉镜像 ────────────────────────────┼──► 钉钉单聊
                       └─────────────────────────────────────────────┘
```

数据流的关键点：**微信永远是"被动回复"的一端**，桥的核心资产是那个磁盘队列。
桥挂了消息不丢（还在队列里），重启后继续 flush。

---

## 快速开始

### 前置条件

| 项 | 要求 |
|---|---|
| 手机微信 | 更新到支持插件的版本，**我 → 设置 → 插件 → 开启「ClawBot」** |
| 服务器 | Linux + Node.js ≥ 22.13（使用内置 `node:sqlite`，实测 v24）、Python ≥ 3.8（仅 `push.py` 需要） |
| 命令行工具 | `flock`（util-linux）、`timeout`（coreutils）、`bash` —— 仅问答路由需要 |
| 网络 | 能访问 `ilinkai.weixin.qq.com`（登录与消息收发） |

### 1. 安装

```bash
git clone git@github.com:koyomaic/clawbot-bridge.git
cd clawbot-bridge
./deploy/install.sh                       # 数据放仓库内（试用）
sudo ./deploy/install.sh --root /var/lib/clawbot   # 数据放仓库外（推荐，升级不动数据）
```

`install.sh` 是幂等的：装 npm 依赖、建目录、从模板生成 `config.json`（**不会覆盖已有的**）、
装并 enable systemd 服务。**systemd unit 已存在也保留不动** —— 本地调过的
`MemoryMax` / `MemoryHigh` 不会被冲回模板值；要按模板重写加 `--force-unit`。

### 2. 扫码登录

```bash
cd clawbot-bridge
BRIDGE_ROOT=/var/lib/clawbot BRIDGE_STATE=/var/lib/clawbot/state npm run login
```

终端会打印 ASCII 二维码；扫不出来就用它同时打印的 URL（发到手机微信里打开，
或丢进任意二维码生成器）。二维码过期会**自动刷新，最多 3 次**，整个登录窗口 8 分钟。

凭证落在 `$BRIDGE_STATE`（默认 `state/`，已 gitignore，权限 700）。**这个目录等于你的微信机器人身份，别泄露、别提交。**

### 3. 启动并自测

```bash
sudo systemctl start clawbot-bridge
curl -s http://127.0.0.1:8787/health
# {"ok":true,"account":"xxxx-im-bot","peer":null,"pending":0,...}
```

**在微信里给机器人发一条消息**（比如「早」）—— 这一步激活回复上下文，`peer` 字段才会有值。
然后：

```bash
BRIDGE_ROOT=/var/lib/clawbot python3 client/push.py --title "自检" --text "播报链路已打通"
```

微信里应该秒收到这条消息。

---

## 三种接入方式

### A. 命令行 / 脚本（最简单）

```bash
export BRIDGE_ROOT=/var/lib/clawbot      # 让 push.py 找到队列目录

python3 client/push.py --title "夜间备份" --text "备份完成，用时 42 分钟"
python3 client/push.py --title "日报" --file /var/reports/today.md
some_command | python3 client/push.py --title "构建输出" --stdin --source ci
python3 client/push.py --status          # 看积压与上下文状态
```

crontab 示例：

```cron
30 7 * * 1-5 BRIDGE_ROOT=/var/lib/clawbot /usr/bin/python3 /opt/clawbot-bridge/client/push.py \
             --source daily-report --title "早报" --file /var/reports/morning.md \
             >> /var/log/clawbot-push.log 2>&1
```

`push.py` 只做两件事：**落盘队列** + **敲 `/notify`**。桥没启动也能正常入队（会有 stderr 提示），
等桥起来后自动补发 —— 这意味着**播报方永远不阻塞、不失败**。

### B. HTTP 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/push` | 入队一条消息：`{"title":"…","text":"…","source":"…","file":"<可选，附件绝对路径>","meta":"<可选，合约/预测区间/预测时间>"}` |
| `POST` | `/dingtalk` | 钉钉 webhook 兼容入口（见下） |
| `POST` | `/notify` | 只触发一次 flush，不入队（`push.py` 用的就是它） |
| `GET` | `/health` | 账户 / peer / 积压数 / 路由 / 可用内存 / **发送端健康度** / **播报元数据降级计数** |

```bash
curl -s -X POST http://127.0.0.1:8787/push \
  -H 'Content-Type: application/json' \
  -d '{"title":"磁盘告警","text":"/dev/vda3 使用率 91%","source":"monitor"}'
# {"errcode":0,"errmsg":"queued"}
```

**返回码约定**：成功入队返回 `{"errcode":0,"errmsg":"queued"}`（HTTP 200）——
兼容只看 `errcode == 0` 判成功的钉钉 webhook 调用方。
**报文认不出来时返回 HTTP 400 + `{"errcode":400,"errmsg":"<原因>"}`**，不会假装成功。

### 附件（可选）：队列条目带 `file` 字段

队列条目多带一个 `file`（**绝对路径**），桥 flush 时**先发附件、再发正文**：

```bash
curl -s -X POST http://127.0.0.1:8787/push \
  -H 'Content-Type: application/json' \
  -d '{"title":"玻璃日盘","text":"见附图","source":"report","file":"/srv/reports/fg.png"}'
```

- **默认关闭**：不配 `media_roots`（或空数组）= 附件关闭，带 `file` 的入队直接 **400 拒绝**。
  配了才发，且只放行白名单内的路径 —— `/push` 只监听 127.0.0.1，但接口毕竟吃文件路径，
  不设白名单等于本地任意文件外发，所以公开仓默认不给任何路径
- **大小上限**：`media_max_mb`（默认 20MB）
- **毒丸保护**：入队和 flush 各预检一次。flush 时文件已被轮转/删除 → 只跳过附件、正文照发；
  通道故障（发送失败）→ 整批留在 pending 重试（重试只重发附件，不会先漏一遍正文）
- **依赖 vendor 补丁**：wechat-channel@1.1.0 出站媒体 aes_key 编码有 bug（图片在微信里显示
  「已过期或已被清理」），要跑一次 `deploy/patch-wechat-channel-aeskey.sh`。
  **`npm install`/升级后必须重跑**（没有 postinstall 自动挂载）；脚本用 `grep` 判断「已打过」，
  上游改了被 patch 的那一行会误报「补丁已在」，升级后请实际发张图验证

### 播报元数据：每条推送都带「合约 / 预测区间 / 预测时间」

起因（2026-12-18 用户要求）：「任何推送的图片或者消息，都要带合约号、预测的区间、预测时间，
不然容易懵。」—— 读者在微信里看到一条推送，应该一眼知道说的是哪个合约、预测哪一段、预测哪一天。

**每条出站消息的正文第二行固定是这一行**（`bridge/push-meta.mjs`，纯函数，带回归测试）：

```
合约：FG2703 ｜ 预测区间：875–885 ｜ 预测时间：2026-12-18
```

| kind | 用在哪 | 三项要求 |
|---|---|---|
| `prediction` | 预测 / 交易类推送 | 三项必须都是**真实值**；缺任一项 → 降级成 `alert`，缺的项显示「不适用」，正文前加 ⚠ 说明缺了什么 |
| `alert`（缺省） | 告警 / 状态 / 哨兵 / 榜单 | 本来就没有预测值的项显示「不适用」，有真实值的项照常显示（如盯盘提醒有合约和执行日、没有预测区间） |

规矩只有三条：

- **元数据行永远存在**：老队列条目（没有 `meta` 字段）也照发，只是三项写「不适用」—— 宁可少说，不可丢消息
- **绝不编造**：桥只做清洗、校验、渲染，值全部来自调用方；`无 / 暂无 / 未知 / 待定 / — / n/a` 这类
  「看起来填了、其实等于没填」的占位词一律按缺失处理
- **kind 只认声明**：没声明 `prediction` 的，绝不因为「凑齐了三项」就升级成预测；未知 kind 一律按 `alert`

命令行（`client/push.py`）：

```bash
python3 client/push.py --title "【RSI】FG研判" --text "多 · FG2703" \
  --kind prediction --contract FG2703 --band "875–885" --at 2026-12-18
# 缺项只告警、不丢消息：照常入队，由桥在发送时降级成「不适用」并在正文前加 ⚠
```

HTTP（只有原生报文认 `meta`；钉钉兼容报文一律不给 —— 外部 webhook 不该决定这条推送说的是哪个合约）：

```bash
curl -s -X POST http://127.0.0.1:8787/push -H 'Content-Type: application/json' \
  -d '{"title":"…","text":"…","source":"rsi",
       "meta":{"kind":"prediction","contract":"FG2703","band":"875–885","at":"2026-12-18"}}'
# 声明 prediction 却缺项 → HTTP 400（不静默降级：HTTP 调用方能立刻看到失败并修正）
```

`GET /health` 的 `meta.degraded_total` 是「声明为预测却缺字段、被降级发出」的累计条数：
**不为 0 说明有生产者该补 meta 而没补**（消息照发，只是缺的那几项写「不适用」）。

### 播报节流（可选）：同一指纹的推送 15 分钟只入队一条

起因是一个真实场景：盯盘脚本对**同一个信号**在 90 分钟里推了 11 条（入场/关闭
来回翻），每条只有价位、时间在变 —— 微信里刷成这样，用户的感受是「乱七八糟」，
不是「盯盘真勤快」。

桥侧解法（`bridge/throttle.mjs`，默认**关闭**，配 `throttle_sec` 开启）：

- **指纹 = 标题+正文抹掉全部数字后的骨架**。价格漂移不触发；文字真变了
  （状态翻转、更正、改写）指纹不同，照常放行
- 同一指纹在冷却窗内（默认 15 分钟，**滚动窗口**）只入队一条，其余直接丢弃
  并在响应里如实标注：`{"errcode":0,"errmsg":"throttled","throttled":true,...}`。
  注意这不是「失败伪装成功」—— 这是有意的丢弃，且调用方想知道就能知道；
  真正的失败（报文解析被拒）永远是 400
- **安全类永不节流**（宁重复勿丢失）：止损已破 / 铁律出场 / 挂单触及 / 数据故障 /
  跌停涨停 / 死线哨兵 / 自检 / 告警 / 失败 —— 豁免表可用 `throttle_never` 覆盖。
  这组关键词刻意做得特异：盯盘常规推文里出现的「熔断状态未知」「闸门FAIL」
  **不在**豁免表里，否则节流会被整个废掉
- 状态在内存里（进程重启即清零，只丢 15 分钟的记忆）；`GET /health` 的
  `throttle.suppressed_total` 可以看到本次启动以来累计压掉了多少条

> 这条修改了 `/push` 的契约（同指纹重复推送可能被丢），所以默认关闭、
> 部署方显式开。判定逻辑带独立回归测试（`npm test` 里用真实刷屏序列当夹具：
> 11 条压到 5 条，且首末状态都送达）。

> 这一条是踩坑换来的：早期版本对任何报文都回 `errcode:0`，于是钉钉 text 报文
> `{"msgtype":"text","text":{"content":"…"}}` 被 `doc.text || ""` 取成**对象**、
> `String()` 之后变成字面量 `"[object Object]"` 一路发到微信上，调用方还以为成功了。
> 现在解析逻辑在 `bridge/payload.mjs`，非字符串的 `text` 必须被明确解开或明确拒绝，
> 绝不允许靠 `String()` 兜底；`npm test` 里有专门一组断言盯着这件事。

默认只监听 `127.0.0.1`，**不要**直接暴露到公网。

### C. 已有钉钉推送的项目：改一行配置

如果你项目里已经有"往钉钉自定义机器人 webhook POST"的代码（很多国内项目都有），
**不用改代码**，把 webhook 地址指向本桥即可：

```diff
- "webhook": "https://oapi.dingtalk.com/robot/send?access_token=xxx"
+ "webhook": "http://127.0.0.1:8787/dingtalk"
```

桥认这些载荷，自动提取标题与正文（完整清单见 `bridge/payload.mjs`）：

```jsonc
{"msgtype": "markdown", "markdown": {"title": "标题", "text": "正文"}}   // 钉钉 markdown
{"msgtype": "text", "text": {"content": "正文"}}                        // 钉钉 text
{"msgtype": "link", "link": {"title": "…", "text": "…", "messageUrl": "…"}}
{"msgtype": "actionCard", "actionCard": {"title": "…", "text": "…", "btns": [...]}}
{"msgtype": "feedCard", "feedCard": {"links": [...]}}
{"title": "标题", "text": "正文", "source": "my-app"}                   // 本桥原生
裸文本 body（curl --data-binary 'hello'）                                // 当正文收
```

**实测案例**：某研究类项目的 `dt_push.py` 会自动探测 `data/dt_webhook.json` 或
`config.json` 里的 `dingtalk.webhook`，把地址换成本桥之后，它原有的全部推送纪律
（同内容 60 秒去重、失败重试 1 次、access_token 缓存、白名单事件才推）一行没改，
消息直接出现在微信里。这个配置文件通常在 `.gitignore` 内，所以**连仓库都不会变脏**。

想让微信和钉钉同时收到？在 `config.json` 的 `dingtalk` 段填上企业应用的
`app_key` / `app_secret` / `user_ids`，桥会在发微信的同时镜像一份到钉钉单聊。

---

## 微信问答路由（可选）

在 `config.json` 里配 `routes`，微信消息就会按关键词路由到指定的 CLI agent；
**再配一个 `fallback`，没命中关键词的消息也照样有人接**。
一条消息命中多条路由时（「甲醇和玻璃现在怎么看」），命中的几条**都会跑**（并发窗口内并行、
超出则排队），每条路由只答自己那仓 —— 不会只答半边；多条回复按实际完成先后发送。
ASCII 关键词按整词匹配，所以 `ma` 不会误中 `format`；`MA605`、`FG609` 这类品种加 3~4 位合约数字也能命中；
中文仍按子串匹配。**给用户的回复里不带路由标签**
（2026-12-16 起：用户不需要看是哪个 agent 在答），标签只写进日志与槽登记。
明确的调度/服务器/修复操作（改定时、归档、推送代码、重启服务、修数据源或脚本等）即使带品种名也交给 `fallback`，
避免只读业务 agent 接到动手任务；混合消息只办理调度/操作部分，不把其中的跑批字样扩散成业务仓授权。
若这类消息到达时没有配置 `fallback`，桥会明确说明未办理、未交给业务仓，绝不降级执行其中的跑批子句。
无关键词的「继续」「继续持有吗」等追问会继承 30 分钟内的上一轮路由。

```jsonc
{
  "agent_bin": "opencode",
  "model": "provider/model-id",
  "chat_timeout": 900,
  "lock_file": "/var/lib/clawbot/data/job.lock",   // 与 cron 跑批共用同一把锁
  "lock_wait_sec": 600,        // 跑批可能十几分钟，等它比直接失败好
  "min_mem_kb": 120000,        // 只是「会偏慢」的提示阈值，不拒绝回答
  "routes": [
    { "label": "代码审查", "match": ["代码", "review", "cr"],
      "repo": "/srv/projects/my-app", "agent": "code-reviewer" },
    { "label": "运维助手", "match": ["服务器", "磁盘", "日志"],
      "repo": "/srv/ops", "agent": "ops-agent" }
  ],
  "fallback": {                // 兜底：认不出的消息全归它
    "label": "兜底助手",
    "repo": "/srv/assistant",  // 指向一个与业务无关的工作区
    "agent": "assistant",
    "chat_timeout": 1500
  }
}
```

命中后桥执行（**问答模式**，默认）：

```bash
bash bridge/lock-run.sh <lock_file> 600 "<label>" \
  'cd <repo> && timeout 900 opencode run --format json --agent <agent> --model <model> \
   --auto --archived --standalone --title "<label>" "$(cat <临时 prompt 文件>)"'
```

`lock_slots>1` 时改用 `bridge/slot-run.sh` 等待任一并发槽。两种包装器都只负责取锁与透传命令退出码。

同一路由 30 分钟内，最近一次会话已成功且答复已送达时，新提问再加 `--session <sessionID>`；
中断、失败或成功未送达的会话不会被新提问暗中复用，也不会越过它接更早会话；尚未执行的后续 `queued`
不会遮蔽此前成功会话。换路由则把最近几轮用户消息与最终答复注入 prompt，不共用旧 session。
任务中断或没抢到执行空档后发「继续」，会恢复原始请求及原问答/跑批/分仓约束：有原 session 就接着办；
无 session 的跑批只有持久化 `launchState=not-started` 才能直接重新排队。只有 `lock-run.sh` 或 `slot-run.sh`
写出的等锁专属标记、退出码 75 且没有任何正文同时成立才记为 `not-started`；agent 自己退出 75 仍算已启动。
首事件前超时、非零退出、输出丢失记为 `started`，旧记录或异常路径无法确定时保持未知。对 `failed`、
`partial`、`interrupted` 中任何 `started`／未知且无 session 的跑批，普通「继续」都只提示核对已有产出，
不会盲重跑；用户核实后再发「确认从头重跑」才会获得一次明确的重跑授权。
手工续办和 `queued` 启动恢复都按原路由、原任务组逐子句恢复授权；旧记录缺 `mode` 或 `scope` 时，
也会从原组全部分支保守重建，不因只剩一个未完成分支而放宽边界。连 `groupId` 也没有的旧记录始终逐子句识别，
并从原话补充仍能识别的分仓边界；不能证明属于当前路由的跑批授权一律不继承。已从当前配置删除的路由不会因
数据库里还留着旧 repo/agent 而再次执行。
已成功且已送达的任务不会因一句「继续」再跑一遍。任务与对话保存在 `$BRIDGE_ROOT/data/chat-context.sqlite`
（数据库及 WAL 权限 0600），完整记录原请求、路由、模式、启动状态、session、答复和送达状态；内存只加载最近 20 轮，
跨路由只注入 30 分钟内已送达的摘要。旧版 `chat-context.json` 首次启动自动导入一次，原文件保留不删除。
受理先落库再回执；重启后 `queued` 自动恢复，`running` 只标记为 `interrupted`，必须发「继续」才续办。
同一联系人的续办全过程串行，接替时还在同一 SQLite 事务里核对旧任务状态与单调版本号；
并发或过期「继续」至多创建一个后续任务。任务终态和完整答复先落库再发微信：即使恰在发送前崩溃，
重启也只补发持久化原文，不会再次调用 agent。成功未送达的补发资格独立于后续 successor 任务组保留，
并直接查询 SQLite 整个有效时间窗，不受内存轮数或 50 条展示窗口限制；一次补发失败或后续新任务完成
都不会把它抹掉，之后发「继续」仍只补发原文。

先回一句带预计时长的回执（前面有排队、内存偏紧、或跑批槽被占着会一并说明原因；回执里不带路由名）。
从入队起超过 `progress_after_sec`（默认 180 秒）发一行进度，排队等待也算；期间发「进度」或「搞定了吗」可直接查。
回执、进度和最终答复都固定发到原微信对端；发送失败不会记成「答复已发」，已成功执行的未送达任务续办时只重述结果，不重复操作。
正常跑完只取 JSONL 里最后一个有正文的 assistant message，整理成微信纯文本后发回（默认最多 3000 字，
保留开头结论）。超时时若已经写出正文，会连同中断位置一起发回；若完整结论后又开始新的核对，
优先保留最近已完整结束的答复，不让后续过程旁白替换它。原 session 会保留供你发「继续」。
单条 JSONL 事件与候选答复在运行期间就有内存上限；超限事件丢弃后仍能解析下一行。
长答复会先给中断状态及失败原因预留空间，不会在最终截断时把「未完整结束」提示删掉。
每条路由都能单独覆盖 `chat_timeout` / `model` / `prompt_suffix` / `run_timeout`。

### 问答 ≠ 跑批：默认只答不跑

业务路由有两种模式，由消息内容决定：

| 模式 | 什么时候 | prompt 末尾追加 | 超时 |
|---|---|---|---|
| **问答**（默认） | 没有跑批候选，或模型未确认候选 | `chat_suffix`：只读现有产出作答，禁止跑 SOP、禁止写台账/账本/registry、禁止派遣子 agent 跑长任务、禁止 git commit/push | `chat_timeout`（默认 900s） |
| **跑批** | 规则初筛为候选，且兜底模型按整句确认该路由确有现在执行完整跑批的明确授权 | `run_suffix`：按本仓 SOP 完整执行，但仍不 git commit/push（归档交给外层调度器） | `run_timeout`（默认 2700s） |

**为什么必须分开**：研判类 agent 的系统提示词本身就是一整套日度 SOP。给它 `--auto` +
全权限后，一句随口的提问就可能让它真去跑完整流程并改台账 —— 实测过：一句「hi」触发
台账重算了 49 行，事后回滚。问答模式的那段后缀就是为此存在的，它明确告诉 agent
「这次是即时问答，不是日度跑批」，并要求：**若这个问题必须靠跑批才能答准，先说明
该跑哪一步，再基于现有数据给出最好的回答并标注数据时点，不要擅自开跑。**

`fallback` 不参与业务仓的「问答/完整跑批」区分，具体能做什么由对应 agent 权限和 `fallback_suffix`
共同约束。内置后缀采用边界 B：提问只读；明确指令直接办；重启或停服务、改定时、提交/推送、删文件
必须在对话里有明确授权。回复不会附模式名称或内部执行细节。
`run_pattern` 只负责召回疑似跑批候选，不再靠扩充同义词和否定词枚举覆盖所有说法。默认开启
`intent_review` 时，桥用 `fallback` 对整句做一次独立语义复核；普通问答不会增加这次调用。模型只能保留或否决
规则已经给出的候选，不能给候选外路由新增跑批授权。「重跑结果啥样」「不应当重跑」「放弃重跑」即使含有
跑批字样，也应由模型否决。模型识别出删除、修改等混合操作时，只交 `fallback` 办理操作，业务跑批须另行明确授权。
模型未配置、调用异常、超过 `intent_review_timeout` 或输出无效时，本轮所有疑似跑批都降级为只读问答；
只有显式设置 `intent_review: false` 才退回旧版“仅凭规则授权”的兼容行为，不建议关闭这道复核。

规则按标点拆成子句初筛：「为什么没出卡」「出卡了吗」「不要重跑」保持只读；另一子句若明确说
「再重跑一遍」仍会进入模型复核，避免全局疑问词把同一句话里的真实指令也吞掉。

### 内置指令

| 发什么 | 回什么 |
|---|---|
| `状态` / `status` / `队列` | 账户、回复上下文、队列积压、持锁者（单锁制读 `current_job.txt`，槽制读 `locks/slot-*.txt`）、可用内存 |
| `帮助` / `help` / `菜单` | 从 `routes` + `fallback` 自动生成的指令表，含问答/跑批说明 |
| `进度` / `搞定了吗` | 正在处理的任务、已用时长、当前步骤；空闲时回上一轮是否办完 |
| `继续` | 续办最近未完成任务；成功未送达只补发原文，不重复调用 agent；无 session 且启动状态不明确的跑批会先要求重跑确认 |
| `确认从头重跑` | 用于无 session 且 `launchState` 为 `started`／未知的跑批：核对产出后再次明确授权重跑 |
| `早` / `hi` / `你好` / `测试` … | 只刷新上下文 + 回一句确认，**不起 agent** |
| 语音 / 表情 / 图片等非文本 | **照样刷新上下文并补发积压播报**（保活消息是语音也不影响当天投递），回一句「只支持文字」（10 分钟内不重复） |
| 其他任何内容 | 命中 `routes` 就交给对应 agent（默认问答模式，命中几条跑几条、并发窗口内并行）；否则交给 `fallback` |

### 五个刻意的设计决定

1. **兜底必须有，但兜底目标不能是业务 agent。** 早期版本有个 `default_route` 指向业务
   研判 agent，结果一句「hi」拉起了一次完整跑批：白烧 token、占住互斥锁、还触发了业务侧
   本不该发生的写操作（一次未授权的数据重算，事后回滚）。
   一度改成「认不出就回帮助」——**那其实是把问题换成了对用户拒答**，同样不对。
   正确解法是：兜底交给一个**与业务仓无关的通用助手**（`fallback.repo` 指向独立工作区）。
   它什么都能答、都能做，但不会污染业务数据。
2. **转给业务 agent 也不等于替用户跑批。** 见上一节：问答与跑批必须是两种模式，
   默认问答。想跑批要用户明说 —— 「不拒答」和「不擅自改数据」两件事要同时成立。
3. **打招呼类单独识别。** 用户每天那句激活上下文的「早」不应该有副作用，
   所以它走独立分支，只回确认信息、不起 agent。正则可用 `greeting_pattern` 覆盖。
4. **资源紧张只提示、不拒答。** 内存低于 `min_mem_kb`、锁被定时跑批占着、前面还有排队——
   这些都只在回执那句里附一条说明，然后照常排队执行。拒答的代价（用户以为机器人坏了）
   比等几分钟更高。
5. **任何入站消息（哪怕读不了内容）都先刷新上下文。** 语音/表情/图片同样携带新的
   contextToken —— ClawBot 的根限是「只能回复」，上下文是一切投递的前提。旧版在
   `if (!msg.text) return;` 一行就把非文本消息整个跳过：保活消息若是一条语音，
   当天全部播报跟着陪葬且毫无提示。现在 savePeer / 退避解除 / 积压补发都在
   文本判断**之前**执行，非文本只多回一句「只支持文字」。

### 并发与安全

- flush 有**互斥**：入队后的即时 flush、`/notify`、60 秒定时器三处都会触发，并发进入会
  把同一条消息**发两遍**再抛一个 rename ENOENT（实测过两次）—— 正在 flush 时后来的直接返回
- 问答进 `chatQueue` 排队，**并发窗口内并行**（见下条 `chat_concurrency`），跑完一个补一个；提问时告诉你前面还有几条
- **并发槽**（`lock_slots`，默认 1）：>1 时 `lock_file` 指向槽目录（`locks/slot-N.lock`），
  桥问答与 cron 跑批共用同一套槽文件（跑批侧用同样的 flock 槽语义，见 `bridge/slot-run.sh`
  的头部注释）。跑批占满所有槽时，问答排队等空位（`lock_wait_sec`，默认 600s），
  等不到会明说「一直在等执行空档」并允许发「继续」重新排队，而不是拒答。
  **小内存机器从 1 路放开到 N 路前，先确认 swap 够用**
- 问答队列**可并行**（`chat_concurrency`，默认 = `lock_slots`）：一条消息命中多路由
  （「甲醇和玻璃」）时几仓同时跑；并发提问同理。同一路由始终串行，后一条可安全续接前一条 session。
  **回复不带路由标签**，标签只进日志（`路由 → …` / `回复 …`）与槽登记。设 `chat_concurrency: 1`
  可回到全局一次一条的旧行为
- 可用内存低于 `min_mem_kb` 时**只提示不拒绝**；小内存机器建议先加 swap（见下文）
- 用户消息内容会拼进 prompt：**这等于给了微信对端一个执行你 agent 的入口**。
  部署上必须确保只有你自己的微信能发消息给这个机器人；问答回复会绑定原发消息的对端，但入站权限仍要靠机器人侧限制：
  - `routes` 建议指向权限受限的业务 agent（示例里的 `opencode` agent 都带 `permissions`）
  - `fallback` 可以配置较高权限，但高权限不等于每轮都有操作授权；建议保留内置边界 B，
    并确认只有你能给这个机器人发消息
  - HTTP 桥本身**没有任何鉴权**，只监听 `127.0.0.1`，别暴露公网

---

## 配置项

`config.example.json` 里每个字段都带说明。除 `host` / `port` 外**全部可省略**。

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` / `port` | `127.0.0.1` / `8787` | HTTP 桥监听地址。**别暴露公网** |
| `flush_interval_sec` | `60` | 定时 flush 间隔 |
| `flush_batch` | `6` | 单次 flush 最多发几条（避免一次刷屏） |
| `chunk_size` | `1800` | 单条消息超过就分片（优先在换行处切） |
| `send_interval_ms` | `600` | 分片之间的间隔，轻微节流 |
| `send_fail_threshold` | `3` | 连续发送失败多少次后进入退避（见「发送端故障」） |
| `send_fail_cooldown_sec` | `600` | 退避时长；期间不再尝试发送，用户来消息会立刻解除 |
| `max_text` | `3800` | 入队正文长度上限，超出截断并附一行截断提示 |
| `media_roots` | `[]`（附件关闭） | 附件（`file` 字段）允许的本地根目录白名单；不配或空数组 = 带 `file` 的入队直接 400 拒绝 |
| `media_max_mb` | `20` | 单个附件大小上限（MB） |
| `agent_bin` | `opencode` | 问答路由用的 CLI |
| `model` | 空 | 传给 `--model`；留空则用 CLI 默认模型 |
| `chat_timeout` | `900` | 单次**问答**超时（秒） |
| `run_pattern` | 内置中文正则 | 只初筛疑似跑批候选；按子句判断，疑问、完成状态和常见否定子句不成为候选 |
| `intent_review` | `true` | 用 `fallback` 复核候选的整句语义；只能保留/否决已有候选，失败全部只读；`false` 退回仅凭规则授权，不建议 |
| `intent_review_timeout` | `20` | 单次模型意图复核超时（秒）；超时、异常、无有效 JSON 均不授予跑批权限 |
| `run_timeout` | `2700` | **跑批**模式超时（秒）；也可按路由用 `run_timeout` 覆盖 |
| `agent_event_max_bytes` | `1048576` | 单条 JSONL 事件驻留上限；超限丢弃至下一换行，后续事件继续解析 |
| `agent_text_max_chars` | `131072` | 运行期间候选答复总字符上限，只留最新正文与最近完整答复 |
| `chat_suffix` | 内置（只读、禁写台账、禁跑 SOP） | 问答模式追加到 prompt 末尾的约束 |
| `run_suffix` | 内置（按 SOP 跑，但不 git commit/push） | 跑批模式追加的约束 |
| `fallback_suffix` | 内置（边界 B） | 只给 `fallback` 用：提问只读，明确指令直接办，高影响操作须已有明确授权 |
| `lock_file` | `$BRIDGE_ROOT/data/job.lock` | `lock_slots=1` 时为互斥锁文件路径，**与你的 cron 用同一个**才能互斥；`lock_slots>1` 时为槽文件**目录** |
| `lock_slots` | `1` | 并发槽数。>1 时与 cron 跑批共用 `locks/slot-N.lock`，几路并发互相可见；跑批占满时问答排队等空槽 |
| `chat_concurrency` | `= lock_slots` | 问答队列内部最多几路并行（多路由一条消息、并发提问）；同一路由始终串行；1 = 全局一次一条 |
| `session_window_sec` | `1800` | 同路由可续接 session、追问继承路由和跨路由携带最近几轮的时间窗 |
| `progress_after_sec` | `180` | 从入队起多久后发一行进度（排队也计时） |
| `lock_wait_sec` | `600` | 等互斥锁时长；定时跑批可能十几分钟，等它比直接失败好 |
| `min_mem_kb` | `120000` | 低于此可用内存只在回复里提示「会偏慢」，**不拒绝回答** |
| `reply_max` | `3000` | 最终答复最多多少字，保留开头结论；旧字段 `reply_tail` 仍兼容 |
| `throttle_sec` | `0`（关） | 播报节流冷却窗（秒）。同一指纹（数字抹掉后的骨架）在窗内只入队一条；安全类（止损/铁律/挂单触及/数据故障…）永不节流。见「播报节流」 |
| `throttle_never` | 内置正则 | 节流豁免关键词（正则源串，大小写不敏感）。写坏不致命：退回默认表 |
| `nontext_reply` | 内置文案 | 收到语音/表情时的回复；非文本消息一律刷新上下文并补发积压 |
| `routes` | `[]` | 关键词问答路由表；空数组 = 只靠 `fallback` 或纯播报桥 |
| `fallback` | `null` | **兜底路由**：没命中关键词的消息交给它，绝不拒答。需含 `repo` + `agent`，可选 `label` / `chat_timeout` / `model` / `prompt_suffix`。不配则回 `unrouted_reply` |
| `prompt_prefix` / `prompt_suffix` | 见模板 | 拼在用户消息前后的固定指令 |
| `greeting_pattern` | 中英打招呼正则 | 命中则只回确认，不起跑批 |
| `greeting_ack` / `unrouted_reply` / `help_header` / `help_example_suffix` | 内置文案 | 自定义回复文案 |
| `dingtalk.app_key` / `app_secret` / `user_ids` | 空 | 三项都填了才镜像到钉钉单聊 |

环境变量：

| 变量 | 说明 |
|---|---|
| `BRIDGE_ROOT` | 数据与日志根目录（`data/`、`logs/`） |
| `BRIDGE_CONFIG` | 配置文件路径，默认 `$BRIDGE_ROOT/config.json` |
| `BRIDGE_STATE` | 微信登录凭证目录，默认 `$BRIDGE_ROOT/state` |
| `BRIDGE_URL` | `push.py` 用的桥地址，默认读配置里的 host/port |
| `BRIDGE_MAX_PENDING` | 队列上限，默认 60，超限丢最旧 |
| `BRIDGE_LOGIN_TIMEOUT_MS` | 登录超时，默认 480000（8 分钟） |

---

## 部署与运维

### 目录布局

```
/opt/clawbot-bridge/          ← 代码（git clone）
/var/lib/clawbot/             ← BRIDGE_ROOT（数据，升级不动它）
├── config.json               配置（600，不入库）
├── state/                    微信登录凭证（700，不入库，泄露=机器人被接管）
├── data/
│   ├── peer.json             最近可回复的对端与时间
│   ├── job.lock              互斥锁（单锁制：`lock_slots`=1 或缺省）
│   ├── current_job.txt       当前持锁任务（单锁制；「状态」指令会读）
│   ├── chat-context.sqlite   问答任务、对话与 session 续接数据库（0600；内存仅加载最近 20 轮）
│   ├── locks/                并发槽（`lock_slots`>1）：`slot-N.lock` 锁文件 + `slot-N.txt` 登记谁在跑
│   └── outbox/{pending,sent}/  待发 / 已发队列
└── logs/
    ├── bridge.log            桥自己的结构化日志
    └── bridge.std{out,err}.log  systemd 捕获的输出
```

代码与数据分开的好处：`git pull` 升级不会碰到凭证和队列。

### 常用命令

```bash
systemctl status clawbot-bridge
journalctl -u clawbot-bridge -n 50
tail -f /var/lib/clawbot/logs/bridge.log

curl -s http://127.0.0.1:8787/health | python3 -m json.tool
BRIDGE_ROOT=/var/lib/clawbot python3 client/push.py --status

ls /var/lib/clawbot/data/outbox/pending/     # 看积压
ls /var/lib/clawbot/data/outbox/sent/ | tail # 看已发

./deploy/patch-wechat-channel-aeskey.sh      # npm install/升级后重跑（发图片依赖它）
npm run login -- --force                     # 换号 / 凭证失效后重登
npm test                                     # 意图/解析/SQLite/隔离主流程/崩溃恢复回归（改路由或 run_pattern 前后都该跑）
```

### 小内存机器

实测桥本身常驻 **~70MB RSS**。但如果你还跑问答路由（每次一个 Node LLM 会话 + MCP 服务），
1~2GB 内存的机器很容易 OOM。建议：

```bash
# 加 swap（1.6GB 内存的机器上实测必需：原本可用只剩 207MB，跑批必被杀）
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo sysctl -w vm.swappiness=20
```

systemd 单元里已经带了 `MemoryMax=320M` / `MemoryHigh=240M`，按机器情况调。

**这个上限是「桥 + 它 spawn 出来的问答会话」的总账**：桥用 `spawn` 拉起的 `opencode run`
留在同一个 cgroup 里（没有 detached / systemd-run），实测 1~2 路问答就能顶到 240M。
要放开并发槽，先把 `MemoryMax` / `MemoryHigh` 一起调大（或用 `systemd-run --scope` 把 agent
移出桥的 cgroup），否则并发一上来先被限流、再被 OOM —— 而 systemd 默认 `OOMPolicy=stop`
会把**整个桥**停掉，在跑的问答回复全丢。

问答路由请配 `lock_file` 与 cron 共用同一套锁/槽，别让两边各跑各的。

---

## 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `/health` 里 `peer` 是 `null` | 从来没人给机器人发过消息 | 在微信里发一句「早」 |
| 日志一直 `flush 跳过（missing_context）` | 同上 | 同上 |
| 日志 `flush 跳过（expired）` | 上一条用户消息超过 24 小时 | 让用户再发一条；队列会自动补发 |
| 日志 `session_status … session_expired` | 登录凭证失效 | `npm run login -- --force` 重扫 |
| 发出去的长消息被截断 | 超过 `max_text`（默认 3800） | 调大 `max_text`，或自己拆条 |
| 一条消息变成好几条 | 超过 `chunk_size` 被分片 | 正常行为；调大 `chunk_size` 可减少分片 |
| 钉钉侧推送"成功"但微信没收到 | 桥没起 / 队列积压 | `curl /health`、`push.py --status` |
| 钉钉侧推送返回 `errcode:400` | 报文里没有可识别的正文字段 | 看 `errmsg` 里列出的 `msgtype` 与 `keys`，对照 `bridge/payload.mjs` 支持的形状 |
| 日志 `sendText 失败（连续第 N 次）：prepare failed` | 服务端不认当前上下文；**本地查不出来**（`getReplyCapability` 仍报可回复） | 让用户给机器人发一条消息即可复位（见下） |
| `/health` 里 `send.degraded` 为 `true` | 连续失败达阈值，桥正在退避不重试 | 同上：发一条消息；或等 `send.retry_in_sec` 归零 |
| 微信里发的消息内容变成 `[object Object]` | 老版本对钉钉 text 报文取值有 bug | 升级到含 `bridge/payload.mjs` 的版本；`npm test` 有回归断言 |
| 回复里说"前面还有 N 条在处理" | 问答在 `chatQueue` 排队（正常行为） | 等即可；槽制看 `data/locks/slot-*.txt`、单锁制看 `data/current_job.txt` |
| 回复里说"跑批槽被占：xxx，要排队等空槽" | cron 跑批占着锁/槽，问答在等（默认最多 600s） | 正常；跑批结束会自动继续。嫌久可调小 `lock_wait_sec` |
| 回复里说"可用内存只剩 xx MB，会偏慢" | 低于 `min_mem_kb` 提示阈值 | 只是提示，仍会执行；想少看到它就加 swap 或调低阈值 |
| 问答等了很久，最后回「中断前已经写出的内容」 | 超过 `chat_timeout`（默认 900s），但已有正文没有丢 | 发「继续」续接原会话；也可调大对应路由的 `chat_timeout` |
| 回"本桥未配置兜底助手" | 消息没命中 `routes`，且没配 `fallback` | 配一个 `fallback`（见「微信问答路由」），兜底不该缺 |
| 登录二维码扫不出来 | 终端字体/行距问题 | 用它同时打印的 URL 生成二维码再扫 |
| 登录窗口超时 | 8 分钟内没扫，且自动刷新 3 次用完 | 重跑 `npm run login` |

### 发送端故障：为什么要退避，以及怎么复位

有一类故障**本地查不出来**：`getReplyCapability()` 说"可回复"、`peer.json` 也新鲜，
但服务端对每次 `sendText` 都回 `prepare failed`。2026-12-03 实测连续失败 27 次，
通道始终没自己恢复，最后是**用户重新发了一条消息**才复位。

旧行为是每分钟拿着同一个坏上下文去撞一次服务器：日志被 identical 行刷满，
真正的信号反而被淹了（那次播报静默失败拖了 3 小时才被发现）。现在：

- 连续失败达 `send_fail_threshold`（默认 3）次 → 进入退避，`send_fail_cooldown_sec`
  （默认 600）秒内不再尝试发送，`/health` 的 `send.degraded` 变 `true`
- 同一条失败原因只在首次和之后每 10 分钟各记一行日志，并标注已持续多久
- **用户发来任何消息都会立刻解除退避**（新消息带来新的 `contextToken`，这是唯一的恢复手段），
  并在 flush 之前解除，所以积压的播报会马上补发
- 发送一旦成功，退避计数与日志抑制状态全部清零，下次故障立刻记日志

排查时先看这两个硬指标，别只看"能不能回复"：

```bash
curl -s http://127.0.0.1:8787/health | python3 -c 'import json,sys;print(json.load(sys.stdin)["send"])'
# {'degraded': False, 'fail_streak': 0, 'last_error': '', 'last_ok_at': '2026-12-03T14:34:52.000Z', ...}
```

`last_ok_at` 是"上次**真的**发出去是什么时候"——进程内没记录（刚重启过）就退回看
`sent/` 里最新那份的 mtime，所以它不会因为重启而丢失证据。微信里发「状态」也会显示这一项。

---

## 安全与合规

- **只用腾讯官方 iLink Bot API**，不逆向、不注入、不改客户端，因此不存在"封号"这类
  非官方协议特有的风险；但接口是腾讯的，**规则随时可能变**，请自行评估使用场景是否合规
- `state/` 里是登录凭证，**等同于机器人身份**：权限 700、已 gitignore、不要进镜像层、不要贴聊天窗
- `config.json` 可能含钉钉 `app_secret`：同样已 gitignore，模板文件里全是空值
- `data/chat-context.sqlite` 保存原请求与答复：数据库及 WAL 强制权限 0600，已 gitignore；备份和清理时按敏感对话数据处理
- HTTP 桥**默认只监听 127.0.0.1**，且**没有任何鉴权**。不要直接暴露公网；
  确需跨机访问请套 nginx + mTLS 或 SSH 隧道
- 播报内容会经过腾讯服务器到你的微信：**别推密钥、密码、个人隐私、未脱敏的客户数据**
- 问答路由等于把"执行你 agent 的入口"挂在微信上：只路由到权限受限的 agent，
  并确认 `permissions` 白名单到位
- 本项目与腾讯**无关联、未获腾讯背书**。微信、ClawBot 是腾讯的商标

---

## 已知限制

- **不能主动推送**（协议限制，无解，只能靠队列 + 用户每日激活）
- 回复对象是"最近发消息给你的那个微信"（单 peer）。多用户场景需要自己扩展 `peer` 管理
- 附件已接线（`file` 字段 → `sendMedia`），但**依赖手工 vendor 补丁**
  `deploy/patch-wechat-channel-aeskey.sh`：`npm install`/升级后不会自动重装，没打或上游改了
  被 patch 的那一行时，图片在微信里会显示「已过期或已被清理」（文件管线宽容，html 附件不暴露）
- 附件路径校验用 `statSync`，**跟随软链**：白名单目录里一个指向外部的软链能绕过 `media_roots`
- 只在 Linux 上测过（systemd + flock + /proc/meminfo）
- 长轮询收消息，不是推送：极端情况下消息到达有秒级延迟
- 队列是文件系统实现的，够用但不上规模；单机数万条/天没问题，再高请换 Redis/SQLite

---

## 目录结构

```
clawbot-bridge/
├── bridge/
│   ├── bot.mjs               常驻桥：HTTP 接口 + 队列 flush + 问答路由
│   ├── intent.mjs            规则初筛：问答 / 疑似跑批 / 打招呼 / 续办（单独成模块是为了可测）
│   ├── intent-review.mjs     疑似跑批的模型语义复核、严格 JSON 解析与候选权限过滤
│   ├── payload.mjs           HTTP 入队报文解析：钉钉 5 种 msgtype + 原生 + 裸文本
│   ├── throttle.mjs          播报节流：指纹 + 冷却窗 + 豁免表（单独成模块是为了可测）
│   ├── reply.mjs             OpenCode JSONL 有界流式解析、终答整理与微信纯文本清理
│   ├── chat-context.mjs      SQLite 任务/对话记录、旧 JSON 迁移与 30 分钟续接上下文
│   ├── lock-run.sh           单文件互斥锁取锁；用专属标记区分等锁失败与 agent 退出 75
│   ├── slot-run.sh           问答侧并发槽取锁（与 cron 跑批共用 `locks/slot-N.lock`）
│   └── login.mjs             扫码登录
├── client/
│   └── push.py               播报客户端（cron/脚本用，零依赖标准库）
├── tests/
│   ├── intent.test.mjs       意图判定回归测试
│   ├── payload.test.mjs      报文解析回归测试（锁住 "[object Object]" 那个 bug）
│   ├── throttle.test.mjs     节流回归测试（含实录推送序列）
│   ├── reply.test.mjs        JSONL 分片/内存上限、终答选择与微信清理回归测试
│   ├── chat-context.test.mjs SQLite 重启续接、跨微信隔离、并发迁移、权限与单实例锁测试
│   ├── bot-flow.test.mjs     真实 bot 主流程 + 假微信/假 agent 的隔离端到端回归
│   ├── recovery-flow.test.mjs running/queued/未送达/多路由及启动竞态的崩溃恢复验收
│   └── fixtures/             不触网、不执行真实业务操作的测试替身
├── deploy/
│   ├── install.sh            一键安装（幂等；unit 已存在则保留，`--force-unit` 才重写）
│   ├── clawbot-bridge.service  systemd 单元模板
│   └── patch-wechat-channel-aeskey.sh  wechat-channel 出站媒体 aes_key 补丁（npm install 后重跑）
├── config.example.json       配置模板（带逐字段说明）
├── package.json
├── LICENSE                   MIT
├── NOTICE                    第三方组件与商标声明
└── README.md
```

---

## 致谢

- [wechat-channel](https://github.com/nanbingxyz/wechat-channel)（MIT）—— 独立的微信 iLink
  Bot API 客户端，本项目的收发全靠它；它本身是 `@tencent-weixin/openclaw-weixin` 的
  去 OpenClaw 依赖改造版
- [qrcode-terminal](https://www.npmjs.com/package/qrcode-terminal)（MIT）—— 终端 ASCII 二维码
- [x1ah/wechat-ilink-demo](https://github.com/x1ah/wechat-ilink-demo) —— iLink 协议拆解，
  帮我确认了"无需 OpenClaw"这条路可行

## License

MIT © 2026 koyomaic — 见 [LICENSE](LICENSE)；第三方组件与商标声明见 [NOTICE](NOTICE)。
