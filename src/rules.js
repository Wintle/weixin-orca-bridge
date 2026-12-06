/**
 * PC-quiet push rules (「按来源回推 + 活跃静默」).
 *
 * Rule 1  WeChat-originated turn  → always push reply back to WeChat
 * Rule 2  PC/Orca human message   → refresh lastPcActiveAt; that turn silent
 * Rule 3  Background async wake   → silent if now-lastPcActiveAt < window OR muted;
 *                                   else push (owner away)
 */

export const DEFAULT_PC_ACTIVE_WINDOW_SEC = 600;

export function isMuted(state, now = Date.now()) {
  return Number(state.mutedUntil || 0) > now;
}

export function parseDurationMs(input) {
  if (input == null || input === "") return null;
  const s = String(input).trim().toLowerCase();
  if (s === "0" || s === "off") return 0;
  const m = /^(\d+)\s*([smhd])?$/.exec(s);
  if (!m) {
    // also accept raw minutes number
    const n = Number(s);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n * 60_000);
    return null;
  }
  const n = Number(m[1]);
  const unit = m[2] || "m";
  const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return n * mult;
}

/**
 * Decide whether a message event should be pushed to WeChat.
 *
 * @param {object} event
 * @param {'wechat'|'pc'|'background'} event.origin
 * @param {object} state - bridge state { lastPcActiveAt, mutedUntil, wechatMsgIds }
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {number} [opts.pcActiveWindowSec]
 * @returns {{ push: boolean, reason: string, rule: number|null }}
 */
export function decidePush(event, state, opts = {}) {
  const now = opts.now ?? Date.now();
  const windowSec = opts.pcActiveWindowSec ?? DEFAULT_PC_ACTIVE_WINDOW_SEC;
  const windowMs = windowSec * 1000;
  const origin = event?.origin;

  if (origin === "wechat") {
    // Rule 1: WeChat-initiated → always push (even if muted? mute only silences background)
    return { push: true, reason: "wechat_origin", rule: 1 };
  }

  const muted = isMuted(state, now);

  if (origin === "pc") {
    // Rule 2: PC human active → silent for that turn (also refresh lastPcActiveAt upstream)
    return { push: false, reason: "pc_active", rule: 2 };
  }

  // Rule 3: background
  if (muted) {
    return { push: false, reason: "muted", rule: 3 };
  }
  const lastPc = Number(state.lastPcActiveAt || 0);
  const since = now - lastPc;
  if (lastPc > 0 && since < windowMs) {
    return { push: false, reason: "pc_recent", rule: 3 };
  }
  return { push: true, reason: "owner_away", rule: 3 };
}

/** Record a PC human activity timestamp. */
export function touchPcActive(state, now = Date.now()) {
  state.lastPcActiveAt = now;
  return state;
}

/** Track a Bridge-originated outbound id/fingerprint so PC detection ignores it. */
export function rememberWechatMsg(state, id, now = Date.now()) {
  if (!state.wechatMsgIds) state.wechatMsgIds = [];
  state.wechatMsgIds.push({ id: String(id), at: now });
  // keep last 500
  if (state.wechatMsgIds.length > 500) state.wechatMsgIds.splice(0, state.wechatMsgIds.length - 500);
  return state;
}

export function isKnownWechatMsg(state, id) {
  const s = String(id);
  return (state.wechatMsgIds || []).some((x) => x.id === s);
}

/** Filter internal markers that must never reach WeChat. */
export function filterReplyText(text) {
  if (text == null) return "";
  let t = String(text);
  const trimmed = t.trim();
  // entire payload is an internal marker
  if (/^(NO_REPLY|__NO_REPLY__)\s*$/i.test(trimmed)) return "";
  if (/^<!--[\s\S]*-->$/.test(trimmed)) return "";
  // strip NO_REPLY lines only (keep real content)
  t = t
    .split("\n")
    .filter((line) => !/^\s*(NO_REPLY|__NO_REPLY__)\s*$/i.test(line))
    .join("\n");
  return t.trim();
}

