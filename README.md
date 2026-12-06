# weixin-orca-bridge

English | [简体中文](README.zh-CN.md)

A bidirectional bridge between a personal WeChat account (iLink Bot API) and the local Orca runtime. It streams Orca multi-bot conversations, approval/question prompts, and async outputs to WeChat in real time, and forwards your WeChat text, voice, emojis, images, files, and approval responses back to Orca.

> **Disclaimer**: This is an **unofficial personal bridge tool** that relies on local Orca runtime interfaces (`orca-runtime.json`, Unix Socket JSON-RPC, E2EE WebSocket, `bots.list` / `agentSession.*`, etc.) and the unofficial WeChat iLink Bot API. Neither protocol guarantees backward compatibility across upstream updates. Evaluate the risks yourself and use only on your own devices and accounts.

## Architecture

- **WeChat side**: QR login via `https://ilinkai.weixin.qq.com`, `getupdates` long-polling, `sendmessage`, native top-bar typing indicator (`sendtyping`), and CDN AES-128-ECB media upload/download.
- **Orca side**:
  - Reads `~/.orca/orca-runtime.json`, talks over newline-delimited Unix Socket JSON-RPC (`authToken` auth) and a locally self-paired E2EE WebSocket (`agentSession.subscribeTurnCompletions({ includePrompts: true })`) with automatic `agentSession.history` catch-up on reconnect and a 60s safety fallback poll.
  - Auto-discovers paired remote Orca hosts from `~/.orca/orca-environments.json` for cross-machine multi-bot switching and remote attachment uploads.
  - Dynamically resolves the primary bot's Home Chat via `bots.list` (no hardcoded `chatSessionId`) while also tracking `/new` sessions; when `botName` is `null` (default), automatically selects the first online, non-paused local bot.
  - Delivers messages via `agentSession.send`, using native `{ type: "image-ref", path }` blocks for images.
- **Three-rule push policy**: WeChat-originated turns always push back / PC-active turns stay silent / background async messages push after a 10-minute PC idle window. Pending approval and question prompts bypass mute and PC-active silence.
- **Local HTTP API**: Listens on `127.0.0.1:18790` only — `GET /health` and `POST /send`.

## Project Layout

| Path | Description |
|------|-------------|
| `src/main.js` | Daemon entrypoint (systemd user service) |
| `src/bridge.js` | Core bridge orchestration, routing, debounce, queueing, and push rules |
| `src/orca-rpc.js` | Local & remote Orca JSON-RPC client |
| `src/orca-ws.js` | E2EE WebSocket subscription client |
| `src/prompts.js` | Approval & question prompt parsing and shortcut resolution |
| `src/image-hash.js` | SHA-256 + 64-bit dHash sticker/image fingerprinting |
| `src/wechat-api.js` | iLink Bot HTTP API client |
| `src/cdn.js` | CDN AES-128-ECB upload/download with bounded file-size guard |
| `src/login.js` | Interactive / `--qr-only` QR login flow |
| `src/rules.js` | Push rules, slash commands, functional emojis, and message segmentation |
| `bin/wechat-login.js` | CLI QR login helper |
| `bin/wechat-send.js` | CLI proactive push helper |
| `systemd/weixin-orca-bridge.service` | Generic systemd user unit template (`%h` paths) |
| `settings.example.json` | Annotated example configuration |

## Quick Start

```bash
# 1. Install dependencies
npm ci

# 2. Scan QR code to log in (interactive, or --qr-only to export QR non-blockingly)
npm run wechat-login
npm run wechat-login -- --qr-only

# 3. Copy the example config and customize as needed
mkdir -p ~/.config/weixin-orca-bridge
cp settings.example.json ~/.config/weixin-orca-bridge/settings.json

# 4. Start the bridge
npm start
```

After login, credentials are saved to `~/.config/weixin-orca-bridge/credentials.json` (`0600`), so subsequent restarts do not require scanning again unless the token expires.

## Configuration

