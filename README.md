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
- 📎 **附件**（可选）：队列条目带 `file` 绝对路径 → 走 `wechat-channel` 的 `sendMedia`
  （图片/视频/文件），**先发附件再发正文**；`media_roots` 白名单 + 大小上限防任意文件外发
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
  要跑完整流程得明说（`run_pattern` 判定，带回归测试）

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
| 服务器 | Linux + Node.js ≥ 20（实测 v24）、Python ≥ 3.8（仅 `push.py` 需要） |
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
装并 enable systemd 服务。

⚠️ 例外：**systemd unit 每次都按模板重写**（`sed … > /etc/systemd/system/clawbot-bridge.service`）。
本地调过 `MemoryMax` / `MemoryHigh` 等参数的话，重跑 `install.sh` 前先备份那个 unit。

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
| `POST` | `/push` | 入队一条消息：`{"title":"…","text":"…","source":"…","file":"<可选，附件绝对路径>"}` |
| `POST` | `/dingtalk` | 钉钉 webhook 兼容入口（见下） |
| `POST` | `/notify` | 只触发一次 flush，不入队（`push.py` 用的就是它） |
| `GET` | `/health` | 账户 / peer / 积压数 / 路由 / 可用内存 / **发送端健康度** |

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

- **白名单**：`media_roots`（默认 `/root/projects/`，**这是本机部署的路径，抄过去记得改**）之外的
  路径一律拒绝。`/push` 只监听 127.0.0.1，但接口毕竟吃文件路径，不设白名单等于本地任意文件外发
- **大小上限**：`media_max_mb`（默认 20MB）
- **毒丸保护**：入队和 flush 各预检一次。flush 时文件已被轮转/删除 → 只跳过附件、正文照发；
  通道故障（发送失败）→ 整批留在 pending 重试（重试只重发附件，不会先漏一遍正文）
- **依赖 vendor 补丁**：wechat-channel@1.1.0 出站媒体 aes_key 编码有 bug（图片在微信里显示
  「已过期或已被清理」），要跑一次 `deploy/patch-wechat-channel-aeskey.sh`。
  **`npm install`/升级后必须重跑**（没有 postinstall 自动挂载）；脚本用 `grep` 判断「已打过」，
  上游改了被 patch 的那一行会误报「补丁已在」，升级后请实际发张图验证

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
超出则排队），每条路由只答自己那仓 —— 不会只答半边。**给用户的回复里不带路由标签**
（2026-12-16 起：用户不需要看是哪个 agent 在答），标签只写进日志与槽登记。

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
    "chat_timeout": 600
  }
}
```

命中后桥执行（**问答模式**，默认）：

```bash
flock -w 600 <lock_file> /bin/bash -c \
  'cd <repo> && timeout 900 opencode run --agent <agent> --model <model> \
   --auto --archived --standalone --title "<label>" "$(cat <临时 prompt 文件>)"'