/** Split long text into WeChat-safe segments on paragraph/newline boundaries. */
export function segmentText(text, maxChars = 1800) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s ? [s] : [];
  const parts = [];
  let rest = s;
  while (rest.length > maxChars) {
    let cut = -1;
    const window = rest.slice(0, maxChars);
    for (const sep of ["\n\n", "\n", "。", "！", "？", "；", " "]) {
      const idx = window.lastIndexOf(sep);
      if (idx > Math.floor(maxChars * 0.4)) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut <= 0) cut = maxChars; // hard cut when no good boundary
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

export const BIND_ACTION_LIST = [
  "allow",
  "deny",
  "new",
  "home",
  "mute",
  "unmute",
  "cancel",
  "status",
  "bind",
  "bot",
  "rush",
];

export const BIND_ACTION_DESCRIPTIONS = {
  allow: "批准审批/推荐项",
  deny: "拒绝审批/取消项",
  new: "开启新独立会话",
  home: "切回主会话 Home Chat",
  mute: "静音后台补推",
  unmute: "取消静音",
  cancel: "打断当前回合",
  status: "查看桥接状态",
  bind: "呼出本绑定向导",
  bot: "切换或绑定指定 Bot",
  rush: "打断当前任务并立即发送排队消息",
};

export function keycapEmojiForIndex(n) {
  const num = Number(n);
  if (!Number.isInteger(num) || num < 1 || num > 9) return `${n}.`;
  return `${num}\uFE0F\u20E3`;
}

/** Human-readable label for both static actions and dynamic `bot:<name>` / `bot:next` actions. */
export function describeBindAction(action) {
  if (!action) return "";
  if (BIND_ACTION_DESCRIPTIONS[action]) return BIND_ACTION_DESCRIPTIONS[action];
  if (action === "bot:next") return "轮换切换下一个 Bot";
  if (action.startsWith("bot:")) {
    const target = action.slice(4);
    return `一键切换至【${target}】`;
  }
  return action;
}

/** Normalize bind target action from number (1..N), name, alias ('stop' -> 'cancel', 'now' -> 'rush'), or `bot:<target>`. */
export function normalizeBindAction(input) {
  const raw = String(input ?? "").trim();
  const s = raw.toLowerCase();
  if (!s) return null;
  if (/^[1-9]\d*$/.test(s)) {
    const idx = Number(s);
    if (idx >= 1 && idx <= BIND_ACTION_LIST.length) {
      return BIND_ACTION_LIST[idx - 1];
    }
    return null;
  }
  if (s === "stop") return "cancel";
  if (s === "bots") return "bot";
  if (s === "now") return "rush";
  if (s.startsWith("bot:")) {
    const target = raw.slice(4).trim();
    if (!target || target.length > 64) return null;
    if (target.toLowerCase() === "next") return "bot:next";
    return `bot:${target}`;
  }
  return BIND_ACTION_LIST.includes(s) ? s : null;
}

/**
 * Parse WeChat slash commands.
 * @returns {null|{cmd:'new'|'home'|'mute'|'unmute'|'allow'|'deny'|'answer'|'cancel'|'status'|'bind'|'binds'|'unbind'|'bot', arg?:string}}
 */
export function parseCommand(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("/")) return null;
  const m = /^\/(\w+)\s*([\s\S]*)$/.exec(t);
  if (!m) return null;
  const rawCmd = m[1].toLowerCase();
  const cmd =
    rawCmd === "stop" ? "cancel" : rawCmd === "bots" ? "bot" : rawCmd === "now" ? "rush" : rawCmd;
  const arg = rawCmd === "bots" ? "" : (m[2] || "").trim();
  if (
    [
      "new",
      "home",
      "mute",
      "unmute",
      "allow",
      "deny",
      "answer",
      "cancel",
      "status",
      "bind",
      "binds",
      "unbind",
      "bot",
      "rush",
    ].includes(cmd)
  ) {
    return { cmd, arg };
  }
  return null;
}

/**
 * Parse standalone functional emoji commands.
 * Triggers ONLY when the entire message matches an allowed command form so normal chat is never intercepted.
 */