- **Settings**: `~/.config/weixin-orca-bridge/settings.json` (see [`settings.example.json`](./settings.example.json) for all keys)
  - `allowedSenders`: WeChat sender allowlist (falls back to `boundUserId` when empty).
  - `botName`: Primary bot name; `null` (default) auto-selects the first online, non-paused local bot.
  - `botIcons`: Bot badge icon map (e.g. `{"Alpha": "⚡"}`), defaulting to `🤖`.
  - `pcActiveSilenceSec` / `ackThresholdMs` / `botBadgeRepeatGapMs`: PC-active silence window, optional text ack threshold (`0` disables in favor of native typing indicator), and consecutive badge repeat gap.
  - `inboundCoalesceMs` / `inboundCoalesceMaxMs`: Inbound debounce coalescing window and hard cap (default `5000` / `20000` ms).
  - `queueWhenBusy` / `rushIcons`: Quietly queue inbound messages while a session is busy (default `true`) and trigger icons for immediate interrupt + send (default `["⏩","⏭","❗","‼️"]`).
  - `maxSendFileBytes`: Maximum outbound file size for `/send` and CDN upload (default `104857600` = 100 MB; invalid/non-finite values fail-safe to default; finite `<= 0` disables).
  - `includePairedEnvironments`: Auto-connect paired remote Orca hosts from `~/.orca/orca-environments.json`.
- **Credentials**: `credentials.json` (`0600`) and Orca WS device identity `orca-device.json` (`0600`).
- **State**: `state.json` (`get_updates_buf`, `lastPcActiveAt`, mute state, `context_token`, message quote cache).
- **Inbox**: `~/.config/weixin-orca-bridge/inbox/` (7-day retention, overridable via `WEIXIN_BRIDGE_INBOX`).
- **Logs**: `~/.config/weixin-orca-bridge/logs/`.

## WeChat Commands

```text
/bot [index|name|next] # Switch target bot (or send 🤖/🔀 for picker menu, 1️⃣~9️⃣ to jump, 🔄 to cycle)
/bots                  # List all available bots across local and paired hosts
/new [topic]           # Start a new independent session (or send 🆕 / 🧹)
/home                  # Switch back to Home Chat (or send 🏠)
/mute [30m|2h]         # Mute background async pushes (or 🔇 / 🔇 2h)
/unmute                # Unmute background pushes (or 🔔)
/cancel                # Cancel active turn and drop buffered/queued messages, alias /stop (or 🛑 / ⏹️)
/rush                  # Flush buffered/queued messages immediately (cancels busy turn first), alias /now (or quote + ⏩ / ❗; bindable via /bind 11)
/status                # Show bridge, WS, debounce/queue, binding, and active bot status (or 📊)
/bind [action]         # Bind custom sticker/emoji (or 🏷️ / 🔗; interactive 2-min zero-typing wizard, including 10.bot & 11.rush)
/binds                 # List custom emoji/sticker bindings
/unbind <action|all>   # Remove custom binding (e.g. /unbind allow, /unbind bot:OpsBot)
/allow [index]         # Approve pending prompt (#index), also 👍 / 👌 / ✅ / [OK] / 同意 / 1
/deny [index]          # Deny pending prompt (#index), also 👎 / ❌ / [弱] / 拒绝 / 0
/answer <reply>        # Answer pending question (index or text; quick emojis supported for single-select)
```

## Multi-Bot One-Icon Switching

- Send `🤖` (or `🔀`) to open a compact Markdown bot menu, `1️⃣`–`9️⃣` to switch directly, or `🔄` to cycle to the next online bot.
- Once icons are mapped in `settings.json` (`botIcons`), **sending that single icon switches directly** (e.g. `⚡` → Alpha, `🔧` → OpsBot).
- Supports WeChat built-in emoji wire codes (`⚡` ↔ `/:li` / `[闪电]`, `🔧` ↔ `[扳手]`, `📋` ↔ `[便签]`, `🚀` ↔ `[火箭]`).
- Also supports `/bot <index>` and `/bot <name>`; offline remote hosts fail safely with a clear notice.

## Quote-to-Temp-Route

- Long-press and quote any bot message to **temporarily route your reply to that bot/session** without changing your global default bot (matched via cached message IDs, text preview, or bot header badge).
- Temporary-route replies are tagged accordingly, and your next unquoted message returns to the default bot.
- Quoted header badges are stripped automatically before forwarding so the bot sees clean context.

## Inbound Debounce, Quiet Busy Queue & Rush Interrupt

- **Inbound debounce coalescing**: Rapid bursts of text, images, voice notes, and files are merged into a single Orca turn (`inboundCoalesceMs` default `5000` ms, hard cap `inboundCoalesceMaxMs` `20000` ms). Native WeChat top-bar "typing..." lights up on the first buffered message; `/cancel` (`🛑`) drops unsent buffered messages cleanly.
- **Quiet busy queueing**: When the target session is busy, new messages quietly queue (`queueWhenBusy: true`) without interrupting the running turn or spamming status bubbles. Once the current turn finishes and its reply is pushed, all queued messages auto-drain as one merged turn.
- **Quote + rush interrupt**: Quote a buffered or queued message and reply with `⏩` / `❗` (or `/rush`, `/now`, or a custom icon bound to action `11`) to immediately cancel the busy turn and send right away. When the session is idle, it skips the remaining debounce delay without calling `cancelSession`; quoting an already-sent historical message never interrupts an active turn.
- **Concurrent turn deduplication**: Rule 1 deduplicates replies per session by assistant sequence number so concurrent turns and WS reconnect catch-ups never push duplicates.

