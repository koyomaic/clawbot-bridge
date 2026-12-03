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
- 📮 **双通道**：可选同时镜像到钉钉企业机器人单聊（微信发不出去时的兜底）

**问答入口（可选，`routes` 留空即关闭）**

- 💬 **关键词路由**：微信里发「xxx 现在怎么看」→ 在指定目录无头起 `opencode run --agent <id>`
  → 结果直接回到微信
- 🔒 **与定时任务互斥**：问答和 cron 跑批共用一把 `flock`，不会两个 LLM 会话抢内存
- 🧠 **内存护栏**：可用内存低于阈值（默认 350MB）时拒绝起跑并回提示，而不是被 OOM 杀掉
- 🚫 **不做兜底路由**：认不出关键词就回帮助，**绝不**默认拉起 agent

**运维友好**

- systemd 单元模板 + 一键安装脚本，崩溃自动重启
- `/health` 一眼看清：登录账户、回复上下文、队列积压、可用内存
- 全链路日志，队列条目带 `source` 标记便于排查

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
| `POST` | `/push` | 入队一条消息：`{"title":"…","text":"…","source":"…"}` |
| `POST` | `/dingtalk` | 钉钉 webhook 兼容入口（见下） |
| `POST` | `/notify` | 只触发一次 flush，不入队（`push.py` 用的就是它） |
| `GET` | `/health` | 账户 / peer / 积压数 / 路由 / 可用内存 |

```bash
curl -s -X POST http://127.0.0.1:8787/push \
  -H 'Content-Type: application/json' \
  -d '{"title":"磁盘告警","text":"/dev/vda3 使用率 91%","source":"monitor"}'
# {"errcode":0,"errmsg":"queued"}
```

**注意**：所有 POST 都返回 `{"errcode":0,...}` —— 这是为了兼容钉钉 webhook 的调用方
（它们只看 `errcode == 0` 判成功）。默认只监听 `127.0.0.1`，**不要**直接暴露到公网。

### C. 已有钉钉推送的项目：改一行配置

如果你项目里已经有"往钉钉自定义机器人 webhook POST"的代码（很多国内项目都有），
**不用改代码**，把 webhook 地址指向本桥即可：

```diff
- "webhook": "https://oapi.dingtalk.com/robot/send?access_token=xxx"
+ "webhook": "http://127.0.0.1:8787/dingtalk"
```

桥认这三种载荷，自动提取标题与正文：

```jsonc
{"msgtype": "markdown", "markdown": {"title": "标题", "text": "正文"}}   // 钉钉 markdown
{"msgtype": "text", "text": {"content": "正文"}}                        // 钉钉 text
{"title": "标题", "text": "正文", "source": "my-app"}                   // 本桥原生
```

**实测案例**：某研究类项目的 `dt_push.py` 会自动探测 `data/dt_webhook.json` 或
`config.json` 里的 `dingtalk.webhook`，把地址换成本桥之后，它原有的全部推送纪律
（同内容 60 秒去重、失败重试 1 次、access_token 缓存、白名单事件才推）一行没改，
消息直接出现在微信里。这个配置文件通常在 `.gitignore` 内，所以**连仓库都不会变脏**。

想让微信和钉钉同时收到？在 `config.json` 的 `dingtalk` 段填上企业应用的
`app_key` / `app_secret` / `user_ids`，桥会在发微信的同时镜像一份到钉钉单聊。

---

## 微信问答路由（可选）

在 `config.json` 里配 `routes`，微信消息就会按关键词路由到指定的 CLI agent：

```jsonc
{
  "agent_bin": "opencode",
  "model": "provider/model-id",
  "chat_timeout": 900,
  "lock_file": "/var/lib/clawbot/data/job.lock",   // 与 cron 跑批共用同一把锁
  "min_mem_kb": 350000,
  "routes": [
    { "label": "代码审查", "match": ["代码", "review", "cr"],
      "repo": "/srv/projects/my-app", "agent": "code-reviewer" },
    { "label": "运维助手", "match": ["服务器", "磁盘", "日志"],
      "repo": "/srv/ops", "agent": "ops-agent" }
  ]
}
```

命中后桥执行：

```bash
flock -w 20 <lock_file> /bin/bash -c \
  'cd <repo> && timeout 900 opencode run --agent <agent> --model <model> \
   --auto --archived --standalone --title "<label>" "$(cat <临时 prompt 文件>)"'
```

