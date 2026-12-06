# weixin-orca-bridge

[English](README.md) | 简体中文

微信个人号（iLink Bot API）↔ Orca 本地 Runtime 的双向桥接工具：把 Orca 的多 Bot 会话、审批/提问、异步产出实时推到微信，也把你在微信里的语音、文字、表情、图片、文件与审批操作原路送回 Orca。

> **免责说明**：本项目为**非官方的个人桥接工具**，依赖 Orca 本地运行时协议（`orca-runtime.json`、Unix Socket JSON-RPC、E2EE WebSocket、`bots.list` / `agentSession.*` 等）实现，协议未公开承诺稳定性，Orca 升级可能导致兼容性问题；微信侧依赖 iLink Bot API，同样非官方。请自行评估风险，仅在自有设备与自有账号上使用。

## 架构特点

- **微信侧**：`https://ilinkai.weixin.qq.com` 扫码登录、`getupdates` 长轮询、`sendmessage`、顶栏原生“正在输入”状态（`sendtyping`）、CDN AES-128-ECB 图/文件收发。
- **Orca 侧**：
  - 读 `~/.orca/orca-runtime.json`，Unix Socket 行分隔 JSON-RPC（`authToken` 鉴权）+ 本机自配对 E2EE WebSocket（`agentSession.subscribeTurnCompletions({includePrompts:true})` 实时事件驱动，断线自动 `agentSession.history` 补偿，仅留 60s 防漏兜底）。
  - 自动接入 `~/.orca/orca-environments.json` 已配对远端主机，实现多 Bot 跨机实时切换与附件上传。
  - `bots.list` **动态**解析主 Bot 的 Home Chat（不硬编码 `chatSessionId`），并同时监听 `/new` 独立会话；未配置 `botName` 时自动选取首个在线非暂停 Bot。
  - `agentSession.send` 投递消息；图片用原生 `{type:"image-ref",path}`。
- **推送三规则**：微信发起必回推 / PC 真人活跃静默 / 后台异步 10 分钟窗口；待处理审批与提问无视静音强推送。
- **HTTP**：仅监听 `127.0.0.1:18790` — `GET /health`、`POST /send`。

## 目录

| 路径 | 说明 |
|------|------|
| `src/main.js` | systemd 常驻入口 |
| `src/bridge.js` | 桥接主逻辑（路由、防抖、忙时排队与推送规则） |
| `src/orca-rpc.js` | Orca 本地/远端 RPC 客户端 |
| `src/orca-ws.js` | Orca E2EE WebSocket 订阅客户端 |
| `src/prompts.js` | 审批/提问识别与快捷回复 |
| `src/image-hash.js` | SHA-256 + 64 位 dHash 图片指纹匹配 |
| `src/wechat-api.js` | iLink HTTP API 客户端 |
| `src/cdn.js` | CDN AES-128-ECB 加解密与有界文件体积校验 |
| `src/login.js` | 扫码登录 |
| `src/rules.js` | 推送三规则 / 指令 / 功能 Emoji / 分段 |
| `bin/wechat-login.js` | CLI 登录 |
| `bin/wechat-send.js` | CLI 推送 |
| `systemd/weixin-orca-bridge.service` | user 单元模板（`%h` 通用路径） |
| `settings.example.json` | 完整配置示例 |

## 快速开始

```bash
# 1. 安装依赖
npm ci

# 2. 扫码登录（交互；或 --qr-only 非阻塞导出二维码）
npm run wechat-login
npm run wechat-login -- --qr-only

# 3. 复制配置示例并按需修改
mkdir -p ~/.config/weixin-orca-bridge
cp settings.example.json ~/.config/weixin-orca-bridge/settings.json

# 4. 启动
npm start
```

登录成功后凭据写入 `~/.config/weixin-orca-bridge/credentials.json`（**0600**），后续重启无需重复扫码（token 失效时会提示重新登录）。

## 配置

- 设置：`~/.config/weixin-orca-bridge/settings.json`（完整字段见 [`settings.example.json`](./settings.example.json)）
  - `allowedSenders`：微信白名单（空则回退 `boundUserId`）
  - `botName`：主 Bot 名称；`null`（默认）时自动选取本机首个在线非暂停 Bot
  - `botIcons`：Bot 徽标图标映射（如 `{"Alpha": "⚡"}`），未配置时默认 `🤖`
  - `pcActiveSilenceSec` / `ackThresholdMs` / `botBadgeRepeatGapMs`：静默窗口、文字 ack（默认 `0` 关闭，改用顶栏原生 typing）、徽标重复间隔
  - `inboundCoalesceMs` / `inboundCoalesceMaxMs`：入站消息防抖合并窗口与硬上限（默认 `5000` / `20000` ms）
  - `queueWhenBusy` / `rushIcons`：会话忙时静默排队（默认 `true`）与插队快捷图标（默认 `["⏩","⏭","❗","‼️"]`）
  - `maxSendFileBytes`：外发文件体积上限（默认 `104857600` = 100 MB；非法/非有限值安全回落默认值；显式 `<= 0` 关闭限制）
  - `includePairedEnvironments`：是否自动接入已配对远端主机