## Voice SILK→WAV Dual Delivery

- WeChat voice messages (`type=3`) capture `voice_item.text` official transcripts alongside the audio (`[语音消息·微信转写]`).
- Audio is locally transcoded from SILK to WAV via pure-WASM `silk-wasm` (no native compiler required) and attached to the turn (uploaded automatically to paired remote hosts when targeting a remote bot).
- If audio download/transcoding fails but transcript text is present, the bridge degrades gracefully to text-only delivery; trailing punctuation on voice transcripts (e.g. "同意。", "拒绝！") still matches approval shortcuts.

## Zero-Typing Emoji & Sticker Binding

- Send `🏷️` (or `/bind`) to start a 2-minute interactive wizard: pick an action (`allow`, `deny`, `status`, `bot`, `rush`, etc.) and send an image or single emoji.
- Images are matched via **exact SHA-256 + 64-bit dHash Hamming tolerance**, surviving JPEG/GIF recompression and resizing.
- Supports Unicode emojis, WeChat built-in emojis (`[旺柴]`, `/:dig`), and custom images; generic animated-sticker placeholders are safely rejected.

## Forced Prompt Pushes

- Pending approval and question prompts **bypass mute and PC-active silence** and push immediately with short index numbers and options.
- Reply with `/allow`, `/deny`, `/answer`, or quick emojis (`👍`/`👎`/`👌`/`✅`), or quote a specific prompt card to resolve that exact `#index` even when newer prompts exist.
- Stale revisions (already resolved on desktop) return a readable notice, and duplicate WS events are deduplicated by revision.

## HTTP & CLI Proactive Push

```bash
# Local HTTP API (loopback only)
curl -s http://127.0.0.1:18790/health
curl -s -X POST http://127.0.0.1:18790/send \
  -H 'Content-Type: application/json' \
  -d '{"text":"Build succeeded"}'

# CLI (targets http://127.0.0.1:18790 by default; override with WEIXIN_BRIDGE_URL)
npm run wechat-send -- 'Hello'
npm run wechat-send -- 'Report' --file /abs/path/report.pdf
npm run wechat-send -- 'Report' --json   # machine-readable output
```

Outbound files are size-checked against `maxSendFileBytes` (default 100 MB) using bounded file-descriptor reads before uploading, returning HTTP `413` (`file_too_large`) if exceeded.

## systemd User Service Template

`systemd/weixin-orca-bridge.service` uses generic `%h` paths with no machine-specific hardcoding:

```bash
# Assuming the repo is cloned at ~/weixin-orca-bridge
mkdir -p ~/.config/systemd/user
cp systemd/weixin-orca-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now weixin-orca-bridge
journalctl --user -u weixin-orca-bridge -f
```

Adjust `ExecStart` and `WorkingDirectory` if you clone the repository to a different path.

## Testing

```bash
npm test
```

Covers the three push rules, all WeChat commands and functional emojis, inbound debounce coalescing and busy queueing, `⏩`/`❗` quote rush interrupts, Rule 1 concurrent reply deduplication, outbound `aes_key` encoding and bounded `maxSendFileBytes` guards, custom sticker SHA-256 + dHash binding, multi-bot one-icon switching, quote-to-temp-route, consecutive badge suppression, forced prompt pushes, E2EE WebSocket handshake & reconnect catch-up, sender allowlist, AES roundtrips, `ret=-14` auth invalidation, segmentation, `image-ref` envelopes, and SILK→WAV voice dual delivery.

## Security & Privacy

- Does not use Orca Cloud, webhooks, orchestration mail, or plugins — all traffic stays within loopback HTTP, local Unix Socket, and local/paired E2EE WebSockets.
- Credentials are stored only in `0600` files (`credentials.json`, `orca-device.json`); tokens never appear in logs, `/health`, or unit files.
- HTTP binds strictly to `127.0.0.1`, and `allowedSenders` restricts who can send inbound messages into Orca.
- The repository contains zero real accounts, session IDs, private hostnames, or personal paths; examples use RFC 5737 documentation addresses (`192.0.2.0/24`).

## License

[MIT](./LICENSE) © 2026 weixin-orca-bridge contributors