先回一句「开始跑」，跑完把输出末段（默认 3000 字）发回来。

### 内置指令

| 发什么 | 回什么 |
|---|---|
| `状态` / `status` / `队列` | 账户、回复上下文、队列积压、互斥锁持有者、可用内存 |
| `帮助` / `help` / `菜单` | 从 `routes` 自动生成的指令表 |
| `早` / `hi` / `你好` / `测试` … | 只刷新上下文 + 回一句确认，**不起跑批** |

### 两个刻意的设计决定

1. **认不出关键词不兜底跑 agent。** 早期版本有个 `default_route`，结果一句「hi」
   拉起了一次完整跑批：白烧 token、占住互斥锁、还触发了业务侧本不该发生的写操作
   （一次未授权的数据重算，事后回滚）。现在认不出就回帮助，宁可不干活。
2. **打招呼类单独识别。** 用户每天那句激活上下文的「早」不应该有副作用，
   所以它走独立分支，只回确认信息。正则可用 `greeting_pattern` 覆盖。

### 并发与安全

- 问答与 cron 跑批共用 `lock_file`，等锁默认 20 秒，等不到就回"正在跑批，稍后再问"
- 可用内存低于 `min_mem_kb` 时拒绝起跑（小内存机器上 LLM 会话很容易被 OOM 杀）
- 用户消息内容会拼进 prompt：**这等于给了微信对端一个执行你 agent 的入口**。
  只有你自己的微信能发消息给这个机器人，但仍建议 agent 侧配好权限（本项目示例用的
  `opencode` agent 都带 `permissions` 白名单），并且**不要**把路由指向有破坏性权限的 agent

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
| `max_text` | `3800` | 入队正文长度上限，超出截断 |
| `agent_bin` | `opencode` | 问答路由用的 CLI |
| `model` | 空 | 传给 `--model`；留空则用 CLI 默认模型 |
| `chat_timeout` | `900` | 单次问答超时（秒） |
| `lock_file` | `$BRIDGE_ROOT/data/job.lock` | 互斥锁路径，**与你的 cron 用同一个**才能互斥 |
| `lock_wait_sec` | `20` | 等锁时长 |
| `min_mem_kb` | `350000` | 低于此可用内存不起跑问答 |
| `reply_tail` | `3000` | 回复取输出末尾多少字 |
| `routes` | `[]` | 问答路由表；空数组 = 纯播报桥 |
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
│   ├── job.lock              互斥锁
│   ├── current_job.txt       当前持锁任务（「状态」指令会读）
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

npm run login -- --force                     # 换号 / 凭证失效后重登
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
问答路由请配 `lock_file` 与 cron 共用一把锁，**串行**跑，别指望并发。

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
| 问答一直回"上一个还在跑" | 上次跑批没结束或锁没释放 | 看 `data/current_job.txt`，必要时 `pkill -f opencode` |
| 问答回"内存只剩 xx MB" | 触发内存护栏 | 关别的进程，或调低 `min_mem_kb`（有 swap 的前提下） |
| 登录二维码扫不出来 | 终端字体/行距问题 | 用它同时打印的 URL 生成二维码再扫 |
| 登录窗口超时 | 8 分钟内没扫，且自动刷新 3 次用完 | 重跑 `npm run login` |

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
- 只发文本。`wechat-channel` 支持图片/视频/文件（`sendMedia`），本桥暂未接线
  —— 需要的话把文件路径塞进队列条目再扩展 `sendRaw` 即可
- 只在 Linux 上测过（systemd + flock + /proc/meminfo）
- 长轮询收消息，不是推送：极端情况下消息到达有秒级延迟
- 队列是文件系统实现的，够用但不上规模；单机数万条/天没问题，再高请换 Redis/SQLite

---

## 目录结构

```
clawbot-bridge/
├── bridge/
│   ├── bot.mjs               常驻桥：HTTP 接口 + 队列 flush + 问答路由
│   └── login.mjs             扫码登录
├── client/
│   └── push.py               播报客户端（cron/脚本用，零依赖标准库）
├── deploy/
│   ├── install.sh            一键安装（幂等）
│   └── clawbot-bridge.service  systemd 单元模板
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