- 凭据：`credentials.json`（**0600**）、Orca WS 设备凭据 `orca-device.json`（**0600**）
- 状态：`state.json`（`get_updates_buf`、`lastPcActiveAt`、mute、`context_token`、引用缓存）
- 收件：`~/.config/weixin-orca-bridge/inbox/`（保留 7 天，可用 `WEIXIN_BRIDGE_INBOX` 覆盖）
- 日志：`~/.config/weixin-orca-bridge/logs/`

## 微信内指令

```text
/bot [序号|名|next] # 切换目标 Bot（或整条发 🤖/🔀 打开快选菜单，1️⃣~9️⃣ 一键直切，🔄 轮换下一个）
/bots             # 查看本地与已配对主机上的全部可用 Bot
/new [话题]       # 新会话（或整条发 🆕 / 🧹）
/home             # 切回 Home Chat（或整条发 🏠）
/mute [30m|2h]    # 静音后台异步补推（或 🔇 / 🔇 2h）
/unmute           # 取消静音（或 🔔）
/cancel           # 打断当前回合并丢弃未发缓冲/排队消息，等价 /stop（或 🛑 / ⏹️）
/rush             # 立即插队发送缓冲/排队消息（若任务运行中则先打断），等价 /now（或引用该消息回复 ⏩ / ❗；也可 /bind 11 自定义图标）
/status           # 查看桥接与 WS/防抖排队/绑定/当前 Bot 状态（或 📊）
/bind [动作]      # 绑定自定义图片/表情（或 🏷️ / 🔗；无参进入 2 分钟零打字交互菜单，含 10.bot 与 11.rush）
/binds            # 查看已绑定的自定义表情列表
/unbind <动作|all># 解绑自定义表情（如 /unbind allow、/unbind bot:OpsBot）
/allow [编号]     # 批准当前（或 #编号）待审批项，支持 👍 / 👌 / ✅ / [OK] / 同意 / 1
/deny [编号]      # 拒绝当前（或 #编号）待审批项，支持 👎 / ❌ / [弱] / 拒绝 / 0
/answer <回答>    # 回答当前提问（序号或文本；单选支持快捷表情选首项/推荐项）
```

## 多 Bot 单图标切换

- 发 `🤖`（或 `🔀`）打开紧凑 Markdown 菜单，`1️⃣`~`9️⃣` 一键直切，`🔄` 轮换下一个。
- 在 `settings.json` 的 `botIcons` 里为每个 Bot 配置图标后，**直接发送该图标即可单击切换**（如 `⚡` → Alpha、`🔧` → OpsBot）。
- 兼容微信内置表情线码：`⚡` ↔ `/:li` / `[闪电]`，`🔧` ↔ `[扳手]`，`📋` ↔ `[便签]`，`🚀` ↔ `[火箭]`。
- 也可用 `/bot 序号`、`/bot 名称` 切换；远端主机离线时会明确提示并安全回落。

## 长按引用临时路由

- 长按引用一条 Bot 消息再回复，桥接会解析其徽标头（`> **🔧 OpsBot**` / `【OpsBot】`）或匹配历史消息 ID，**临时路由到该 Bot/会话**，不改变全局默认 Bot。
- 临时路由的回复带临时标签；下一条未引用消息仍回到默认 Bot。
- 引用上下文会剥掉徽标头后再投递给 Bot，保持上下文干净。

## 入站防抖、忙时排队与插队

- **入站防抖合并**：连续快速发来的多条消息（文字/图片/语音/文件）合并为一次 Orca 投递（`inboundCoalesceMs` 默认 `5000`ms，`inboundCoalesceMaxMs` 默认 `20000`ms 硬上限），缓冲期间立即点亮微信原生“正在输入”指示，`/cancel`（`🛑`）可丢弃未发缓冲。
- **静默忙时排队**：目标会话执行中时后续消息默认安静排队（`queueWhenBusy` 默认 `true`），不打断任务、不刷屏；回合完成后先推送回复，再把排队消息合并为一次投递。
- **引用插队**：引用一条尚未发出的缓冲/排队消息并回复 `⏩` / `❗`（或 `/rush`、`/now`，亦可 `/bind 11` 绑定为表情），立即打断当前任务并插队发送；会话空闲时直接跳过剩余防抖延迟；引用已在历史中的已发消息不会误打断。
- **并发去重**：同一会话的并发回合按 assistant 消息序号去重，重连补推不会重复轰炸。