export function parseFunctionalEmoji(text) {
  const cleaned = String(text ?? "")
    .replace(/\uFE0F/g, "")
    .trim();
  if (!cleaned) return null;

  if (cleaned === "🆕" || cleaned === "🧹") return { cmd: "new", arg: "" };
  if (cleaned === "🏠") return { cmd: "home", arg: "" };
  if (cleaned === "🔔") return { cmd: "unmute", arg: "" };
  if (cleaned === "🛑" || cleaned === "⏹") return { cmd: "cancel", arg: "" };
  if (cleaned === "⏩" || cleaned === "⏭" || cleaned === "❗" || cleaned === "‼") return { cmd: "rush", arg: "" };
  if (cleaned === "📊") return { cmd: "status", arg: "" };
  if (cleaned === "🤖" || cleaned === "🔀") return { cmd: "bot", arg: "" };
  if (cleaned === "🔄") return { cmd: "bot", arg: "next" };

  // Keycap emojis 1️⃣..9️⃣ -> 1-icon direct jump to Bot #1..#9
  const keycapMatch = /^([1-9])\u20E3$/.exec(cleaned);
  if (keycapMatch) {
    return { cmd: "bot", arg: keycapMatch[1] };
  }

  if (cleaned === "🔇") return { cmd: "mute", arg: "" };
  const muteMatch = /^🔇\s+(.+)$/.exec(cleaned);
  if (muteMatch) {
    const dur = muteMatch[1].trim();
    if (parseDurationMs(dur) !== null) {
      return { cmd: "mute", arg: dur };
    }
    return null;
  }

  if (cleaned === "🏷" || cleaned === "🔗") return { cmd: "bind", arg: "" };
  const bindMatch = /^(?:🏷|🔗)\s+(\S+)$/.exec(cleaned);
  if (bindMatch) {
    const arg = bindMatch[1].trim();
    const low = arg.toLowerCase();
    if (normalizeBindAction(arg) || ["cancel", "abort", "0", "取消"].includes(low)) {
      return { cmd: "bind", arg };
    }
    return null;
  }

  return null;
}

const GENERIC_WECHAT_PLACEHOLDERS = new Set([
  "[动画表情]",
  "[图片]",
  "[语音]",
  "[视频]",
  "[表情]",
  "[文件]",
]);

function normalizeEmojiToken(text) {
  return String(text ?? "")
    .trim()
    .replace(/\uFE0F/g, "")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/\u200D[\u2640\u2642\u26A7]\uFE0F?/gu, "")
    .trim()
    .toLowerCase();
}

/**
 * Parse a bindable emoji token from WeChat `type=1` text:
 * - WeChat built-in bracket emojis like `[旺柴]`, `[666]` (rejecting generic placeholders like `[动画表情]`)
 * - Standalone Unicode emoji like `🔥`, `😎`, `⚡`
 * - Legacy WeChat PUA or `/:...` emoji codes
 * Returns null for ordinary sentences / numbers / commands.
 */
export function parseBindableEmojiToken(text) {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 32) return null;

  if (/^\[[^\[\]\s]{1,16}\]$/.test(raw)) {
    if (GENERIC_WECHAT_PLACEHOLDERS.has(raw)) {
      return { rejected: "placeholder", raw };
    }
    return { token: raw.toLowerCase(), raw, kind: "wechat_emoji" };
  }

  if (/^\/:[!-~]{1,10}$/.test(raw)) {
    return { token: raw, raw, kind: "wechat_emoji" };
  }

  if (/^[\uE000-\uF8FF]{1,4}$/.test(raw)) {
    return { token: raw, raw, kind: "wechat_emoji" };
  }

  const norm = normalizeEmojiToken(raw);
  if (
    norm &&
    norm.length <= 16 &&
    !/\s/.test(norm) &&
    !/[a-z0-9\p{Script=Han}]/iu.test(norm) &&
    /\p{Extended_Pictographic}/u.test(norm)
  ) {
    return { token: norm, raw, kind: "unicode_emoji" };
  }

  return null;
}

/** Match an inbound message text against saved `kind === "emoji"` bindings. */
export function matchEmojiBinding(bindings, text) {
  if (!Array.isArray(bindings) || !bindings.length || !text) return null;
  const parsed = parseBindableEmojiToken(text);
  if (!parsed || parsed.rejected || !parsed.token) return null;
  for (const b of bindings) {
    if (b?.kind === "emoji" && b.token === parsed.token) {
      return { binding: b, parsed };
    }
  }
  return null;
}

export function applyMute(state, durationInput, now = Date.now()) {
  const ms = parseDurationMs(durationInput);
  if (ms == null) {
    // mute with no duration → indefinite until unmute (use far future)
    state.mutedUntil = now + 365 * 24 * 3_600_000;
    return { mutedUntil: state.mutedUntil, durationMs: null };
  }
  if (ms === 0) {
    state.mutedUntil = 0;
    return { mutedUntil: 0, durationMs: 0 };
  }
  state.mutedUntil = now + ms;
  return { mutedUntil: state.mutedUntil, durationMs: ms };
}

export function unmute(state) {
  state.mutedUntil = 0;
  return state;
}