```

先回一句回执「收到，问答中…」（前面有排队、内存偏紧、或跑批槽被占着会一并说明原因；回执里不带路由名），
跑完把输出末段（默认 3000 字）发回来。每条路由都能单独覆盖 `chat_timeout` / `model` /
`prompt_suffix` / `run_timeout`。

### 问答 ≠ 跑批：默认只答不跑

业务路由有两种模式，由消息内容决定：

| 模式 | 什么时候 | prompt 末尾追加 | 超时 |
|---|---|---|---|
| **问答**（默认） | 消息没命中 `run_pattern` | `chat_suffix`：只读现有产出作答，禁止跑 SOP、禁止写台账/账本/registry、禁止派遣子 agent 跑长任务、禁止 git commit/push | `chat_timeout`（默认 900s） |
| **跑批** | 消息命中 `run_pattern`（如「重跑」「跑一遍」「出一下今天的卡」「执行 SOP」） | `run_suffix`：按本仓 SOP 完整执行，但仍不 git commit/push（归档交给外层调度器） | `run_timeout`（默认 2700s） |

**为什么必须分开**：研判类 agent 的系统提示词本身就是一整套日度 SOP。给它 `--auto` +
全权限后，一句随口的提问就可能让它真去跑完整流程并改台账 —— 实测过：一句「hi」触发
台账重算了 49 行，事后回滚。问答模式的那段后缀就是为此存在的，它明确告诉 agent
「这次是即时问答，不是日度跑批」，并要求：**若这个问题必须靠跑批才能答准，先说明
该跑哪一步，再基于现有数据给出最好的回答并标注数据时点，不要擅自开跑。**

`fallback` 不受此区分约束（兜底助手本来就要能动手），它用 `fallback_suffix`。
回复里也会告诉你走的是哪种模式：问答模式会附一句「需要完整跑批请明说」。

### 内置指令

| 发什么 | 回什么 |
|---|---|
| `状态` / `status` / `队列` | 账户、回复上下文、队列积压、持锁者（单锁制读 `current_job.txt`，槽制读 `locks/slot-*.txt`）、可用内存 |
| `帮助` / `help` / `菜单` | 从 `routes` + `fallback` 自动生成的指令表，含问答/跑批说明 |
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
  等不到回「超时被杀」而不是拒答。**小内存机器从 1 路放开到 N 路前，先确认 swap 够用**
- 问答队列**可并行**（`chat_concurrency`，默认 = `lock_slots`）：一条消息命中多路由
  （「甲醇和玻璃」）时几仓同时跑；并发提问同理。**回复不带路由标签**，标签只进日志
  （`路由 → …` / `回复 …`）与槽登记。想回到一次一条的旧行为，设 `chat_concurrency: 1`
- 可用内存低于 `min_mem_kb` 时**只提示不拒绝**；小内存机器建议先加 swap（见下文）
- 用户消息内容会拼进 prompt：**这等于给了微信对端一个执行你 agent 的入口**。
  只有你自己的微信能发消息给这个机器人，但风险仍然实在：
  - `routes` 建议指向权限受限的业务 agent（示例里的 `opencode` agent 都带 `permissions`）
  - `fallback` 按需求可以给全权限（用户裁定「兜底啥也不禁」），那就等于把一台机器的
    shell 挂在微信上 —— 请确认只有你能给这个机器人发消息，并自己承担误操作风险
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
| `media_roots` | `["/root/projects/"]` | 附件（`file` 字段）允许的本地根目录白名单。**默认值是本机部署路径**，换机器部署务必改 |
| `media_max_mb` | `20` | 单个附件大小上限（MB） |
| `agent_bin` | `opencode` | 问答路由用的 CLI |
| `model` | 空 | 传给 `--model`；留空则用 CLI 默认模型 |
| `chat_timeout` | `900` | 单次**问答**超时（秒） |
| `run_pattern` | 内置中文正则 | 命中即视为「用户明确要求跑完整流程」，切到跑批模式 |
| `run_timeout` | `2700` | **跑批**模式超时（秒）；也可按路由用 `run_timeout` 覆盖 |
| `chat_suffix` | 内置（只读、禁写台账、禁跑 SOP） | 问答模式追加到 prompt 末尾的约束 |
| `run_suffix` | 内置（按 SOP 跑，但不 git commit/push） | 跑批模式追加的约束 |
| `fallback_suffix` | 内置（无 git 限制） | 只给 `fallback` 用的后缀；兜底助手通常要有动手权限 |
| `lock_file` | `$BRIDGE_ROOT/data/job.lock` | `lock_slots=1` 时为互斥锁文件路径，**与你的 cron 用同一个**才能互斥；`lock_slots>1` 时为槽文件**目录** |
| `lock_slots` | `1` | 并发槽数。>1 时与 cron 跑批共用 `locks/slot-N.lock`，几路并发互相可见；跑批占满时问答排队等空槽 |
| `chat_concurrency` | `= lock_slots` | 问答队列内部最多几路并行（多路由一条消息、并发提问）；1 = 一次一条 |
| `lock_wait_sec` | `600` | 等互斥锁时长；定时跑批可能十几分钟，等它比直接失败好 |
| `min_mem_kb` | `120000` | 低于此可用内存只在回复里提示「会偏慢」，**不拒绝回答** |
| `reply_tail` | `3000` | 回复取输出末尾多少字 |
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
npm test                                     # 意图判定回归测试（改 run_pattern 前后都该跑）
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
| 问答等了很久最后回"超时被杀" | 超过 `chat_timeout`（默认 900s） | 把问题拆小，或调大对应路由的 `chat_timeout` |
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
│   ├── intent.mjs            意图判定：问答 / 跑批 / 打招呼（单独成模块是为了可测）
│   ├── payload.mjs           HTTP 入队报文解析：钉钉 5 种 msgtype + 原生 + 裸文本
│   ├── throttle.mjs          播报节流：指纹 + 冷却窗 + 豁免表（单独成模块是为了可测）
│   ├── slot-run.sh           问答侧并发槽取锁（与 cron 跑批共用 `locks/slot-N.lock`）
│   └── login.mjs             扫码登录
├── client/
│   └── push.py               播报客户端（cron/脚本用，零依赖标准库）
├── tests/
│   ├── intent.test.mjs       意图判定回归测试
│   ├── payload.test.mjs      报文解析回归测试（锁住 "[object Object]" 那个 bug）
│   └── throttle.test.mjs     节流回归测试（含实录推送序列）
├── deploy/
│   ├── install.sh            一键安装（幂等；systemd unit 每次按模板重写）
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