## 语音 SILK→WAV 双保险

- 微信语音（type=3）优先取 `voice_item.text` 官方转写文本，与音频一并投递（`[语音消息·微信转写]`）。
- 音频用 `silk-wasm` 在本地把 SILK 转码为 WAV（Plan B）；转码成功后作为附件路径投递，远端 Bot 场景会先上传到远端主机再引用。
- 若音频下载/转码失败但存在转写文本，**降级为纯文本投递**，不阻断对话；转写文本尾部标点（“同意。”“拒绝！”）也能命中审批快捷回复。

## 零打字表情/图片绑定

- 发 `🏷️`（或 `/bind`）进入 2 分钟交互向导：选择动作（`allow`/`deny`/`status`/`bot`/`rush` 等）→ 发送一张图片或单个表情即完成绑定。
- 图片走 **SHA-256 精确匹配 + 64 位 dHash 容差匹配**（抗压缩/缩放），重压缩的 JPEG/GIF 也能命中。
- 绑定后**零打字**：直接发表情/图片即触发对应动作；`bot` 类绑定可把任意表情变成专属切 Bot 图标。
- 微信内置表情（`[旺柴]`、`/:dig`、Unicode emoji）同样可绑定；`[动画表情]` 等占位符会被安全拒绝。

## 审批强推送

- 待处理的审批 / 提问 prompt **无视静音与 PC 活跃静默**，强推送到微信，附带编号与选项。
- 支持 `/allow` `/deny` `/answer` 及 `👍`/`👎`/`👌`/`✅` 等快捷表情直接放行或拒绝；单选提问可一键选推荐项。
- 支持引用具体的审批卡片回复，精确解决对应编号（即使存在更新的待审批项）。
- 桌面端提前处理产生的 stale revision 会给出可读提示；重复 WS 事件按 revision 去重，不重复轰炸。

## HTTP / CLI 主动推送

```bash
# HTTP（仅 loopback）
curl -s http://127.0.0.1:18790/health
curl -s -X POST http://127.0.0.1:18790/send \
  -H 'Content-Type: application/json' \
  -d '{"text":"构建完成"}'

# CLI（默认指向 http://127.0.0.1:18790，可用 WEIXIN_BRIDGE_URL 覆盖）
npm run wechat-send -- '你好'
npm run wechat-send -- '报告' --file /abs/path/report.pdf
npm run wechat-send -- '报告' --json   # 机器可读输出
```

外发文件会按 `maxSendFileBytes`（默认 100 MB）通过有界文件描述符读取校验，超限直接返回 HTTP `413`（`file_too_large`），防止大文件撑爆内存。

## systemd 部署模板

`systemd/weixin-orca-bridge.service` 是通用 user 单元模板，全部路径使用 `%h`，无机器特定硬编码：

```bash
# 假设仓库克隆到 ~/weixin-orca-bridge
mkdir -p ~/.config/systemd/user
cp systemd/weixin-orca-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now weixin-orca-bridge
journalctl --user -u weixin-orca-bridge -f
```

单元默认 `ExecStart=/usr/bin/node %h/weixin-orca-bridge/src/main.js`、配置目录 `%h/.config/weixin-orca-bridge`；若你的克隆路径不同，请相应修改 `ExecStart` 与 `WorkingDirectory`。

## 测试

```bash
npm test
```

覆盖：活跃静默三规则、全部微信指令与功能 Emoji、入站防抖合并与忙时排队、`⏩`/`❗` 引用插队、Rule 1 并发回复去重、外发 `aes_key` 编码与有界 `maxSendFileBytes` 上限保护、自定义表情包 SHA-256 + dHash 绑定与零打字向导、多 Bot 单图标切换与跨机路由、长按引用临时路由、连续回复徽标抑制、审批强推送与去重、单选提问快捷表情、WS E2EE 握手与重连补偿、白名单、AES 往返、`ret=-14`、超长分段、`image-ref` 信封、fingerprint、语音 SILK→WAV 转写双保险。

## 安全与隐私说明

- 不走 Orca Cloud / webhooks / orchestration send / Plugin，全部流量仅在本机（loopback HTTP + Unix Socket + 本地/已配对 E2EE WebSocket）内闭环。
- 凭据仅存于 `0600` 的 `credentials.json` / `orca-device.json`；日志、health、worker 汇报中不出现明文 token；单元文件不携带任何密钥。
- HTTP 仅监听 `127.0.0.1`；微信白名单（`allowedSenders`）决定谁能把消息送进桥。
- 仓库不含任何真实账号、会话 ID、主机名或个人路径；配置示例全部使用占位符与文档专用示例地址（`192.0.2.0/24` RFC 5737）。

## License

[MIT](./LICENSE) © 2026 weixin-orca-bridge contributors
