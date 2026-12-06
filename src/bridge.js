import fs from "node:fs";
import path from "node:path";
import {
  PATHS,
  DEFAULTS,
  loadCredentials,
  loadSettings,
  saveSettings,
  loadState,
  saveState,
  loadOrcaEnvironments,
  ensureDirs,
} from "./config.js";
import { WeixinClient, isAuthFailure } from "./wechat-api.js";
import { OrcaClient } from "./orca-rpc.js";
import { OrcaWsClient } from "./orca-ws.js";
import { MessageItemType } from "./constants.js";
import {
  decidePush,
  touchPcActive,
  rememberWechatMsg,
  isKnownWechatMsg,
  filterReplyText,
  segmentText,
  parseCommand,
  parseFunctionalEmoji,
  parseBindableEmojiToken,
  matchEmojiBinding,
  normalizeBindAction,
  describeBindAction,
  keycapEmojiForIndex,
  BIND_ACTION_LIST,
  BIND_ACTION_DESCRIPTIONS,
  applyMute,
  unmute,
  isMuted,
} from "./rules.js";
import {
  extractInboundItems,
  extractPendingPrompts,
  pickApprovalOption,
  buildQuestionResponsePayload,
  parsePromptShortcut,
  parseQuotedBotHeader,
  stripQuotedBotHeader,
  parseQuotedPromptIndex,
  formatPromptWechatMessage,
  formatPromptRefusal,
} from "./prompts.js";
import {
  downloadInboundImageBuffer,
  persistImageBuffer,
  saveInboundMedia,
  buildBlocksForMedia,
  ensureInbox,
  cleanupInbox,
} from "./inbox.js";
import { computeImageFingerprint, matchStickerBinding } from "./image-hash.js";
import { buildTextMessageReq, buildItemMessageReq, buildImageItem, buildFileItem, generateClientId } from "./send-builders.js";
import {
  uploadFileToWeixin,
  uploadFileAttachmentToWeixin,
  isImagePath,
  resolveMaxSendFileBytes,
  makeFileTooLargeError,
} from "./cdn.js";
import { startHttpServer } from "./http-server.js";

const LOG_FILE = path.join(PATHS.logs, "bridge.log");

function log(line, level = "info") {
  ensureDirs();
  const ts = new Date().toISOString();
  const entry = `[${ts}] ${level.toUpperCase()} ${line}\n`;
  try {
    fs.appendFileSync(LOG_FILE, entry);
  } catch {
    /* ignore */
  }
  if (level === "error") console.error(entry.trimEnd());
  else console.log(entry.trimEnd());
}

function mdCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function mergeCoalescedBlocks(entries) {
  const merged = [];
  for (const entry of entries || []) {
    for (const blk of entry?.blocks || []) {
      if (!blk) continue;
      if (blk.type === "text") {
        const t = String(blk.text ?? "");
        if (!t) continue;
        const prev = merged[merged.length - 1];
        if (prev && prev.type === "text") {
          prev.text = `${prev.text}\n\n${t}`;
        } else {
          merged.push({ type: "text", text: t });
        }
      } else {
        merged.push({ ...blk });
      }
    }
  }
  return merged;
}

function audit(action, detail) {
  ensureDirs();
  const ts = new Date().toISOString();
  try {
    fs.appendFileSync(PATHS.auditLog, JSON.stringify({ ts, action, ...detail }) + "\n");
  } catch {
    /* ignore */
  }
}

export class Bridge {
  constructor(deps = {}) {
    this._loadSettings = deps.loadSettingsFn || loadSettings;
    this._saveSettings = deps.saveSettingsFn || saveSettings;
    this._loadCredentials = deps.loadCredentialsFn || loadCredentials;
    this._saveState = deps.saveStateFn || saveState;
    this._loadEnvironments = deps.loadEnvironmentsFn || loadOrcaEnvironments;
    this._downloadImageBuffer = deps.downloadImageFn || downloadInboundImageBuffer;
    this._persistImageBuffer = deps.persistImageBufferFn || persistImageBuffer;
    this._saveInboundMedia = deps.saveInboundMediaFn || saveInboundMedia;
    this.settings = deps.settings || this._loadSettings();
    this.state = deps.state || loadState();
    this.creds = deps.creds !== undefined ? deps.creds : this._loadCredentials();
    this.wc = deps.wc || null;
    this.orca = deps.orca || null;
    this.orcaWs = deps.orcaWs || null;
    this._createOrcaWs = deps.createOrcaWs || null;
    this._createRemoteWs = deps.createRemoteWs || null;
    this._remoteRuntimes = new Map(); // envName -> { env, ws, orca, bots }
    if (deps.remoteRuntimes && typeof deps.remoteRuntimes === "object") {
      for (const [envName, rt] of Object.entries(deps.remoteRuntimes)) {
        this._remoteRuntimes.set(envName, rt);
      }
    }
    this._localBotsCache = null;
    this._log = deps.log || log;
    this.running = false;
    this._orcaTimer = null;
    this._credWatch = null;
    this._cleanupTimer = null;
    this._inFlightTurns = new Map(); // clientOperationId -> {startedAt, sessionId, botKey, botName, envName, isPrimaryBot, acked, origin, sender}
    this._pendingPrompts = new Map(); // itemId -> { ...prompt, shortIndex, botKey, botName, isPrimaryBot }
    this._pendingBinds = new Map(); // sender -> { step: 'choose_action'|'choose_bot'|'await_image', action, bots?, expiresAt }
    this._pendingBotSwitch = new Map(); // sender -> { bots, expiresAt }
    this._nextPromptShortIndex = 1;
    this._sessionSyncLocks = new Map();
    this._sessionSyncPending = new Map();
    this._typingTickets = new Map(); // userId -> { ticket, fetchedAt }
    this._typingTimer = null;
    this._typingUserId = null;
    this._typingStartedAt = 0;
    this._pendingCoalesce = new Map(); // sender -> { targetBot, sessionId, isTargetHome, isTempQuote, sender, firstAt, entries, timer }
    this._queuedMessages = new Map(); // sessionId -> { targetBot, sessionId, isTargetHome, isTempQuote, sender, queuedAt, entries, notified }
    this._sessionWorking = new Map(); // sessionId -> boolean
    this.http = null;
    this._closing = false;
    this._backoffMs = 1000;
  }

  authStatus() {
    if (!this.creds?.WEIXIN_TOKEN) {
      return { state: "awaiting_qr_login", detail: "no credentials" };
    }
    if (this.state.authStatus === "invalid") {
      return { state: "auth_invalid", detail: this.state.authError || "ret=-14 or token invalid" };
    }
    return { state: "ok", accountId: this.creds.WEIXIN_ACCOUNT_ID };
  }

  markAuthInvalid(err) {
    this.state.authStatus = "invalid";
    this.state.authError = err?.message || String(err);
    this._saveState(this.state);
    this._log(`AUTH_INVALID ${this.state.authError}`, "error");
    audit("auth_invalid", { error: this.state.authError });
  }

  markAuthOk() {
    if (this.state.authStatus !== "ok") {
      this.state.authStatus = "ok";
      this.state.authError = null;
      this._saveState(this.state);
    }
  }

  ensureWeixin() {
    this.creds = this._loadCredentials();
    this.settings = this._loadSettings();
    if (!this.creds?.WEIXIN_TOKEN) return null;
    if (!this.wc) {
      this.wc = new WeixinClient({
        baseUrl: this.creds.baseUrl || this.settings.baseUrl,
        token: this.creds.WEIXIN_TOKEN,
        cdnBaseUrl: this.creds.cdnBaseUrl || this.settings.cdnBaseUrl,
        longPollTimeoutMs: this.settings.longPollTimeoutMs,
      });
    } else {
      this.wc.setToken(this.creds.WEIXIN_TOKEN);
      this.wc.baseUrl = this.creds.baseUrl || this.settings.baseUrl;
    }
    return this.wc;
  }

  ensureOrca() {
    if (!this.orca) {
      this.orca = new OrcaClient({ botName: this.settings.botName || null });
    }
    return this.orca;
  }

  /** Target WeChat user: bound / first allowed sender. */
  targetUser() {
    const s = this._loadSettings();
    if (s.boundUserId) return s.boundUserId;
    if (s.allowedSenders?.length) return s.allowedSenders[0];
    return this.creds?.ilinkUserId || null;
  }

  isAllowed(senderId) {
    const s = this._loadSettings();
    const list = s.allowedSenders || [];
    if (!list.length) {
      return s.boundUserId ? senderId === s.boundUserId : false;
    }
    return list.includes(senderId);
  }

  contextTokenFor(senderId) {
    return this.state.contextTokens?.[senderId] || null;
  }

  setContextToken(senderId, token) {
    if (!senderId || !token) return;
    if (!this.state.contextTokens) this.state.contextTokens = {};
    this.state.contextTokens[senderId] = token;
    this._saveState(this.state);
  }

  isPromptNotified(dedupeKey) {
    return (this.state.notifiedPromptKeys || []).includes(dedupeKey);
  }

  markPromptNotified(dedupeKey) {
    if (!this.state.notifiedPromptKeys) this.state.notifiedPromptKeys = [];
    if (!this.state.notifiedPromptKeys.includes(dedupeKey)) {
      this.state.notifiedPromptKeys.push(dedupeKey);
      if (this.state.notifiedPromptKeys.length > 200) {
        this.state.notifiedPromptKeys.splice(0, this.state.notifiedPromptKeys.length - 200);
      }
      this._saveState(this.state);
    }
  }

  getLatestPendingPrompt(kinds = null) {
    const entries = [...this._pendingPrompts.values()].filter((p) => !kinds || kinds.includes(p.kind));
    if (!entries.length) return null;
    entries.sort((a, b) => a.shortIndex - b.shortIndex);
    return entries[entries.length - 1];
  }

  /**
   * Resolve target prompt + remainder arg for /allow, /deny, /answer.
   * Supports explicit `#N` prefix (prompt shortIndex) or falls back to latest matching prompt.
   */
  resolveTargetPrompt(arg, allowedKinds) {
    const trimmed = String(arg ?? "").trim();
    const all = [...this._pendingPrompts.values()].sort((a, b) => a.shortIndex - b.shortIndex);
    const matching = all.filter((p) => allowedKinds.includes(p.kind));

    const hashMatch = /^#(\d+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (hashMatch) {
      const idx = Number(hashMatch[1]);
      const found = all.find((p) => p.shortIndex === idx) || null;
      return {
        prompt: found,
        explicitPromptIndex: idx,
        remainder: (hashMatch[2] || "").trim(),
      };
    }

    if (!matching.length) {
      return { prompt: null, explicitPromptIndex: null, remainder: trimmed };
    }

    // For /allow or /deny: if `trimmed` is a plain integer that does NOT fit an option on the latest prompt
    // and there are multiple pending approvals where one has shortIndex === N, allow selecting that prompt.
    if (allowedKinds.includes("approval") && /^\d+$/.test(trimmed) && matching.length > 1) {
      const n = Number(trimmed);
      const latest = matching[matching.length - 1];
      const byShort = matching.find((p) => p.shortIndex === n);
      if (byShort && n > (latest.options?.length || 0)) {
        return { prompt: byShort, explicitPromptIndex: n, remainder: "" };
      }
    }

    return {
      prompt: matching[matching.length - 1],
      explicitPromptIndex: null,
      remainder: trimmed,
    };
  }

  async sendWechatText(text, { to, contextToken, meta } = {}) {
    const wc = this.ensureWeixin();
    if (!wc) {
      const e = new Error("not_logged_in");
      e.code = "not_logged_in";
      throw e;
    }
    const target = to || this.targetUser();
    if (!target) {
      const e = new Error("no_target_user");
      e.code = "no_target_user";
      throw e;
    }
    const ct = contextToken ?? this.contextTokenFor(target);
    const segments = segmentText(text, this.settings.maxSegmentChars);
    let last = null;
    for (const seg of segments) {
      const clientId = generateClientId();
      const req = buildTextMessageReq({ to: target, text: seg, contextToken: ct, clientId });
      last = await wc.sendMessage({ msg: req.msg });
      this.markAuthOk();
      if (meta) {
        const ids = [clientId];
        for (const k of ["message_id", "msg_id", "svr_id"]) {
          if (last?.[k] != null && String(last[k]) !== "0") ids.push(String(last[k]));
          if (last?.msg?.[k] != null && String(last.msg[k]) !== "0") ids.push(String(last.msg[k]));
        }
        this._recordSentWechatMsg(seg, meta, ids);
      }
    }
    return last;
  }

  async sendWechatFile(filePath, { text = "", to, contextToken } = {}) {
    const wc = this.ensureWeixin();
    if (!wc) {
      const e = new Error("not_logged_in");
      e.code = "not_logged_in";
      throw e;
    }
    const target = to || this.targetUser();
    if (!target) {
      const e = new Error("no_target_user");
      e.code = "no_target_user";
      throw e;
    }
    if (!fs.existsSync(filePath)) {
      const e = new Error(`file not found: ${filePath}`);
      e.code = "file_not_found";
      throw e;
    }
    const ct = contextToken ?? this.contextTokenFor(target);
    const abs = path.resolve(filePath);
    const maxBytes = resolveMaxSendFileBytes(this._loadSettings()?.maxSendFileBytes, DEFAULTS.maxSendFileBytes);
    if (maxBytes > 0) {
      const st = fs.statSync(abs);
      if (st.size > maxBytes) {
        throw makeFileTooLargeError(st.size, maxBytes);
      }
    }

    if (text) {
      await this.sendWechatText(text, { to: target, contextToken: ct });
    }

    let uploaded;
    let item;
    if (isImagePath(abs)) {
      uploaded = await uploadFileToWeixin({ filePath: abs, toUserId: target, client: wc, maxBytes });
      item = buildImageItem(uploaded);
    } else {
      uploaded = await uploadFileAttachmentToWeixin({ filePath: abs, toUserId: target, client: wc, maxBytes });
      item = buildFileItem(uploaded, path.basename(abs));
    }
    const req = buildItemMessageReq({ to: target, item, contextToken: ct, clientId: generateClientId() });
    const resp = await wc.sendMessage({ msg: req.msg });
    this.markAuthOk();
    return resp;
  }

  /** Push with auth error mapping. */
  async pushToOwner(text, { file, meta } = {}) {
    try {
      if (file) return await this.sendWechatFile(file, { text });
      return await this.sendWechatText(text, { meta });
    } catch (err) {
      if (err?.resp && isAuthFailure(err.resp)) {
        this.markAuthInvalid(err);
      } else if (err?.code === "not_logged_in") {
        /* health path handles */
      }
      throw err;
    }
  }

  _botIcon(botName) {
    if (!botName) return "🤖";
    const icons = this._loadSettings().botIcons || DEFAULTS.botIcons || {};
    return icons[botName] || DEFAULTS.botIcons?.[botName] || "🤖";
  }

  _botDisplay(botName) {
    if (!botName) return "🤖 Bot";
    return `${this._botIcon(botName)} ${botName}`;
  }

  _recordSentWechatMsg(text, meta, ids = []) {
    if (!meta || (!meta.botKey && !meta.botName && meta.promptShortIndex == null)) return;
    if (!Array.isArray(this.state.sentWechatMsgs)) this.state.sentWechatMsgs = [];
    const normIds = [...new Set((ids || []).filter(Boolean).map(String))];
    const preview = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 400);
    const bodyPreview = stripQuotedBotHeader(text)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 400);
    // Avoid duplicating immediately identical entry (e.g. pre-recorded + sendWechatText id enrichment)
    const last = this.state.sentWechatMsgs[this.state.sentWechatMsgs.length - 1];
    if (
      last &&
      last.sessionId === (meta.sessionId || null) &&
      last.botKey === (meta.botKey || null) &&
      last.preview === preview &&
      Date.now() - Number(last.at || 0) < 5000
    ) {
      for (const id of normIds) {
        if (!last.msgIds.includes(id)) last.msgIds.push(id);
      }
      this._saveState(this.state);
      return;
    }
    this.state.sentWechatMsgs.push({
      msgIds: normIds,
      botKey: meta.botKey || null,
      botName: meta.botName || null,
      envName: meta.envName || null,
      sessionId: meta.sessionId || null,
      isHome: meta.isHome !== false,
      promptShortIndex: meta.promptShortIndex ?? null,
      preview,
      bodyPreview,
      at: Date.now(),
    });
    if (this.state.sentWechatMsgs.length > 400) {
      this.state.sentWechatMsgs.splice(0, this.state.sentWechatMsgs.length - 400);
    }
    this._saveState(this.state);
  }

  /**
   * Resolve a quoted WeChat message (`ref_msg`) back to its originating Bot, session, or pending prompt.
   * Priority: exact message ID cache -> text preview cache -> quoted prompt `#N` -> quoted Bot header badge.
   */
  async _resolveQuoteRouting(refMsg) {
    if (!refMsg) return null;
    const rawKeys = Object.keys(refMsg.raw || {}).join(",");
    this._log(
      `inbound_ref_msg ids=[${(refMsg.ids || []).join(",")}] titleLen=${(refMsg.title || "").length} textLen=${(refMsg.text || "").length} keys=[${rawKeys}]`,
    );

    const bots = await this.listAllBots({ refresh: false });
    const history = Array.isArray(this.state.sentWechatMsgs) ? this.state.sentWechatMsgs : [];
    const quotedText = refMsg.combinedText || "";
    const quotedNorm = quotedText.replace(/\s+/g, " ").trim();
    const quotedBodyNorm = stripQuotedBotHeader(quotedText).replace(/\s+/g, " ").trim();
    const quotedSnippet = (stripQuotedBotHeader(quotedText) || quotedText).slice(0, 600);

    let matchedRecord = null;
    let matchSource = null;

    // 1. Exact ID lookup (newest first)
    if (refMsg.ids?.length) {
      for (let i = history.length - 1; i >= 0; i--) {
        const rec = history[i];
        if (rec?.msgIds?.some((id) => refMsg.ids.includes(id))) {
          matchedRecord = rec;
          matchSource = "msg_id";
          break;
        }
      }
    }

    // 2. Preview text lookup (newest first) when ID didn't match or iLink returned no svr_id on send
    if (!matchedRecord && quotedNorm.length >= 6) {
      const needleFull = quotedNorm.slice(0, 60);
      const needleBody = quotedBodyNorm.slice(0, 60);
      for (let i = history.length - 1; i >= 0; i--) {
        const rec = history[i];
        if (!rec) continue;
        const pFull = rec.preview || "";
        const pBody = rec.bodyPreview || "";
        if (
          (pFull.length >= 6 && (pFull.startsWith(needleFull) || needleFull.startsWith(pFull.slice(0, 40)))) ||
          (needleBody.length >= 6 &&
            pBody.length >= 6 &&
            (pBody.startsWith(needleBody) || needleBody.startsWith(pBody.slice(0, 40))))
        ) {
          matchedRecord = rec;
          matchSource = "preview";
          break;
        }
      }
    }

    const promptShortIndex =
      matchedRecord?.promptShortIndex ?? parseQuotedPromptIndex(quotedText);

    if (matchedRecord) {
      const bot =
        (matchedRecord.botKey && bots.find((b) => b.key === matchedRecord.botKey)) ||
        (matchedRecord.botName && this._matchBotFromQuery(bots, matchedRecord.botName)) ||
        null;
      const resolvedSnippet = quotedSnippet || matchedRecord.bodyPreview || matchedRecord.preview || "";
      return {
        bot,
        sessionId: matchedRecord.sessionId || null,
        isHome: matchedRecord.isHome !== false,
        promptShortIndex,
        quotedSnippet: resolvedSnippet,
        matchSource,
      };
    }

    // 3. Fallback: parse Bot badge header from quoted text (`> **🔧 OpsBot**` / `【OpsBot】`)
    const headerBotName = parseQuotedBotHeader(quotedText);
    if (headerBotName) {
      const bot = this._matchBotFromQuery(bots, headerBotName);
      if (bot) {
        return {
          bot,
          sessionId: null,
          isHome: true,
          promptShortIndex,
          quotedSnippet,
          matchSource: "header",
        };
      }
    }

    if (promptShortIndex != null) {
      return {
        bot: null,
        sessionId: null,
        isHome: true,
        promptShortIndex,
        quotedSnippet,
        matchSource: "prompt_index",
      };
    }

    return {
      bot: null,
      sessionId: null,
      isHome: true,
      promptShortIndex: null,
      quotedSnippet,
      matchSource: "unattributed",
    };
  }

  _getPendingBind(sender, now = Date.now()) {
    const entry = this._pendingBinds.get(sender);
    if (!entry) return null;
    if (now > entry.expiresAt) {
      this._pendingBinds.delete(sender);
      return null;
    }
    return entry;
  }

  _getPendingBotSwitch(sender, now = Date.now()) {
    const entry = this._pendingBotSwitch.get(sender);
    if (!entry) return null;
    if (now > entry.expiresAt) {
      this._pendingBotSwitch.delete(sender);
      return null;
    }
    return entry;
  }

  /**
   * Decide whether to show the `> **⚡ Alpha**` header badge on an outbound Bot message.
   * Suppresses repeated headers when the same Bot + session speaks consecutively within `botBadgeRepeatGapMs`,
   * while always showing on speaker switch, session switch (/new <-> Home), temp-quote/out-of-band replies,
   * or after a silence gap (>= 10 min by default).
   */
  _shouldShowBotHeader({ botKey, botName, sessionId, isHome = true, isActiveBot = true, isTempQuote = false, now = Date.now() } = {}) {
    if (!botName) return false;
    if (isTempQuote || !isActiveBot) return true;
    const last = this.state.lastPushedSpeaker;
    if (!last || typeof last !== "object") return true;
    if (botKey && last.botKey && last.botKey !== botKey) return true;
    if (!botKey && last.botName !== botName) return true;
    if (sessionId && last.sessionId && last.sessionId !== sessionId) return true;
    if (Boolean(last.isHome) !== Boolean(isHome)) return true;
    const gapMs = Number(this._loadSettings().botBadgeRepeatGapMs ?? DEFAULTS.botBadgeRepeatGapMs ?? 600_000);
    if (gapMs > 0 && now - Number(last.at || 0) >= gapMs) return true;
    return false;
  }

  _touchLastPushedSpeaker({ botKey = null, botName = null, sessionId = null, isHome = true, now = Date.now() } = {}) {
    if (!botName && !botKey) return;
    this.state.lastPushedSpeaker = { botKey, botName, sessionId, isHome: Boolean(isHome), at: now };
    this._saveState(this.state);
  }

  /**
   * Format an outbound Bot reply with a lightweight Markdown icon blockquote header
   * (e.g. `> **⚡ Alpha**`, `> **🔧 OpsBot** · 新会话`, `> **🔧 OpsBot** · 临时回复`),
   * omitted automatically on consecutive messages from the same Bot + session.
   */
  _formatBotText(
    text,
    { botKey = null, botName, sessionId = null, isHome = true, isActiveBot = true, isTempQuote = false, forceHeader = false } = {},
  ) {
    if (!text) return "";
    if (!botName) return text;
    if (
      !forceHeader &&
      !this._shouldShowBotHeader({ botKey, botName, sessionId, isHome, isActiveBot, isTempQuote })
    ) {
      return text;
    }
    const icon = this._botIcon(botName);
    const tags = [];
    if (isHome === false) tags.push("`新会话`");
    if (isTempQuote || !isActiveBot) tags.push("`临时回复`");
    const suffix = tags.length ? ` · ${tags.join(" · ")}` : "";
    const badge = `> **${icon} ${botName}**${suffix}`;
    if (text.startsWith(`> **${icon} ${botName}**`)) return text;
    return `${badge}\n\n${text}`;
  }

  _resolveBotOrca(botKey) {
    if (!botKey || botKey.startsWith("local:")) return this.ensureOrca();
    const idx = botKey.indexOf(":");
    if (idx <= 0) return this.ensureOrca();
    const envName = botKey.slice(0, idx);
    const rt = this._remoteRuntimes.get(envName);
    return rt?.orca || this.ensureOrca();
  }

  _getBotRouteSessionId(bot) {
    if (!bot) return this.state.activeRouteSessionId || null;
    if (!this.state.activeRouteSessionByBot) this.state.activeRouteSessionByBot = {};
    if (Object.prototype.hasOwnProperty.call(this.state.activeRouteSessionByBot, bot.key)) {
      return this.state.activeRouteSessionByBot[bot.key] || null;
    }
    if (bot.isPrimary) {
      return this.state.activeRouteSessionId || null;
    }
    return null;
  }

  _setBotRouteSessionId(bot, sessionId) {
    if (!this.state.activeRouteSessionByBot) this.state.activeRouteSessionByBot = {};
    if (bot?.key) {
      this.state.activeRouteSessionByBot[bot.key] = sessionId || null;
    }
    const activeKey = this.state.activeBotKey;
    if (!activeKey ? bot?.isPrimary !== false : bot?.key === activeKey) {
      this.state.activeRouteSessionId = sessionId || null;
    }
  }

  async _fetchLocalBots({ refresh = false } = {}) {
    const orca = this.ensureOrca();
    const primaryName = this.settings.botName || null;
    if (!refresh && Array.isArray(this._localBotsCache) && this._localBotsCache.length > 0) {
      return this._localBotsCache;
    }
    let rawBots = [];
    if (typeof orca.listBots === "function") {
      try {
        const listed = await orca.listBots();
        if (Array.isArray(listed) && listed.length > 0) {
          rawBots = listed;
        }
      } catch {
        /* fallback to resolveHomeChat */
      }
    }
    if (!rawBots.length) {
      try {
        const home = await orca.resolveHomeChat({ refresh });
        if (home) {
          rawBots = [
            {
              id: home.botId,
              name: home.name || primaryName,
              agent: home.agent,
              chatSessionId: home.chatSessionId,
              paused: home.paused,
            },
          ];
        }
      } catch {
        return this._localBotsCache || [];
      }
    }
    const mapped = rawBots
      .filter((b) => b && (b.id || b.botId) && b.name)
      .map((b) => {
        const botId = b.id || b.botId;
        return {
          key: `local:${botId}`,
          botId,
          name: b.name,
          agent: b.agent || null,
          chatSessionId: b.chatSessionId || b.homeSessionId || null,
          paused: !!b.paused,
          envName: "local",
          isLocal: true,
          isPrimary: false,
          online: true,
          orca,
        };
      });
    // Primary = configured botName match, else first online non-paused bot, else first bot
    const primary =
      (primaryName ? mapped.find((b) => b.name === primaryName) : null) ||
      mapped.find((b) => !b.paused) ||
      mapped[0];
    if (primary) primary.isPrimary = true;
    if (mapped.length) {
      this._localBotsCache = mapped;
    }
    return mapped;
  }

  /**
   * List all bots across local Orca runtime and connected paired remote Orca runtimes,
   * ordered deterministically: primary local bot (#1), other local bots, remote bots by env + name.
   */
  async listAllBots({ refresh = false } = {}) {
    const localBots = await this._fetchLocalBots({ refresh });
    const remoteBots = [];

    for (const rt of this._remoteRuntimes.values()) {
      const wsStatus = rt.ws?.status ? rt.ws.status() : { connected: Boolean(rt.online) };
      const online = Boolean(wsStatus.connected);
      if (refresh && online && typeof rt.orca?.listBots === "function") {
        try {
          const fresh = await rt.orca.listBots();
          if (Array.isArray(fresh)) {
            rt.bots = fresh;
          }
        } catch (err) {
          this._log(`remote_list_bots_failed env=${rt.env.name} err=${err.message}`, "warn");
        }
      }
      for (const b of rt.bots || []) {
        if (!b || !(b.id || b.botId) || !b.name) continue;
        const botId = b.id || b.botId;
        remoteBots.push({
          key: `${rt.env.name}:${botId}`,
          botId,
          name: b.name,
          agent: b.agent || null,
          chatSessionId: b.chatSessionId || b.homeSessionId || null,
          paused: !!b.paused,
          envName: rt.env.name,
          isLocal: false,
          isPrimary: false,
          online,
          orca: rt.orca,
        });
      }
    }

    localBots.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    remoteBots.sort((a, b) => {
      const envCmp = a.envName.localeCompare(b.envName, "en");
      if (envCmp !== 0) return envCmp;
      return a.name.localeCompare(b.name, "zh-CN");
    });

    const seen = new Set();
    const all = [];
    for (const bot of [...localBots, ...remoteBots]) {
      if (seen.has(bot.key)) continue;
      seen.add(bot.key);
      all.push({ ...bot, index: all.length + 1 });
    }
    return all;
  }

  async getPrimaryBot({ refresh = false } = {}) {
    const localBots = await this._fetchLocalBots({ refresh });
    return localBots.find((b) => b.isPrimary) || localBots[0] || null;
  }

  /**
   * Resolve currently active bot (respecting `state.activeBotKey`; defaults to primary local bot).
   * Returns `{ missing: true, key }` if user switched to a remote bot whose host hasn't connected yet.
   */
  async getActiveBot({ refresh = false } = {}) {
    const bots = await this.listAllBots({ refresh });
    const wanted = this.state.activeBotKey;
    if (!wanted) {
      return bots.find((b) => b.isPrimary) || bots[0] || null;
    }
    const found = bots.find((b) => b.key === wanted);
    if (found) return found;
    if (!refresh) {
      const refreshed = await this.listAllBots({ refresh: true });
      const retry = refreshed.find((b) => b.key === wanted);
      if (retry) return retry;
    }
    return { missing: true, key: wanted };
  }

  _matchBotFromQuery(bots, query) {
    const q = String(query ?? "").trim();
    if (!q) return null;
    if (/^[1-9]\d*$/.test(q)) {
      const idx = Number(q);
      return bots[idx - 1] || null;
    }
    const low = q.toLowerCase();
    const exactKey = bots.find((b) => b.key.toLowerCase() === low || b.botId.toLowerCase() === low);
    if (exactKey) return exactKey;
    const exactName = bots.find((b) => b.name.toLowerCase() === low);
    if (exactName) return exactName;
    const prefix = bots.filter((b) => b.name.toLowerCase().startsWith(low));
    if (prefix.length === 1) return prefix[0];
    const sub = bots.filter((b) => b.name.toLowerCase().includes(low));
    if (sub.length === 1) return sub[0];
    return null;
  }

  _matchBotByIcon(text) {
    const cleaned = String(text ?? "")
      .replace(/\uFE0F/g, "")
      .trim();
    if (!cleaned || cleaned.length > 16 || /\s/.test(cleaned)) return null;
    const low = cleaned.toLowerCase();
    // Map WeChat built-in emoji wire codes (`/:li`, `[闪电]`, etc.) to their Unicode icon counterparts
    const WECHAT_ICON_ALIASES = {
      "⚡": ["/:li", "[闪电]"],
      "🔧": ["[扳手]"],
      "📋": ["[便签]"],
      "🚀": ["[火箭]"],
    };
    const icons = this._loadSettings().botIcons || DEFAULTS.botIcons || {};
    for (const [botName, icon] of Object.entries(icons)) {
      const normIcon = String(icon ?? "")
        .replace(/\uFE0F/g, "")
        .trim();
      if (!normIcon) continue;
      if (cleaned === normIcon || low === normIcon.toLowerCase()) {
        return botName;
      }
      const aliases = WECHAT_ICON_ALIASES[normIcon] || [];
      if (aliases.includes(low)) {
        return botName;
      }
    }
    return null;
  }

  _botSwitchMenuText(bots, activeKey) {
    const bindings = this._loadSettings().stickerBindings || [];
    const iconByBot = new Map();
    for (const b of bindings) {
      if (typeof b.action === "string" && b.action.startsWith("bot:") && b.action !== "bot:next") {
        const targetName = b.action.slice(4).toLowerCase();
        const label = b.kind === "emoji" ? b.rawToken || b.token : `图#${(b.sha256 || "").slice(0, 4)}`;
        iconByBot.set(targetName, label);
      }
    }
    const maxIdx = bots.length;
    const iconExamples = bots
      .map((b) => this._botIcon(b.name))
      .filter((ic, idx, arr) => ic && ic !== "🤖" && arr.indexOf(ic) === idx)
      .slice(0, 6)
      .map((ic) => `\`${ic}\``)
      .join(" ");
    const lines = [
      "### 🤖 可用 Bot 列表",
      "",
      "| 键 | Bot | 主机 |",
      "| --- | --- | --- |",
    ];
    for (const bot of bots) {
      const idxTag = keycapEmojiForIndex(bot.index);
      const isCur = bot.key === activeKey;
      const dot = bot.online ? "🟢" : "🔴";
      const hostTag = bot.isLocal ? `${dot} local` : `${dot} ${mdCell(bot.envName)}`;
      const customIcon = iconByBot.get(bot.name.toLowerCase());
      const customTag = customIcon ? ` (${mdCell(customIcon)})` : "";
      const curTag = isCur ? " ✅" : "";
      lines.push(`| ${idxTag} | ${this._botIcon(bot.name)} **${mdCell(bot.name)}**${customTag}${curTag} | ${hostTag} |`);
    }
    lines.push("");
    lines.push(
      `> 单图标直切：发 ${iconExamples || "`1️⃣`~`4️⃣`"} 或 \`1️⃣\`~\`${keycapEmojiForIndex(Math.min(maxIdx, 9))}\` / \`🔄\` 轮换`,
    );
    lines.push(`> 也可直接回数字 \`1\`~\`${maxIdx}\`（\`0\` 取消） · 长按引用历史消息可临时直达该 Bot`);
    lines.push("> 发 `🏷️` 选 `10` 可为任意 Bot 绑定自定义小表情 / 图片");
    return lines.join("\n");
  }

  async _bootstrapBotSessionSilently(bot, sessionId, { isHome = true } = {}) {
    if (!bot?.orca || !sessionId) return;
    const cur = this._getSessionCursor(sessionId, { isHome: isHome && bot.isPrimary });
    if (cur.bootstrapped) return;
    try {
      const page = await bot.orca.historyTailFor(sessionId, { limit: 20 });
      const items = page?.items || [];
      const maxSeq = items.reduce((m, it) => Math.max(m, Number(it.sequence || 0)), 0);
      cur.lastHistorySeq = maxSeq;
      cur.lastHistoryEpoch = page?.epoch ?? null;
      cur.bootstrapped = true;
      cur.lastBackgroundSeq = maxSeq;
      this._saveState(this.state);
    } catch (err) {
      this._log(`bootstrap_bot_cursor_failed bot=${bot.name} err=${err.message}`, "warn");
    }
  }

  async handleBotCommand(arg, sender) {
    const trimmed = String(arg ?? "").trim();
    const low = trimmed.toLowerCase();
    const ttl = Number(this._loadSettings().bindWizardTtlMs || 120_000);

    if (low === "0" || low === "cancel" || low === "abort" || low === "取消") {
      const had = this._pendingBotSwitch.delete(sender);
      await this.pushToOwner(had ? "已取消切 Bot。" : "当前没有进行中的切 Bot 选择。").catch(() => {});
      return;
    }

    const bots = await this.listAllBots({ refresh: true });
    if (!bots.length) {
      await this.pushToOwner("未发现任何可用 Bot，请检查 Orca Runtime 状态。").catch(() => {});
      return;
    }

    const primary = bots.find((b) => b.isPrimary) || bots[0];
    const currentKey = this.state.activeBotKey || primary.key;

    if (!trimmed) {
      this._pendingBotSwitch.set(sender, { bots, expiresAt: Date.now() + ttl });
      await this.pushToOwner(this._botSwitchMenuText(bots, currentKey)).catch(() => {});
      return;
    }

    let target = null;
    if (low === "next" || low === "轮换") {
      const onlineBots = bots.filter((b) => b.online && !b.paused);
      if (onlineBots.length <= 1) {
        const only = onlineBots[0] || primary;
        await this.pushToOwner(`当前只有 1 个在线 Bot（【${only.name}】），无需切换。`).catch(() => {});
        return;
      }
      const curIdx = onlineBots.findIndex((b) => b.key === currentKey);
      target = onlineBots[(curIdx + 1 + onlineBots.length) % onlineBots.length];
    } else {
      target = this._matchBotFromQuery(bots, trimmed);
    }

    if (!target) {
      const avail = bots.map((b) => `${b.index}.${b.name}`).join(" / ");
      await this.pushToOwner(`未找到 Bot「${trimmed}」。可用: ${avail}`).catch(() => {});
      return;
    }

    if (!target.online) {
      await this.pushToOwner(
        [
          `### ⚠️ 目标 Bot 当前离线`,
          `**${this._botDisplay(target.name)}** (\`${target.envName}\`) 暂未连上，无法切换。`,
          "> 请检查远端主机是否在线，或发 `🤖` 选择其他 Bot",
        ].join("\n"),
      ).catch(() => {});
      return;
    }

    this._pendingBotSwitch.delete(sender);
    const routeId = this._getBotRouteSessionId(target);
    const sessionLabel = routeId ? `/new 独立会话 (${routeId.slice(0, 8)}…)` : "Home Chat";

    const switchMeta = {
      botKey: target.key,
      botName: target.name,
      envName: target.envName,
      sessionId: routeId || target.chatSessionId || null,
      isHome: !routeId,
    };

    if (target.key === currentKey && this.state.activeBotKey === (target.isPrimary ? null : target.key)) {
      const alreadyText = `当前已经是 **${this._botDisplay(target.name)}**（\`${target.envName}\` · \`${sessionLabel}\`）。`;
      this._recordSentWechatMsg(alreadyText, switchMeta);
      await this.pushToOwner(alreadyText, { meta: switchMeta }).catch(() => {});
      return;
    }

    this.state.activeBotKey = target.isPrimary ? null : target.key;
    this.state.activeRouteSessionId = routeId;
    this._saveState(this.state);

    // Bootstrap target bot's session cursor silently so switching never replays old messages
    if (target.chatSessionId) {
      await this._bootstrapBotSessionSilently(target, target.chatSessionId, { isHome: true });
    }
    if (routeId && routeId !== target.chatSessionId) {
      await this._bootstrapBotSessionSilently(target, routeId, { isHome: false });
    }

    this._log(`bot_switched to=${target.name} env=${target.envName} key=${target.key}`);
    const backHint = target.isPrimary ? "" : `\n> 发 \`1️⃣\` 可随时一键切回 **${this._botDisplay(primary.name)}**`;
    const switchText = `### ${this._botIcon(target.name)} 已切换至【${target.name}】\n> 主机：\`${target.envName}\` · 会话：\`${sessionLabel}\`${backHint}`;
    this._recordSentWechatMsg(switchText, switchMeta);
    await this.pushToOwner(switchText, { meta: switchMeta }).catch(() => {});
  }

  _bindWizardMenuText() {
    const lines = [
      "### 🏷️ 绑定自定义表情 / 图片",
      `请选择要绑定的动作（2 分钟内回复数字 \`1~${BIND_ACTION_LIST.length}\`，回复 \`0\` 取消）：`,
      "",
      "| 编号 | 动作 | 说明 |",
      "| --- | --- | --- |",
    ];
    BIND_ACTION_LIST.forEach((act, i) => {
      lines.push(`| \`${i + 1}\` | \`${mdCell(act)}\` | ${mdCell(BIND_ACTION_DESCRIPTIONS[act] || act)} |`);
    });
    lines.push("| `0` | `取消` | 退出绑定向导 |");
    return lines.join("\n");
  }

  _bindBotPickerMenuText(bots) {
    const lines = [
      "### 🤖 选择要绑定的目标 Bot",
      "请选择要绑定的目标 Bot（2 分钟内回复数字，回复 `0` 取消）：",
      "",
      "| 编号 | 目标 | 说明 |",
      "| --- | --- | --- |",
    ];
    bots.forEach((bot, i) => {
      const hostTag = bot.isLocal ? "local" : bot.envName;
      lines.push(`| \`${i + 1}\` | ${this._botIcon(bot.name)} **${mdCell(bot.name)}** (\`${mdCell(hostTag)}\`) | 一键直切 |`);
    });
    lines.push(`| \`${bots.length + 1}\` | \`bot:next\` | 轮换切换下一个 Bot |`);
    lines.push(`| \`${bots.length + 2}\` | \`bot\` | 呼出切 Bot 菜单 |`);
    lines.push("| `0` | `取消` | 退出绑定向导 |");
    return lines.join("\n");
  }

  async _enterBindBotPicker(sender) {
    const ttl = Number(this._loadSettings().bindWizardTtlMs || 120_000);
    const bots = await this.listAllBots({ refresh: true });
    this._pendingBinds.set(sender, {
      step: "choose_bot",
      action: null,
      bots,
      expiresAt: Date.now() + ttl,
    });
    await this.pushToOwner(this._bindBotPickerMenuText(bots)).catch(() => {});
  }

  async _bindImageBuffer(sender, action, buf) {
    const fp = computeImageFingerprint(buf);
    const s = this._loadSettings();
    const list = Array.isArray(s.stickerBindings) ? [...s.stickerBindings] : [];
    const filtered = list.filter((b) => b.action !== action && b.sha256 !== fp.sha256);
    const entry = {
      kind: "image",
      action,
      sha256: fp.sha256,
      dhash: fp.dhash,
      format: fp.format,
      bytes: fp.bytes,
      createdAt: new Date().toISOString(),
    };
    filtered.push(entry);
    s.stickerBindings = filtered;
    this._saveSettings(s);
    this._pendingBinds.delete(sender);
    this._log(`sticker_bound kind=image action=${action} sha=${fp.sha256.slice(0, 8)} dhash=${fp.dhash || "none"}`);
    await this.pushToOwner(
      [
        `✅ **已绑定图片表情到 [${action}]**（${describeBindAction(action)}）`,
        `> 指纹：\`sha256=${fp.sha256.slice(0, 10)}\` · \`dhash=${fp.dhash || "不可用"}\``,
        `> 发送 \`/unbind ${action}\` 可解除绑定`,
      ].join("\n"),
    ).catch(() => {});
  }

  async _bindEmojiToken(sender, action, parsed) {
    const s = this._loadSettings();
    const list = Array.isArray(s.stickerBindings) ? [...s.stickerBindings] : [];
    const filtered = list.filter(
      (b) => b.action !== action && !(b.kind === "emoji" && b.token === parsed.token),
    );
    const entry = {
      kind: "emoji",
      action,
      token: parsed.token,
      rawToken: parsed.raw,
      emojiKind: parsed.kind,
      createdAt: new Date().toISOString(),
    };
    filtered.push(entry);
    s.stickerBindings = filtered;
    this._saveSettings(s);
    this._pendingBinds.delete(sender);
    this._log(`sticker_bound kind=emoji action=${action} token=${parsed.raw}`);
    await this.pushToOwner(
      [
        `✅ **已绑定表情「${parsed.raw}」到 [${action}]**（${describeBindAction(action)}）`,
        `> 之后单独发「${parsed.raw}」即可触发 · 发送 \`/unbind ${action}\` 可解除绑定`,
      ].join("\n"),
    ).catch(() => {});
  }

  async handleBindCommand(arg, sender) {
    const trimmed = String(arg ?? "").trim();
    const low = trimmed.toLowerCase();
    const ttl = Number(this._loadSettings().bindWizardTtlMs || 120_000);

    if (low === "cancel" || low === "abort" || low === "0" || low === "取消") {
      const had = this._pendingBinds.delete(sender);
      await this.pushToOwner(had ? "已取消表情包绑定向导。" : "当前没有进行中的绑定向导。").catch(() => {});
      return;
    }

    if (!trimmed) {
      this._pendingBinds.set(sender, {
        step: "choose_action",
        action: null,
        expiresAt: Date.now() + ttl,
      });
      await this.pushToOwner(this._bindWizardMenuText()).catch(() => {});
      return;
    }

    const action = normalizeBindAction(trimmed);
    if (!action) {
      await this.pushToOwner(
        `不支持的绑定动作: ${trimmed}\n支持: ${BIND_ACTION_LIST.join(", ")}, bot:<Bot名>（也可用 🏷️ 或 /bind 进入菜单选择）`,
      ).catch(() => {});
      return;
    }

    if (action === "bot") {
      await this._enterBindBotPicker(sender);
      return;
    }

    this._pendingBinds.set(sender, {
      step: "await_image",
      action,
      expiresAt: Date.now() + ttl,
    });
    await this.pushToOwner(
      [
        `### 🏷️ 等待绑定 · \`[${action}]\``,
        `请在 2 分钟内发送要绑定到 [${action}]（${describeBindAction(action)}）的普通图片或单个表情/Emoji`,
        "> 支持：相册普通图片 · 微信小表情（如 `[旺柴]`） · Unicode Emoji（如 `🔧`）",
        "> 发 `0` 或 `/bind cancel` 可随时取消",
      ].join("\n"),
    ).catch(() => {});
  }

  async handleBindsCommand() {
    const list = this._loadSettings().stickerBindings || [];
    if (!list.length) {
      await this.pushToOwner("当前尚未绑定任何自定义表情。发 `🏷️` 或 `/bind` 开始绑定。").catch(() => {});
      return;
    }
    const lines = [
      "### 🏷️ 已绑定的自定义表情动作",
      "",
      "| 动作 | 说明 | 触发器 |",
      "| --- | --- | --- |",
    ];
    for (const b of list) {
      const trigger =
        b.kind === "emoji"
          ? `\`${mdCell(b.rawToken || b.token)}\``
          : `图片 \`${(b.sha256 || "").slice(0, 8)}\``;
      lines.push(`| \`${mdCell(b.action)}\` | ${mdCell(describeBindAction(b.action))} | ${trigger} |`);
    }
    lines.push("");
    lines.push("> 发送 `/unbind <动作>` 或 `/unbind all` 可解除绑定");
    await this.pushToOwner(lines.join("\n")).catch(() => {});
  }

  async handleUnbindCommand(arg) {
    const trimmed = String(arg ?? "").trim();
    if (!trimmed) {
      await this.pushToOwner("用法: /unbind <动作|all>，例如 /unbind allow、/unbind bot:OpsBot 或 /unbind all").catch(() => {});
      return;
    }
    const s = this._loadSettings();
    const list = Array.isArray(s.stickerBindings) ? s.stickerBindings : [];
    if (trimmed.toLowerCase() === "all") {
      const count = list.length;
      s.stickerBindings = [];
      this._saveSettings(s);
      await this.pushToOwner(`已清空全部自定义表情绑定（共 ${count} 条）。`).catch(() => {});
      return;
    }
    const action = normalizeBindAction(trimmed) || trimmed.toLowerCase();
    const next = list.filter((b) => b.action !== action && b.action.toLowerCase() !== action.toLowerCase());
    if (next.length === list.length) {
      await this.pushToOwner(`未找到动作 [${action}] 的绑定。`).catch(() => {});
      return;
    }
    s.stickerBindings = next;
    this._saveSettings(s);
    await this.pushToOwner(`已解除 [${action}] 的表情包绑定。`).catch(() => {});
  }

  async handleCancelCommand(sender = null) {
    const droppedCoalesce = sender ? this._cancelPendingCoalesce(sender) : 0;
    const activeBot = await this.getActiveBot({ refresh: true });
    if (!activeBot || activeBot.missing) {
      if (droppedCoalesce > 0) {
        await this.pushToOwner(`🛑 已取消 ${droppedCoalesce} 条待合并发送的缓冲消息。`).catch(() => {});
        return;
      }
      await this.pushToOwner("当前目标 Bot 暂未在线，无法中断回合。发 1️⃣ 可切回本地 Bot。").catch(() => {});
      return;
    }
    const orca = activeBot.orca;
    const routeId = this._getBotRouteSessionId(activeBot);
    const sessionId = routeId || activeBot.chatSessionId;
    const droppedQueued = this._cancelQueuedMessages(sessionId);
    const dropped = droppedCoalesce + droppedQueued;
    const hasInFlight =
      [...this._inFlightTurns.values()].some((t) => t.sessionId === sessionId) ||
      this._sessionWorking.get(sessionId) === true;
    let res = { ok: false, refusal: { message: "idle" } };
    if (dropped === 0 || hasInFlight) {
      res = await orca.cancelSession(sessionId);
    }
    this._sessionWorking.set(sessionId, false);
    for (const [opId, turn] of [...this._inFlightTurns.entries()]) {
      if (turn.sessionId === sessionId) {
        this._finishTurn(opId, turn);
      }
    }
    if (!res.ok) {
      if (dropped > 0) {
        await this.pushToOwner(`🛑 已取消 ${dropped} 条尚未发出的缓冲/排队消息（未送达 **${this._botDisplay(activeBot.name)}**）。`).catch(() => {});
        return;
      }
      await this.pushToOwner(`中断请求未执行: ${res.refusal?.message || "unknown"}`).catch(() => {});
      return;
    }
    this._log(`session_cancelled bot=${activeBot.name} session=${sessionId.slice(0, 8)} droppedBuffered=${dropped}`);
    const dropSuffix = dropped > 0 ? `，并丢弃 ${dropped} 条未发出的缓冲/排队消息` : "";
    await this.pushToOwner(
      `🛑 已中断 **${this._botDisplay(activeBot.name)}** 当前回合（\`${sessionId === activeBot.chatSessionId ? "Home Chat" : sessionId.slice(0, 8) + "…"}\`）${dropSuffix}`,
    ).catch(() => {});
  }

  async handleStatusCommand() {
    const bots = await this.listAllBots({ refresh: false });
    const activeBot = await this.getActiveBot({ refresh: false });
    const isMissing = !activeBot || activeBot.missing;
    const routeId = isMissing ? this.state.activeRouteSessionId : this._getBotRouteSessionId(activeBot);
    const homeId = isMissing ? null : activeBot.chatSessionId;
    const routeText = routeId
      ? `/new 独立会话 (\`${routeId.slice(0, 8)}…\`)`
      : `Home Chat (\`${homeId ? homeId.slice(0, 8) + "…" : "未知"}\`)`;

    const botText = isMissing
      ? `未知/离线 (\`${mdCell(activeBot?.key || "-")}\`)`
      : `${this._botIcon(activeBot.name)} **${mdCell(activeBot.name)}** (\`${mdCell(activeBot.envName)}\` · 共 ${bots.length} 个)`;

    const muted = isMuted(this.state);
    const muteRemainMin = muted ? Math.max(1, Math.ceil((Number(this.state.mutedUntil || 0) - Date.now()) / 60_000)) : 0;
    const muteText = muted
      ? muteRemainMin > 60 * 24 * 30
        ? "已静音（直到 `/unmute`）"
        : `已静音（剩余约 ${muteRemainMin} 分钟）`
      : "未静音";

    const wsSt = this.orcaWs ? this.orcaWs.status() : { mode: "disabled", subscribed: false };
    const wsParts = [`\`local\`: ${wsSt.subscribed ? "已订阅" : `${wsSt.mode}`}`];
    for (const [envName, rt] of this._remoteRuntimes.entries()) {
      const rst = rt.ws?.status ? rt.ws.status() : { connected: false, subscribed: false };
      wsParts.push(`\`${mdCell(envName)}\`: ${rst.subscribed ? "已订阅" : rst.connected ? "已连接" : "离线"}`);
    }
    const wsText = wsParts.join(" · ");
    const bindings = this._loadSettings().stickerBindings || [];
    const bindText = bindings.length
      ? bindings
          .map((b) =>
            b.kind === "emoji"
              ? `${mdCell(b.action)}(${mdCell(b.rawToken || b.token)})`
              : `${mdCell(b.action)}#${(b.sha256 || "").slice(0, 6)}`,
          )
          .join("、")
      : "无";

    const coalesce = this._inboundCoalesceConfig();
    const queueEnabled = this._isQueueWhenBusyEnabled();
    const queuedCount = [...this._queuedMessages.values()].reduce((sum, q) => sum + (q.entries?.length || 0), 0);
    const coalesceText = [
      coalesce.windowMs > 0
        ? `防抖 ${(coalesce.windowMs / 1000).toFixed(coalesce.windowMs % 1000 === 0 ? 0 : 1)}s（上限 ${(coalesce.maxMs / 1000).toFixed(coalesce.maxMs % 1000 === 0 ? 0 : 1)}s）`
        : "防抖关闭",
      queueEnabled ? `忙时排队（当前 \`${queuedCount}\` 条 · \`⏩\` 插队）` : "直接并发",
    ].join(" · ");

    const maxKeycap = keycapEmojiForIndex(Math.min(Math.max(bots.length, 1), 9));
    await this.pushToOwner(
      [
        "### 📊 Bridge 状态摘要",
        "",
        "| 项目 | 状态 |",
        "| --- | --- |",
        `| **当前 Bot** | ${botText} |`,
        `| **当前会话** | ${routeText} |`,
        `| **静音状态** | ${muteText} |`,
        `| **发送策略** | ${coalesceText} |`,
        `| **WS 订阅** | ${wsText} |`,
        `| **待审批/提问** | \`${this._pendingPrompts.size}\` 条 |`,
        `| **自定义绑定** | ${bindText} |`,
        "",
        `> 快捷切 Bot：发 \`1️⃣\`~\`${maxKeycap}\` 直切 · \`🔄\` 轮换 · \`🤖\` 菜单 · \`🏷️\` 绑定`,
      ].join("\n"),
    ).catch(() => {});
  }

  async _dispatchBoundAction(act, sender, ctx = {}) {
    if (act === "bot") {
      await this.handleCommand({ cmd: "bot", arg: "" }, sender, ctx);
      return;
    }
    if (act === "bot:next") {
      await this.handleCommand({ cmd: "bot", arg: "next" }, sender, ctx);
      return;
    }
    if (typeof act === "string" && act.startsWith("bot:")) {
      await this.handleCommand({ cmd: "bot", arg: act.slice(4) }, sender, ctx);
      return;
    }
    await this.handleCommand({ cmd: act, arg: "" }, sender, ctx);
  }

  /** Handle inbound WeChat text/media → Orca. */
  async handleInboundMessage(msg) {
    const sender = msg.from_user_id;
    const ctx = msg.context_token;
    if (ctx) this.setContextToken(sender, ctx);

    if (!this.isAllowed(sender)) {
      audit("whitelist_reject", { sender });
      this._log(`whitelist_reject sender=${sender}`, "warn");
      return;
    }

    const { text, mediaItems, voiceItems, otherItems, refMsg, hasVoiceText } = extractInboundItems(msg);
    const isVoiceMsg = voiceItems.length > 0;
    if (isVoiceMsg) {
      const vKeys = Object.keys(voiceItems[0]?.voice_item || {}).join(",");
      this._log(`inbound_voice hasText=${hasVoiceText} textLen=${text.length} voiceKeys=[${vKeys}]`);
    }
    const explicitCmd = parseCommand(text);
    const quoteRoute = refMsg ? await this._resolveQuoteRouting(refMsg) : null;

    // 0. Always let `/bind cancel|abort|0` exit an active wizard immediately
    if (explicitCmd?.cmd === "bind" && ["cancel", "abort", "0", "取消"].includes(explicitCmd.arg.toLowerCase())) {
      await this.handleBindCommand(explicitCmd.arg, sender);
      return;
    }

    // 1. Active /bind interactive wizard (2-minute TTL)
    const pendingBind = this._getPendingBind(sender);
    if (pendingBind && !explicitCmd) {
      if (pendingBind.step === "choose_action") {
        if (text) {
          const trimmed = text.trim();
          const low = trimmed.toLowerCase();
          if (low === "0" || low === "cancel" || low === "abort" || low === "取消") {
            this._pendingBinds.delete(sender);
            await this.pushToOwner("已取消表情包绑定向导。").catch(() => {});
            return;
          }
          const action = normalizeBindAction(trimmed);
          if (!action) {
            await this.pushToOwner(
              `无效选择，请回复数字 1~${BIND_ACTION_LIST.length} 选择目标动作，或回复 0 取消。`,
            ).catch(() => {});
            return;
          }
          if (action === "bot") {
            await this._enterBindBotPicker(sender);
            return;
          }
          const ttl = Number(this._loadSettings().bindWizardTtlMs || 120_000);
          this._pendingBinds.set(sender, { step: "await_image", action, expiresAt: Date.now() + ttl });
          await this.pushToOwner(
            [
              `### 🏷️ 等待绑定 · \`[${action}]\``,
              `请在 2 分钟内发送要绑定到 [${action}]（${describeBindAction(action)}）的普通图片或单个表情/Emoji`,
              "> 发 `0` 或 `/bind cancel` 可随时取消",
            ].join("\n"),
          ).catch(() => {});
          return;
        }
        await this.pushToOwner(
          `请先回复数字 1~${BIND_ACTION_LIST.length} 选择要绑定的动作，再发送图片或表情；回复 0 取消。`,
        ).catch(() => {});
        return;
      }

      if (pendingBind.step === "choose_bot") {
        if (text) {
          const trimmed = text.trim();
          const low = trimmed.toLowerCase();
          if (low === "0" || low === "cancel" || low === "abort" || low === "取消") {
            this._pendingBinds.delete(sender);
            await this.pushToOwner("已取消表情包绑定向导。").catch(() => {});
            return;
          }
          const bots = Array.isArray(pendingBind.bots) ? pendingBind.bots : [];
          let chosenAction = null;
          if (/^[1-9]\d*$/.test(trimmed)) {
            const n = Number(trimmed);
            if (n >= 1 && n <= bots.length) {
              chosenAction = `bot:${bots[n - 1].name}`;
            } else if (n === bots.length + 1) {
              chosenAction = "bot:next";
            } else if (n === bots.length + 2) {
              chosenAction = "bot";
            }
          } else {
            const matchedBot = this._matchBotFromQuery(bots, trimmed);
            if (matchedBot) chosenAction = `bot:${matchedBot.name}`;
            else if (low === "next" || low === "bot:next") chosenAction = "bot:next";
            else if (low === "bot") chosenAction = "bot";
          }
          if (!chosenAction) {
            await this.pushToOwner(
              `无效选择，请回复数字 1~${bots.length + 2} 选择目标 Bot，或回复 0 取消。`,
            ).catch(() => {});
            return;
          }
          const ttl = Number(this._loadSettings().bindWizardTtlMs || 120_000);
          this._pendingBinds.set(sender, { step: "await_image", action: chosenAction, expiresAt: Date.now() + ttl });
          await this.pushToOwner(
            [
              `### 🏷️ 等待绑定 · \`[${chosenAction}]\``,
              `请在 2 分钟内发送要绑定到 [${chosenAction}]（${describeBindAction(chosenAction)}）的普通图片或单个表情/Emoji`,
              "> 发 `0` 或 `/bind cancel` 可随时取消",
            ].join("\n"),
          ).catch(() => {});
          return;
        }
        await this.pushToOwner("请先回复数字选择要绑定的目标 Bot，再发送图片或表情；回复 0 取消。").catch(() => {});
        return;
      }

      if (pendingBind.step === "await_image") {
        const rawItems = msg.item_list || [];
        const itemTypes = rawItems.map((it) => it?.type).join(",");
        const cpPreview = text ? [...text.slice(0, 8)].map((c) => c.codePointAt(0).toString(16)).join(",") : "";
        this._log(
          `bind_await_input action=${pendingBind.action} items=${rawItems.length} types=[${itemTypes}] textLen=${text.length} cp=[${cpPreview}]`,
        );

        const trimmed = text.trim();
        const low = trimmed.toLowerCase();
        if (low === "0" || low === "cancel" || low === "abort" || low === "取消") {
          this._pendingBinds.delete(sender);
          await this.pushToOwner("已取消表情包绑定向导。").catch(() => {});
          return;
        }
        const imageItem = mediaItems.find((it) => Number(it.type) === MessageItemType.IMAGE);
        if (imageItem) {
          try {
            const dl = await this._downloadImageBuffer({ item: imageItem, client: this.ensureWeixin() });
            if (dl?.buf) {
              await this._bindImageBuffer(sender, pendingBind.action, dl.buf);
              return;
            }
          } catch (err) {
            this._log(`bind_image_download_failed ${err}`, "error");
          }
          await this.pushToOwner("图片下载失败，请重试发送普通图片或单个表情/Emoji，或发 0 取消。").catch(() => {});
          return;
        }
        if (trimmed) {
          const parsedEmoji = parseBindableEmojiToken(trimmed);
          if (parsedEmoji?.rejected === "placeholder") {
            await this.pushToOwner(
              [
                `### ⚠️ 无法区分该收藏动画表情`,
                `微信对收藏里的动画表情只下发了通用占位符「${parsedEmoji.raw}」，无法区分不同表情包。`,
                `请改用以下任一方式绑定到 \`[${pendingBind.action}]\`：`,
                "1. 从相册/本地以**普通图片**发送该表情图；",
                "2. 直接发一个**微信自带小表情**（如 `[旺柴]`）或 **Unicode Emoji**（如 `🔥`）；",
                "> 发 `0` 或 `/bind cancel` 取消",
              ].join("\n"),
            ).catch(() => {});
            return;
          }
          if (parsedEmoji?.token) {
            await this._bindEmojiToken(sender, pendingBind.action, parsedEmoji);
            return;
          }
        }
        if (rawItems.length === 0 || (!text && otherItems.length > 0)) {
          await this.pushToOwner(
            [
              `### ⚠️ 未收到收藏表情包内容`,
              `微信 iLink 协议未下发该收藏表情包的内容（\`items=${rawItems.length}\` \`types=[${itemTypes || "empty"}]\`），无法直接绑定。`,
              `请改用以下任一方式绑定到 \`[${pendingBind.action}]\`：`,
              "1. 从相册/本地以**普通图片**发送该表情图；",
              "2. 直接发一个**微信自带小表情**或 **Unicode Emoji**；",
              "> 发 `0` 或 `/bind cancel` 取消",
            ].join("\n"),
          ).catch(() => {});
          return;
        }
        await this.pushToOwner(
          [
            `### 🏷️ 仍在等待绑定输入 · \`[${pendingBind.action}]\``,
            `正在等待发送要绑定到 [${pendingBind.action}] 的普通图片或单个表情/Emoji。`,
            "> 请直接发送图片/表情，或发 `0` / `/bind cancel` 取消",
          ].join("\n"),
        ).catch(() => {});
        return;
      }
    }

    // 1.5 Active quick Bot picker (only intercepts 0/cancel or valid 1..N; normal chat clears & passes through!)
    const pendingSwitch = this._getPendingBotSwitch(sender);
    if (pendingSwitch && !explicitCmd && text && mediaItems.length === 0) {
      const trimmed = text.trim();
      const low = trimmed.toLowerCase();
      if (low === "0" || low === "cancel" || low === "abort" || low === "取消") {
        this._pendingBotSwitch.delete(sender);
        await this.pushToOwner("已取消切 Bot。").catch(() => {});
        return;
      }
      if (/^[1-9]\d*$/.test(trimmed)) {
        const idx = Number(trimmed);
        if (idx >= 1 && idx <= (pendingSwitch.bots?.length || 0)) {
          const picked = pendingSwitch.bots[idx - 1];
          this._pendingBotSwitch.delete(sender);
          await this.flushPendingCoalesce(sender);
          await this.handleBotCommand(picked.key, sender);
          return;
        }
      }
      // User sent a normal message / emoji instead of picking a number: clear picker and continue normally
      this._pendingBotSwitch.delete(sender);
    }

    // 2. Explicit slash commands OR custom emoji bindings OR standalone functional emoji commands
    if (!explicitCmd && text && mediaItems.length === 0) {
      const curSettings = this._loadSettings();
      const emojiHit = matchEmojiBinding(curSettings.stickerBindings || [], text);
      if (emojiHit) {
        const act = emojiHit.binding.action;
        this._log(`emoji_binding_hit action=${act} token=${emojiHit.parsed.raw}`);
        if (act === "allow" || act === "deny") {
          const activePrompt = this.getLatestPendingPrompt();
          if (activePrompt) {
            await this.flushPendingCoalesce(sender);
            if (activePrompt.kind === "approval") {
              await this.executeApprovalResolution(activePrompt, { mode: act, selector: "" });
            } else if (activePrompt.kind === "question") {
              await this.executeQuestionResolution(activePrompt, act === "allow" ? "👍" : "👎");
            }
            return;
          }
          // No active prompt: do not swallow message — pass through to Bot normally
          this._log(`emoji_${act}_passthrough reason=no_pending_prompt`);
        } else {
          if (act !== "cancel" && act !== "rush") {
            await this.flushPendingCoalesce(sender);
          }
          await this._dispatchBoundAction(act, sender, { refMsg, quoteRoute });
          return;
        }
      }
    }

    const cmd = explicitCmd || parseFunctionalEmoji(text) || (this._matchesCustomRushIcon(text) ? { cmd: "rush", arg: "" } : null);
    if (cmd) {
      if (cmd.cmd !== "cancel" && cmd.cmd !== "rush") {
        await this.flushPendingCoalesce(sender);
      }
      if (cmd.cmd === "allow" || cmd.cmd === "deny" || cmd.cmd === "answer") {
        await this.handlePromptCommand(cmd);
      } else {
        await this.handleCommand(cmd, sender, { refMsg, quoteRoute });
      }
      return;
    }

    // 2.5 Built-in Bot icon direct 1-tap switch (e.g. ⚡ -> Alpha, 🔧 -> OpsBot, 📋 -> DocBot, 🚀 -> ResearchBot)
    if (!explicitCmd && text && mediaItems.length === 0) {
      const iconBotName = this._matchBotByIcon(text);
      if (iconBotName) {
        await this.flushPendingCoalesce(sender);
        await this.handleBotCommand(iconBotName, sender);
        return;
      }
    }

    // 3. Check custom sticker binding when inbound is a pure image (type=2, no text)
    let preDownloadedImage = null;
    if (!text && mediaItems.length === 1 && Number(mediaItems[0].type) === MessageItemType.IMAGE) {
      try {
        const dl = await this._downloadImageBuffer({ item: mediaItems[0], client: this.ensureWeixin() });
        if (dl?.buf) {
          preDownloadedImage = dl.buf;
          const curSettings = this._loadSettings();
          const bindings = curSettings.stickerBindings || [];
          if (bindings.length > 0) {
            const fp = computeImageFingerprint(dl.buf);
            const hit = matchStickerBinding(bindings, fp, {
              maxDistance: Number(curSettings.stickerDhashThreshold ?? 8),
            });
            if (hit) {
              const act = hit.binding.action;
              this._log(`sticker_hit action=${act} match=${hit.matchType} dist=${hit.distance}`);
              if (act === "allow" || act === "deny") {
                const activePrompt = this.getLatestPendingPrompt();
                if (activePrompt) {
                  await this.flushPendingCoalesce(sender);
                  if (activePrompt.kind === "approval") {
                    await this.executeApprovalResolution(activePrompt, { mode: act, selector: "" });
                  } else if (activePrompt.kind === "question") {
                    await this.executeQuestionResolution(activePrompt, act === "allow" ? "👍" : "👎");
                  }
                  return;
                }
                // No active prompt: DO NOT swallow image — pass through to Bot normally!
                this._log(`sticker_${act}_passthrough reason=no_pending_prompt`);
              } else {
                if (act !== "cancel" && act !== "rush") {
                  await this.flushPendingCoalesce(sender);
                }
                await this._dispatchBoundAction(act, sender, { refMsg, quoteRoute });
                return;
              }
            }
          }
        }
      } catch (err) {
        this._log(`sticker_check_error ${err}`, "error");
      }
    }

    // 4. Active prompt shortcut / non-text safety guard (ONLY when a pending prompt exists)
    //    If the user quoted a specific prompt card (#N), target THAT exact prompt!
    const quotedPrompt =
      quoteRoute?.promptShortIndex != null
        ? [...this._pendingPrompts.values()].find((p) => p.shortIndex === quoteRoute.promptShortIndex) || null
        : null;
    const latestPrompt = quotedPrompt || this.getLatestPendingPrompt();
    if (latestPrompt) {
      if (!text && mediaItems.length === 0 && otherItems.length > 0) {
        // Never guess approval on custom stickers / emoticons / non-type=1 items
        await this.pushToOwner(
          [
            `### ⚠️ 当前有待处理审批 / 提问 (#${latestPrompt.shortIndex})`,
            "暂不支持用自定义表情包或非文本直接审批，以免误操作。",
            "> 请直接回复 `👍` / `OK` / `同意` / `拒绝`，或使用 `/allow` `/deny` `/answer`",
          ].join("\n"),
        ).catch(() => {});
        return;
      }
      if (text && mediaItems.length === 0) {
        const shortcut = parsePromptShortcut(text, latestPrompt);
        if (shortcut) {
          await this.flushPendingCoalesce(sender);
          if (shortcut.kind === "allow" || shortcut.kind === "deny") {
            await this.executeApprovalResolution(latestPrompt, { mode: shortcut.kind, selector: "" });
            return;
          }
          if (shortcut.kind === "answer") {
            await this.executeQuestionResolution(latestPrompt, shortcut.input);
            return;
          }
          if (shortcut.kind === "guide") {
            await this.pushToOwner(shortcut.hint).catch(() => {});
            return;
          }
        }
      }
    }

    const hasVoiceMedia = voiceItems.some((it) => it?.voice_item?.media);
    if (!text && mediaItems.length === 0 && !hasVoiceMedia) {
      const rawItems = msg.item_list || [];
      const types = rawItems.map((it) => it?.type).join(",");
      this._log(`inbound_dropped items=${rawItems.length} types=[${types || "empty"}] other=${otherItems.length}`, "warn");
      return;
    }

    const activeBot = await this.getActiveBot({ refresh: true });
    const useQuotedBot = Boolean(quoteRoute?.bot);
    const targetBot = useQuotedBot ? quoteRoute.bot : activeBot;
    const isTempQuote = Boolean(useQuotedBot && (!activeBot || activeBot.missing || targetBot.key !== activeBot.key));

    if (!targetBot || targetBot.missing) {
      await this.pushToOwner(
        [
          "### ⚠️ 目标 Bot 暂未上线",
          `当前目标 Bot (\`${targetBot?.key || "未知"}\`) 暂未上线或已离线，未发送消息。`,
          "> 发 `1️⃣` 可一键切回本地主 Bot，或发 `🤖` 查看可用列表",
        ].join("\n"),
      ).catch(() => {});
      return;
    }
    if (!targetBot.online) {
      const keepDefaultHint =
        isTempQuote && activeBot && !activeBot.missing
          ? `\n> 当前默认 Bot 仍为 **${this._botDisplay(activeBot.name)}**`
          : "\n> 发 `1️⃣` 可切回本地主 Bot";
      await this.pushToOwner(
        `### ⚠️ ${isTempQuote ? "引用目标" : "当前 Bot"} 离线\n**${this._botDisplay(targetBot.name)}** (\`${targetBot.envName}\`) 当前离线，暂无法转发消息。${keepDefaultHint}`,
      ).catch(() => {});
      return;
    }

    const orca = targetBot.orca;
    const routeId = this._getBotRouteSessionId(targetBot);
    const sessionId = (useQuotedBot && quoteRoute.sessionId) || routeId || targetBot.chatSessionId;
    const isTargetHome = sessionId === targetBot.chatSessionId;
    if (!sessionId) {
      await this.pushToOwner(`**${this._botDisplay(targetBot.name)}** 没有可用的会话 ID，无法转发。`).catch(() => {});
      return;
    }

    if (isTempQuote) {
      // Ensure target session cursor is bootstrapped silently so temp-quote reply won't replay old history
      await this._bootstrapBotSessionSilently(targetBot, sessionId, { isHome: isTargetHome });
      this._log(
        `quote_temp_route to=${targetBot.name} env=${targetBot.envName} session=${sessionId.slice(0, 8)} src=${quoteRoute.matchSource}`,
      );
    }

    // Attach clean quoted snippet as context so the target Bot knows which message is being replied to
    let effectiveText = text;
    if (quoteRoute?.quotedSnippet) {
      const quotedBlock = quoteRoute.quotedSnippet
        .split(/\r?\n/)
        .slice(0, 8)
        .map((l) => `> ${l}`)
        .join("\n");
      effectiveText = text ? `[引用消息]\n${quotedBlock}\n\n${text}` : `[引用消息]\n${quotedBlock}`;
    }

    // 5. Persist / download media (Plan B for voice: ALWAYS download & transcode SILK -> WAV alongside ASR transcript)
    let mediaSaved = null;
    if (preDownloadedImage) {
      mediaSaved = this._persistImageBuffer(preDownloadedImage, { retentionDays: this.settings.inboxRetentionDays });
    } else if (mediaItems.length || hasVoiceMedia) {
      const candidates = mediaItems.length ? mediaItems : voiceItems.filter((it) => it?.voice_item?.media);
      for (const item of candidates) {
        try {
          mediaSaved = await this._saveInboundMedia({
            item,
            client: this.ensureWeixin(),
            retentionDays: this.settings.inboxRetentionDays,
          });
          if (mediaSaved) break;
        } catch (err) {
          this._log(`media_download_failed ${err}`, "error");
        }
      }
    }

    let blocks;
    if (mediaSaved) {
      let targetMediaPath = mediaSaved.path;
      if (!targetBot.isLocal && typeof orca.uploadAttachment === "function") {
        try {
          const buf = preDownloadedImage || fs.readFileSync(mediaSaved.path);
          const uploaded = await orca.uploadAttachment(sessionId, {
            name: path.basename(mediaSaved.path),
            buf,
          });
          targetMediaPath = uploaded.path;
        } catch (err) {
          this._log(`remote_attachment_upload_failed bot=${targetBot.name} err=${err.message}`, "error");
          if (isVoiceMsg && effectiveText) {
            // Voice Plan B resilience: never drop transcript if remote audio upload fails
            targetMediaPath = null;
          } else {
            await this.pushToOwner(`上传附件到 **${this._botDisplay(targetBot.name)}** 失败: ${err.message}`).catch(() => {});
            return;
          }
        }
      }
      if (mediaSaved.kind === "image") {
        blocks = buildBlocksForMedia({ text: effectiveText, mediaPath: targetMediaPath, kind: "image" });
      } else {
        blocks = buildBlocksForMedia({
          text: effectiveText,
          mediaPath: targetMediaPath,
          kind: mediaSaved.kind,
          bytes: mediaSaved.bytes ?? null,
          isVoice: isVoiceMsg,
        });
      }
    } else if (isVoiceMsg) {
      if (!effectiveText) {
        await this.pushToOwner("⚠️ 语音消息下载失败且无转写文本，请重试或改发文字。").catch(() => {});
        return;
      }
      blocks = buildBlocksForMedia({ text: effectiveText, mediaPath: null, kind: "voice", isVoice: true });
    } else {
      blocks = [{ type: "text", text: effectiveText }];
    }

    const inboundIds = [];
    for (const k of ["message_id", "msg_id", "svr_id", "client_id"]) {
      if (msg?.[k] != null && String(msg[k]) !== "0") inboundIds.push(String(msg[k]));
    }
    const entry = { blocks, text, inboundIds };
    if (inboundIds.length) {
      // Pre-record inbound message ID so user can immediately long-press Quote it (even while buffered/queued!)
      this._recordSentWechatMsg(
        text || "[媒体消息]",
        {
          botKey: targetBot.key,
          botName: targetBot.name,
          envName: targetBot.envName,
          sessionId,
          isHome: isTargetHome,
        },
        inboundIds,
      );
    }

    // 6. Inbound 5s debounce coalescing (merge rapid text / image / voice / file bursts into 1 Orca turn)
    const coalesce = this._inboundCoalesceConfig();
    const bypassCoalesce = coalesce.windowMs <= 0 || Boolean(quoteRoute?.bot) || Boolean(quoteRoute?.quotedSnippet);
    if (bypassCoalesce) {
      if (this._pendingCoalesce.has(sender)) {
        await this.flushPendingCoalesce(sender);
      }
      await this._deliverOrQueueInbound({
        targetBot,
        sessionId,
        isTargetHome,
        isTempQuote,
        sender,
        blocks,
        inboundEntries: [entry],
      });
      return;
    }

    const existingBatch = this._pendingCoalesce.get(sender);
    if (existingBatch && (existingBatch.targetBot.key !== targetBot.key || existingBatch.sessionId !== sessionId)) {
      await this.flushPendingCoalesce(sender);
    }

    let batch = this._pendingCoalesce.get(sender);
    const now = Date.now();
    if (!batch) {
      batch = {
        targetBot,
        sessionId,
        isTargetHome,
        isTempQuote,
        sender,
        firstAt: now,
        entries: [],
        timer: null,
      };
      this._pendingCoalesce.set(sender, batch);
    }
    batch.entries.push(entry);

    // Light up native WeChat "typing..." immediately so user knows the first buffered message was received
    this._startTyping(sender || this.targetUser());

    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    const elapsed = Math.max(0, now - batch.firstAt);
    const remainMax = Math.max(0, coalesce.maxMs - elapsed);
    const delay = Math.min(coalesce.windowMs, remainMax);
    if (delay <= 0) {
      await this.flushPendingCoalesce(sender);
      return;
    }
    batch.timer = setTimeout(() => {
      this.flushPendingCoalesce(sender).catch((err) => {
        this._log(`inbound_coalesce_flush_error ${err?.message || err}`, "error");
      });
    }, delay);
    if (typeof batch.timer.unref === "function") {
      batch.timer.unref();
    }
  }

  _inboundCoalesceConfig() {
    const s = this._loadSettings();
    const rawWindow = s?.inboundCoalesceMs;
    const windowMs = rawWindow != null ? Math.max(0, Number(rawWindow) || 0) : 0;
    const rawMax = s?.inboundCoalesceMaxMs ?? DEFAULTS.inboundCoalesceMaxMs ?? 20_000;
    const maxMs = Math.max(windowMs, Number(rawMax) || 0);
    return { windowMs, maxMs };
  }

  _isQueueWhenBusyEnabled() {
    const s = this._loadSettings();
    return s?.queueWhenBusy === true;
  }

  _matchesCustomRushIcon(text) {
    const cleaned = String(text ?? "")
      .replace(/\uFE0F/g, "")
      .trim();
    if (!cleaned) return false;
    const icons = this._loadSettings()?.rushIcons;
    if (!Array.isArray(icons) || !icons.length) return false;
    return icons.some((ic) => String(ic ?? "").replace(/\uFE0F/g, "").trim() === cleaned);
  }

  async _isSessionBusy(sessionId, orca) {
    if (!sessionId) return false;
    if (this._sessionWorking.get(sessionId) === true) return true;
    if ([...this._inFlightTurns.values()].some((t) => t.sessionId === sessionId)) return true;
    if (orca && typeof orca.historyTailFor === "function") {
      try {
        const page = await orca.historyTailFor(sessionId, { limit: 1 });
        const working = Boolean(page?.working);
        this._sessionWorking.set(sessionId, working);
        return working;
      } catch {
        return false;
      }
    }
    return false;
  }

  _cancelPendingCoalesce(sender) {
    const batch = this._pendingCoalesce.get(sender);
    if (!batch) return 0;
    this._pendingCoalesce.delete(sender);
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this._maybeStopTyping();
    const dropped = batch.entries.length;
    this._log(`inbound_coalesce_cancelled sender=${sender || "-"} dropped=${dropped}`);
    return dropped;
  }

  _cancelQueuedMessages(sessionId) {
    const q = this._queuedMessages.get(sessionId);
    if (!q) return 0;
    this._queuedMessages.delete(sessionId);
    this._maybeStopTyping();
    const dropped = q.entries.length;
    this._log(`inbound_queue_cancelled session=${sessionId.slice(0, 8)} dropped=${dropped}`);
    return dropped;
  }

  async flushPendingCoalesce(sender, { forceImmediate = false } = {}) {
    const batch = this._pendingCoalesce.get(sender);
    if (!batch) return false;
    this._pendingCoalesce.delete(sender);
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (this._closing || !batch.entries.length) {
      this._maybeStopTyping();
      return false;
    }
    const mergedBlocks = mergeCoalescedBlocks(batch.entries);
    if (!mergedBlocks.length) {
      this._maybeStopTyping();
      return false;
    }
    if (batch.entries.length > 1) {
      this._log(
        `inbound_coalesce_flush bot=${batch.targetBot.name} session=${batch.sessionId.slice(0, 8)} count=${batch.entries.length} blocks=${mergedBlocks.length} waitMs=${Date.now() - batch.firstAt}`,
      );
    }
    await this._deliverOrQueueInbound({
      targetBot: batch.targetBot,
      sessionId: batch.sessionId,
      isTargetHome: batch.isTargetHome,
      isTempQuote: batch.isTempQuote,
      sender: batch.sender,
      blocks: mergedBlocks,
      inboundEntries: batch.entries,
      forceImmediate,
    });
    return true;
  }

  async _deliverOrQueueInbound({
    targetBot,
    sessionId,
    isTargetHome,
    isTempQuote,
    sender,
    blocks,
    inboundEntries = [],
    forceImmediate = false,
  }) {
    if (!forceImmediate && this._isQueueWhenBusyEnabled()) {
      const busy = await this._isSessionBusy(sessionId, targetBot.orca);
      if (busy) {
        let q = this._queuedMessages.get(sessionId);
        if (!q) {
          q = {
            targetBot,
            sessionId,
            isTargetHome,
            isTempQuote,
            sender,
            queuedAt: Date.now(),
            entries: [],
          };
          this._queuedMessages.set(sessionId, q);
        }
        q.entries.push(...inboundEntries);
        this._startTyping(sender || this.targetUser());
        this._log(
          `inbound_queued_busy bot=${targetBot.name} session=${sessionId.slice(0, 8)} added=${inboundEntries.length} total=${q.entries.length}`,
        );
        const hostWs = targetBot.isLocal ? this.orcaWs : this._remoteRuntimes.get(targetBot.envName)?.ws;
        if (!hostWs?.subscribed) {
          this._scheduleOrcaPoll(1000);
        }
        return;
      }
    }

    await this._deliverInboundToOrca({
      targetBot,
      sessionId,
      isTargetHome,
      isTempQuote,
      sender,
      blocks,
      inboundEntries,
    });
  }

  _entryMatchesRef(entry, refMsg) {
    if (!entry || !refMsg) return false;
    if (refMsg.ids?.length && entry.inboundIds?.some((id) => refMsg.ids.includes(id))) {
      return true;
    }
    const q = String(refMsg.combinedText || "").replace(/\s+/g, " ").trim();
    const t = String(entry.text || "").replace(/\s+/g, " ").trim();
    if (q.length >= 2 && t.length >= 2 && (t === q || t.includes(q) || q.includes(t))) {
      return true;
    }
    return false;
  }

  async handleRushCommand(sender, { refMsg = null, quoteRoute = null } = {}) {
    let targetSessionId = null;

    if (refMsg) {
      // 1. Match quoted entry directly in _pendingCoalesce
      for (const batch of this._pendingCoalesce.values()) {
        if (batch.entries.some((e) => this._entryMatchesRef(e, refMsg))) {
          targetSessionId = batch.sessionId;
          break;
        }
      }
      // 2. Match quoted entry directly in _queuedMessages
      if (!targetSessionId) {
        for (const [sid, q] of this._queuedMessages.entries()) {
          if (q.entries.some((e) => this._entryMatchesRef(e, refMsg))) {
            targetSessionId = sid;
            break;
          }
        }
      }
      // 3. Fallback: user quoted the "⏳ 已排队等待" notice or another message in that same queued/buffered session
      if (!targetSessionId && quoteRoute?.sessionId) {
        const qsid = quoteRoute.sessionId;
        if (
          this._queuedMessages.has(qsid) ||
          [...this._pendingCoalesce.values()].some((b) => b.sessionId === qsid)
        ) {
          targetSessionId = qsid;
        }
      }
      if (!targetSessionId) {
        await this.pushToOwner("ℹ️ 所引用的消息不在待发/排队队列中（可能已发送），未执行打断。").catch(() => {});
        return;
      }
    } else {
      // Standalone ⏩ / /rush / /now without quoting
      const senderBatch = this._pendingCoalesce.get(sender);
      if (senderBatch) {
        targetSessionId = senderBatch.sessionId;
      } else {
        const activeBot = await this.getActiveBot({ refresh: false });
        const activeSid = activeBot && !activeBot.missing ? this._getBotRouteSessionId(activeBot) || activeBot.chatSessionId : null;
        if (activeSid && this._queuedMessages.has(activeSid)) {
          targetSessionId = activeSid;
        } else if (this._queuedMessages.size === 1) {
          targetSessionId = [...this._queuedMessages.keys()][0];
        }
      }
      if (!targetSessionId) {
        await this.pushToOwner("ℹ️ 当前没有待发或排队中的消息。").catch(() => {});
        return;
      }
    }

    // Collect queued + coalescing entries for targetSessionId in chronological order
    const entries = [];
    let meta = null;

    const queued = this._queuedMessages.get(targetSessionId);
    if (queued) {
      this._queuedMessages.delete(targetSessionId);
      entries.push(...queued.entries);
      meta = queued;
    }

    for (const [sKey, batch] of [...this._pendingCoalesce.entries()]) {
      if (batch.sessionId === targetSessionId && (!sender || sKey === sender)) {
        this._pendingCoalesce.delete(sKey);
        if (batch.timer) {
          clearTimeout(batch.timer);
          batch.timer = null;
        }
        entries.push(...batch.entries);
        meta = meta || batch;
      }
    }

    if (!entries.length || !meta) {
      await this.pushToOwner("ℹ️ 当前没有待发或排队中的消息。").catch(() => {});
      return;
    }

    const mergedBlocks = mergeCoalescedBlocks(entries);
    if (!mergedBlocks.length) {
      this._maybeStopTyping();
      return;
    }

    const busy = await this._isSessionBusy(targetSessionId, meta.targetBot.orca);
    if (busy) {
      let interrupted = false;
      try {
        const cancelRes = await meta.targetBot.orca.cancelSession(targetSessionId);
        interrupted = Boolean(cancelRes?.ok);
      } catch (err) {
        this._log(`rush_cancel_error bot=${meta.targetBot.name} err=${err.message}`, "warn");
      }
      this._sessionWorking.set(targetSessionId, false);
      for (const [opId, turn] of [...this._inFlightTurns.entries()]) {
        if (turn.sessionId === targetSessionId) {
          if (turn.ackTimer) clearTimeout(turn.ackTimer);
          this._inFlightTurns.delete(opId);
        }
      }
      this._log(
        `inbound_rush_interrupt bot=${meta.targetBot.name} session=${targetSessionId.slice(0, 8)} interrupted=${interrupted} count=${entries.length}`,
      );
      await this.pushToOwner(
        interrupted
          ? `⏩ 已打断 **${this._botDisplay(meta.targetBot.name)}** 当前任务，立即发送 ${entries.length} 条消息。`
          : `⏩ 正在立即发送 ${entries.length} 条消息给 **${this._botDisplay(meta.targetBot.name)}**。`,
      ).catch(() => {});
    } else {
      this._log(
        `inbound_rush_skip_debounce bot=${meta.targetBot.name} session=${targetSessionId.slice(0, 8)} count=${entries.length}`,
      );
    }

    await this._deliverInboundToOrca({
      targetBot: meta.targetBot,
      sessionId: targetSessionId,
      isTargetHome: meta.isTargetHome,
      isTempQuote: meta.isTempQuote,
      sender: meta.sender,
      blocks: mergedBlocks,
      inboundEntries: entries,
    });
  }

  async _drainQueuedForSession(sessionId) {
    const q = this._queuedMessages.get(sessionId);
    if (!q || this._closing) return false;
    this._queuedMessages.delete(sessionId);
    if (!q.entries.length) return false;
    const mergedBlocks = mergeCoalescedBlocks(q.entries);
    if (!mergedBlocks.length) return false;
    this._log(
      `inbound_queue_drain bot=${q.targetBot.name} session=${sessionId.slice(0, 8)} count=${q.entries.length} waitMs=${Date.now() - q.queuedAt}`,
    );
    await this._deliverInboundToOrca({
      targetBot: q.targetBot,
      sessionId,
      isTargetHome: q.isTargetHome,
      isTempQuote: q.isTempQuote,
      sender: q.sender,
      blocks: mergedBlocks,
      inboundEntries: q.entries,
    });
    return true;
  }

  async _deliverInboundToOrca({
    targetBot,
    sessionId,
    isTargetHome,
    isTempQuote,
    sender,
    blocks,
    inboundEntries = [],
  }) {
    const orca = targetBot.orca;
    const startedAt = Date.now();
    let sendResult;
    try {
      sendResult = await orca.sendMessage(sessionId, blocks);
    } catch (err) {
      this._log(`orca_send_failed bot=${targetBot.name} ${err}`, "error");
      this._maybeStopTyping();
      await this.pushToOwner(`转发到 **${this._botDisplay(targetBot.name)}** 失败: ${err.message}`).catch(() => {});
      return;
    }

    rememberWechatMsg(this.state, sendResult.clientOperationId, startedAt);
    // Also record inbound user message IDs so quoting any (even coalesced) past message restores text + target Bot/session!
    for (const ent of inboundEntries) {
      if (ent?.inboundIds?.length && ent?.text) {
        this._recordSentWechatMsg(
          ent.text,
          {
            botKey: targetBot.key,
            botName: targetBot.name,
            envName: targetBot.envName,
            sessionId,
            isHome: isTargetHome,
          },
          ent.inboundIds,
        );
      }
    }
    this._saveState(this.state);

    if (!sendResult.ok) {
      this._log(`orca_refusal bot=${targetBot.name} ${JSON.stringify(sendResult.refusal)}`, "error");
      this._maybeStopTyping();
      await this.pushToOwner(`Orca 拒绝: ${sendResult.refusal?.message || "unknown"}`).catch(() => {});
      return;
    }

    this._registerInFlightTurn({
      clientOperationId: sendResult.clientOperationId,
      sessionId,
      botKey: targetBot.key,
      botName: targetBot.name,
      envName: targetBot.envName,
      isPrimaryBot: targetBot.isPrimary,
      isHome: isTargetHome,
      isTempQuote,
      startedAt,
      sender,
    });

    // When target host's WS is not currently subscribed, accelerate fallback poll; otherwise rely on WS push
    const hostWs = targetBot.isLocal ? this.orcaWs : this._remoteRuntimes.get(targetBot.envName)?.ws;
    if (!hostWs?.subscribed) {
      this._scheduleOrcaPoll(500);
    }
  }

  _registerInFlightTurn({
    clientOperationId,
    sessionId,
    botKey = null,
    botName = null,
    envName = "local",
    isPrimaryBot = true,
    isHome = true,
    isTempQuote = false,
    startedAt = Date.now(),
    sender = null,
  }) {
    this._inFlightTurns.set(clientOperationId, {
      startedAt,
      sessionId,
      botKey,
      botName,
      envName,
      isPrimaryBot,
      isHome,
      isTempQuote,
      acked: false,
      origin: "wechat",
      sender,
    });

    this._startTyping(sender || this.targetUser());

    if (this.settings.ackThresholdMs > 0) {
      const threshold = this.settings.ackThresholdMs;
      const turn = this._inFlightTurns.get(clientOperationId);
      if (turn) {
        turn.ackTimer = setTimeout(async () => {
          const t = this._inFlightTurns.get(clientOperationId);
          if (t && !t.acked && !t.pushedSeq && !this._closing) {
            t.acked = true;
            try {
              const showHeader = this._shouldShowBotHeader({
                botKey: t.botKey,
                botName: t.botName,
                sessionId: t.sessionId,
                isHome: t.isHome !== false,
                isActiveBot: !this.state.activeBotKey ? Boolean(t.isPrimaryBot) : t.botKey === this.state.activeBotKey,
                isTempQuote: Boolean(t.isTempQuote),
              });
              const display = t.botName ? this._botDisplay(t.botName) : "";
              const tempTag = t.isTempQuote ? " · `引用临时路由`" : "";
              const line = showHeader && display ? `> **${display}**${tempTag}\n\n收到，处理中…` : "收到，处理中…";
              await this.pushToOwner(line);
            } catch {
              /* ignore */
            }
          }
        }, threshold);
      }
    }
  }

  async handlePromptCommand(cmd) {
    if (cmd.cmd === "allow" || cmd.cmd === "deny") {
      const { prompt, explicitPromptIndex, remainder } = this.resolveTargetPrompt(cmd.arg, ["approval"]);
      if (!prompt) {
        await this.pushToOwner(
          explicitPromptIndex != null
            ? `未找到待审批项 #${explicitPromptIndex}`
            : "当前没有待处理的审批项。",
        ).catch(() => {});
        return;
      }
      if (prompt.kind !== "approval") {
        await this.pushToOwner(`#${prompt.shortIndex} 是提问 prompt，请使用 /answer 回复`).catch(() => {});
        return;
      }
      await this.executeApprovalResolution(prompt, { mode: cmd.cmd, selector: remainder });
      return;
    }

    if (cmd.cmd === "answer") {
      const { prompt, explicitPromptIndex, remainder } = this.resolveTargetPrompt(cmd.arg, ["question"]);
      if (!prompt) {
        await this.pushToOwner(
          explicitPromptIndex != null
            ? `未找到待回答提问 #${explicitPromptIndex}`
            : "当前没有待回答的提问。",
        ).catch(() => {});
        return;
      }
      if (prompt.kind !== "question") {
        await this.pushToOwner(`#${prompt.shortIndex} 是审批项，请使用 /allow 或 /deny`).catch(() => {});
        return;
      }
      await this.executeQuestionResolution(prompt, remainder);
    }
  }

  async executeApprovalResolution(prompt, { mode = "allow", selector = "" } = {}) {
    const opt = pickApprovalOption(prompt, mode, selector);
    if (!opt) {
      const avail = (prompt.options || []).map((o) => `${o.num}.${o.label}`).join(" / ");
      await this.pushToOwner(`未匹配到审批选项${selector ? ` (${selector})` : ""}。可选项: ${avail || "无"}`).catch(
        () => {},
      );
      return;
    }

    const orca = this._resolveBotOrca(prompt.botKey);
    try {
      const res = await orca.respondToApproval({
        sessionId: prompt.sessionId,
        itemId: prompt.itemId,
        expectedRevision: prompt.revision,
        optionId: opt.id,
      });
      if (!res.ok) {
        const msg = formatPromptRefusal(res.refusal);
        if (
          res.refusal?.code === "agent_session_item_revision_stale" ||
          res.refusal?.code === "agent_session_already_resolved"
        ) {
          this._pendingPrompts.delete(prompt.itemId);
        }
        await this.pushToOwner(`审批未执行 (#${prompt.shortIndex}): ${msg}`).catch(() => {});
        return;
      }
      this._pendingPrompts.delete(prompt.itemId);
      const actionLabel = mode === "deny" ? "已拒绝" : "已允许";
      const icon = mode === "deny" ? "❌" : "✅";
      const botPrefix = prompt.botName ? `**${this._botDisplay(prompt.botName)}** ` : "";
      this._log(
        `prompt_resolved kind=approval mode=${mode} bot=${prompt.botName || "-"} itemId=${prompt.itemId} rev=${prompt.revision} opt=${opt.id}`,
      );
      await this.pushToOwner(`${icon} ${botPrefix}${actionLabel} (\`#${prompt.shortIndex}\`)：${opt.label}`).catch(() => {});
    } catch (err) {
      this._log(`approval_rpc_error ${err.message}`, "error");
      await this.pushToOwner(`审批调用失败 (#${prompt.shortIndex}): ${formatPromptRefusal(err)}`).catch(() => {});
    }
  }

  async executeQuestionResolution(prompt, input) {
    const built = buildQuestionResponsePayload(prompt, input);
    if (built.error) {
      await this.pushToOwner(built.hint).catch(() => {});
      return;
    }

    const orca = this._resolveBotOrca(prompt.botKey);
    try {
      const res = await orca.respondToQuestion({
        sessionId: prompt.sessionId,
        itemId: prompt.itemId,
        expectedRevision: prompt.revision,
        answers: built.answers,
      });
      if (!res.ok) {
        const msg = formatPromptRefusal(res.refusal);
        if (
          res.refusal?.code === "agent_session_item_revision_stale" ||
          res.refusal?.code === "agent_session_already_resolved"
        ) {
          this._pendingPrompts.delete(prompt.itemId);
        }
        await this.pushToOwner(`回答未提交 (#${prompt.shortIndex}): ${msg}`).catch(() => {});
        return;
      }
      this._pendingPrompts.delete(prompt.itemId);
      const botPrefix = prompt.botName ? `**${this._botDisplay(prompt.botName)}** ` : "";
      this._log(`prompt_resolved kind=question bot=${prompt.botName || "-"} itemId=${prompt.itemId} rev=${prompt.revision}`);
      await this.pushToOwner(`✅ ${botPrefix}已提交回答 (\`#${prompt.shortIndex}\`)：${built.summary}`).catch(() => {});
    } catch (err) {
      this._log(`question_rpc_error ${err.message}`, "error");
      await this.pushToOwner(`提交回答失败 (#${prompt.shortIndex}): ${formatPromptRefusal(err)}`).catch(() => {});
    }
  }

  async handleCommand(cmd, sender, ctx = {}) {
    try {
      if (cmd.cmd === "rush") {
        await this.handleRushCommand(sender, ctx);
        return;
      }
      if (cmd.cmd === "bot") {
        await this.handleBotCommand(cmd.arg, sender);
        return;
      }
      if (cmd.cmd === "new") {
        const activeBot = await this.getActiveBot({ refresh: true });
        if (!activeBot || activeBot.missing || !activeBot.online) {
          await this.pushToOwner("当前目标 Bot 暂未在线，无法开启新会话。发 1️⃣ 可切回本地 Bot。");
          return;
        }
        const orca = activeBot.orca;
        const sessionId = await orca.startBotSession({ botId: activeBot.botId });
        this._setBotRouteSessionId(activeBot, sessionId);
        if (!this.state.sessionCursors) this.state.sessionCursors = {};
        // Fresh session has no prior history to skip — mark bootstrapped immediately
        this.state.sessionCursors[sessionId] = {
          lastHistorySeq: 0,
          lastHistoryEpoch: null,
          bootstrapped: true,
          lastBackgroundSeq: 0,
        };
        this._saveState(this.state);
        const newText = [
          `### 🆕 已开启新会话`,
          `> Bot：**${this._botDisplay(activeBot.name)}** · 会话：\`${sessionId.slice(0, 8)}…\``,
          ...(cmd.arg ? [`> 话题：${cmd.arg}`] : []),
          "> 发 `🏠` 或 `/home` 可随时切回 Home Chat",
        ].join("\n");
        const newMeta = {
          botKey: activeBot.key,
          botName: activeBot.name,
          envName: activeBot.envName,
          sessionId,
          isHome: false,
        };
        this._recordSentWechatMsg(newText, newMeta);
        await this.pushToOwner(newText, { meta: newMeta });
        if (cmd.arg) {
          const startedAt = Date.now();
          const sendResult = await orca.sendText(sessionId, cmd.arg);
          rememberWechatMsg(this.state, sendResult.clientOperationId, startedAt);
          this._saveState(this.state);
          if (sendResult.ok) {
            this._registerInFlightTurn({
              clientOperationId: sendResult.clientOperationId,
              sessionId,
              botKey: activeBot.key,
              botName: activeBot.name,
              envName: activeBot.envName,
              isPrimaryBot: activeBot.isPrimary,
              isHome: false,
              startedAt,
              sender,
            });
            const hostWs = activeBot.isLocal ? this.orcaWs : this._remoteRuntimes.get(activeBot.envName)?.ws;
            if (!hostWs?.subscribed) {
              this._scheduleOrcaPoll(300);
            }
          } else {
            await this.pushToOwner(`新会话发送失败: ${sendResult.refusal?.message || "unknown"}`).catch(() => {});
          }
        }
        return;
      }
      if (cmd.cmd === "home") {
        const activeBot = await this.getActiveBot({ refresh: true });
        if (!activeBot || activeBot.missing) {
          this.state.activeBotKey = null;
          const primary = await this.getPrimaryBot({ refresh: true });
          this._setBotRouteSessionId(primary, null);
          this._saveState(this.state);
          await this.pushToOwner(
            `🏠 已切回 **${this._botDisplay(primary?.name)}** 的 \`Home Chat\` (\`${primary?.chatSessionId ? primary.chatSessionId.slice(0, 8) + "…" : "未知"}\`)`,
          );
          return;
        }
        this._setBotRouteSessionId(activeBot, null);
        this._saveState(this.state);
        const homeText = `🏠 已切回 **${this._botDisplay(activeBot.name)}** 的 \`Home Chat\` (\`${activeBot.chatSessionId ? activeBot.chatSessionId.slice(0, 8) + "…" : "未知"}\`)`;
        const homeMeta = {
          botKey: activeBot.key,
          botName: activeBot.name,
          envName: activeBot.envName,
          sessionId: activeBot.chatSessionId || null,
          isHome: true,
        };
        this._recordSentWechatMsg(homeText, homeMeta);
        await this.pushToOwner(homeText, { meta: homeMeta });
        return;
      }
      if (cmd.cmd === "mute") {
        const r = applyMute(this.state, cmd.arg || null);
        this._saveState(this.state);
        const mins = r.durationMs != null ? Math.round(r.durationMs / 60000) : "无限期";
        await this.pushToOwner(
          `🔇 已静音 **${mins === "无限期" ? "直到 `/unmute`" : mins + " 分钟"}**\n> 仅静音后台异步补推，不影响主动对话和审批提醒`,
        );
        return;
      }
      if (cmd.cmd === "unmute") {
        unmute(this.state);
        this._saveState(this.state);
        await this.pushToOwner("🔔 已取消静音");
        return;
      }
      if (cmd.cmd === "cancel") {
        await this.handleCancelCommand(sender);
        return;
      }
      if (cmd.cmd === "status") {
        await this.handleStatusCommand();
        return;
      }
      if (cmd.cmd === "bind") {
        await this.handleBindCommand(cmd.arg, sender);
        return;
      }
      if (cmd.cmd === "binds") {
        await this.handleBindsCommand();
        return;
      }
      if (cmd.cmd === "unbind") {
        await this.handleUnbindCommand(cmd.arg);
        return;
      }
    } catch (err) {
      this._log(`command_${cmd.cmd}_failed ${err}`, "error");
      await this.pushToOwner(`命令 /${cmd.cmd} 失败: ${err.message}`).catch(() => {});
    }
  }

  _getSessionCursor(sessionId, { isHome = false } = {}) {
    if (!this.state.sessionCursors) this.state.sessionCursors = {};
    let cur = this.state.sessionCursors[sessionId];
    if (!cur) {
      if (isHome && this.state.historyBootstrapped) {
        cur = {
          lastHistorySeq: Number(this.state.lastHistorySeq || 0),
          lastHistoryEpoch: this.state.lastHistoryEpoch || null,
          bootstrapped: true,
          lastBackgroundSeq: Number(this.state.lastBackgroundSeq || 0),
        };
      } else {
        cur = {
          lastHistorySeq: 0,
          lastHistoryEpoch: null,
          bootstrapped: false,
          lastBackgroundSeq: 0,
        };
      }
      this.state.sessionCursors[sessionId] = cur;
    }
    return cur;
  }

  async _fetchSessionHistoryForSync(sessionId, cursor, trigger, orcaClient = null) {
    const orca = orcaClient || this.ensureOrca();
    const isConnect = trigger === "ws_connect" || trigger === "ws_reconnect";
    let afterItems = [];

    if (isConnect && cursor.bootstrapped && cursor.lastHistoryEpoch && cursor.lastHistorySeq > 0) {
      try {
        const afterPage = await orca.historyAfterFor(sessionId, {
          epoch: cursor.lastHistoryEpoch,
          sequence: cursor.lastHistorySeq,
          limit: 100,
        });
        if (afterPage?.items?.length) {
          afterItems = afterPage.items;
        }
      } catch (err) {
        this._log(`history_after_fallback session=${sessionId.slice(0, 8)} err=${err.message}`, "warn");
      }
    }

    const tailPage = await orca.historyTailFor(sessionId, { limit: 40 });
    if (!tailPage && !afterItems.length) return null;

    if (!afterItems.length) return tailPage;

    const merged = new Map();
    for (const it of [...afterItems, ...(tailPage?.items || [])]) {
      const key = `${it.itemId}:${it.revision ?? 0}:${it.sequence ?? 0}`;
      merged.set(key, it);
    }
    const items = [...merged.values()].sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
    return {
      epoch: tailPage?.epoch || cursor.lastHistoryEpoch,
      working: tailPage?.working === true,
      items,
    };
  }

  /** Serialize concurrent sync requests per sessionId while coalescing pending triggers. */
  async syncSessionHistory(sessionId, opts = {}) {
    if (!sessionId) return;
    if (this._sessionSyncLocks.has(sessionId)) {
      const prev = this._sessionSyncPending.get(sessionId);
      const mergedTrigger =
        prev?.trigger === "ws_reconnect" || opts.trigger === "ws_reconnect" ? "ws_reconnect" : opts.trigger || prev?.trigger;
      this._sessionSyncPending.set(sessionId, { ...prev, ...opts, trigger: mergedTrigger });
      await this._sessionSyncLocks.get(sessionId);
      return;
    }

    const run = (async () => {
      let currentOpts = opts;
      while (true) {
        try {
          await this._syncSessionHistoryOnce(sessionId, currentOpts);
        } catch (err) {
          this._log(`sync_session_error session=${sessionId.slice(0, 8)} err=${err.message}`, "error");
        }
        const next = this._sessionSyncPending.get(sessionId);
        if (!next) break;
        this._sessionSyncPending.delete(sessionId);
        currentOpts = next;
      }
    })();

    this._sessionSyncLocks.set(sessionId, run);
    try {
      await run;
    } finally {
      if (this._sessionSyncLocks.get(sessionId) === run) {
        this._sessionSyncLocks.delete(sessionId);
      }
    }
  }

  async _syncSessionHistoryOnce(
    sessionId,
    {
      isHome = false,
      sessionLabel,
      trigger = "poll",
      orca = null,
      botKey = null,
      botName = null,
      isPrimaryBot = true,
      isActiveBot = true,
    } = {},
  ) {
    const cursor = this._getSessionCursor(sessionId, { isHome: isHome && isPrimaryBot });
    const page = await this._fetchSessionHistoryForSync(sessionId, cursor, trigger, orca);
    if (!page) return;

    const epoch = page.epoch ?? cursor.lastHistoryEpoch;
    const items = page.items || [];
    const working = page.working === true;
    const now = Date.now();
    const baseLabel = sessionLabel || (isHome ? "Home Chat" : `/new 独立会话 (${sessionId.slice(0, 8)}…)`);
    const label = botName && !baseLabel.includes(botName) ? `${this._botDisplay(botName)} · ${baseLabel}` : baseLabel;

    // 1. Always evaluate pending / resolved prompts from latest item revisions
    const { pending, resolvedItemIds } = extractPendingPrompts(items, { sessionId, sessionLabel: label });
    for (const resolvedId of resolvedItemIds) {
      this._pendingPrompts.delete(resolvedId);
    }
    for (const p of pending) {
      const existing = this._pendingPrompts.get(p.itemId);
      const shortIndex = existing ? existing.shortIndex : this._nextPromptShortIndex++;
      const entry = { ...p, shortIndex, botKey, botName, isPrimaryBot };
      this._pendingPrompts.set(p.itemId, entry);

      // Force-push pending prompts regardless of /mute and lastPcActiveAt; deduplicate by sessionId:itemId:revision
      if (!this.isPromptNotified(p.dedupeKey)) {
        const text = formatPromptWechatMessage(entry, shortIndex);
        const meta = { botKey, botName, sessionId, isHome, promptShortIndex: shortIndex };
        try {
          this._recordSentWechatMsg(text, meta);
          await this.pushToOwner(text, { meta });
          this._touchLastPushedSpeaker({ botKey, botName, sessionId, isHome });
          this.markPromptNotified(p.dedupeKey);
          this._log(
            `push_prompt kind=${p.kind} bot=${botName || "-"} itemId=${p.itemId} rev=${p.revision} short=#${shortIndex}`,
          );
        } catch (err) {
          this._log(`push_prompt_failed itemId=${p.itemId} err=${err.message}`, "error");
        }
      }
    }

    // 2. Process strictly new chat messages relative to session cursor
    const epochChanged = Boolean(cursor.bootstrapped && cursor.lastHistoryEpoch && epoch && cursor.lastHistoryEpoch !== epoch);
    if (epochChanged) {
      cursor.lastPushedSeq = 0;
      cursor.lastBackgroundSeq = 0;
    }
    const lastSeen = epochChanged ? 0 : Number(cursor.lastHistorySeq || 0);
    const fresh = items.filter((it) => Number(it.sequence || 0) > lastSeen);
    const isFirstPoll = !cursor.bootstrapped;

    const userMsgs = [];
    const assistantMsgs = [];
    for (const it of fresh) {
      const body = it.body;
      if (!body || body.kind !== "message") continue;
      const seq = Number(it.sequence || 0);
      if (body.role === "user") {
        userMsgs.push({
          seq,
          itemId: it.itemId,
          body,
          revision: it.revision,
          echoOf: it.echoOf || null,
        });
      } else if (body.role === "assistant") {
        assistantMsgs.push({ seq, itemId: it.itemId, body, revision: it.revision });
      }
    }

    const sessionWechatTurns = () =>
      [...this._inFlightTurns.entries()].filter(([, t]) => t.origin === "wechat" && t.sessionId === sessionId);

    const nonWechatUserMsgs = userMsgs.filter((um) => {
      const cid = um.echoOf?.clientOperationId || null;
      return !(cid && isKnownWechatMsg(this.state, cid));
    });

    // Rule 2: a fresh user message in this session with no WeChat-originated turn for this session → PC human active
    if (!isFirstPoll && nonWechatUserMsgs.length > 0 && sessionWechatTurns().length === 0) {
      touchPcActive(this.state, now);
      this._saveState(this.state);
      this._log(`pc_active session=${sessionId.slice(0, 8)} seq=${nonWechatUserMsgs[nonWechatUserMsgs.length - 1].seq}`);
    }

    // Rule 1: WeChat-originated turns for THIS session
    const pushedRule1Seqs = new Set();
    for (const [opId, turn] of sessionWechatTurns()) {
      const candidates = assistantMsgs.filter((a) => a.seq > (turn.lastSeenSeq || 0));
      if (working && candidates.length === 0) continue;
      if (!candidates.length) {
        if (!working && Date.now() - turn.startedAt > 15_000) {
          this._finishTurn(opId, turn);
        }
        continue;
      }

      const latest = candidates[candidates.length - 1];
      const raw = (latest.body.blocks || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const filtered = filterReplyText(raw);
      turn.lastSeenSeq = latest.seq;

      if (!filtered) {
        if (!working) this._finishTurn(opId, turn);
        continue;
      }

      const alreadyPushed =
        turn.pushedSeq === latest.seq ||
        pushedRule1Seqs.has(latest.seq) ||
        Number(cursor.lastPushedSeq || 0) >= latest.seq;
      if (alreadyPushed) {
        pushedRule1Seqs.add(latest.seq);
        turn.pushedSeq = Math.max(Number(turn.pushedSeq || 0), latest.seq);
        turn.acked = true;
        if (turn.ackTimer) {
          clearTimeout(turn.ackTimer);
          turn.ackTimer = null;
        }
        this._maybeStopTyping();
        if (!working) this._finishTurn(opId, turn);
        continue;
      }

      const decision = decidePush({ origin: "wechat" }, this.state);
      if (decision.push) {
        const replyBotName = turn.botName || botName;
        const replyBotKey = turn.botKey || botKey;
        const replyIsHome = turn.isHome !== undefined ? turn.isHome : isHome;
        const replyIsActive = !this.state.activeBotKey
          ? (turn.isPrimaryBot ?? isPrimaryBot)
          : replyBotKey === this.state.activeBotKey;
        const outText = this._formatBotText(filtered, {
          botKey: replyBotKey,
          botName: replyBotName,
          sessionId,
          isHome: replyIsHome,
          isActiveBot: replyIsActive,
          isTempQuote: Boolean(turn.isTempQuote),
        });
        const meta = { botKey: replyBotKey, botName: replyBotName, sessionId, isHome: replyIsHome };
        try {
          this._recordSentWechatMsg(outText, meta);
          await this.pushToOwner(outText, { meta });
          this._touchLastPushedSpeaker({ botKey: replyBotKey, botName: replyBotName, sessionId, isHome: replyIsHome });
          turn.pushedSeq = latest.seq;
          turn.acked = true;
          if (turn.ackTimer) {
            clearTimeout(turn.ackTimer);
            turn.ackTimer = null;
          }
          this._maybeStopTyping();
          pushedRule1Seqs.add(latest.seq);
          cursor.lastPushedSeq = Math.max(Number(cursor.lastPushedSeq || 0), latest.seq);
          cursor.lastBackgroundSeq = Math.max(Number(cursor.lastBackgroundSeq || 0), latest.seq);
          this._saveState(this.state);
          this._log(
            `push_wechat rule=1 bot=${replyBotName || "-"} session=${sessionId.slice(0, 8)} op=${opId.slice(0, 12)} seq=${latest.seq} len=${outText.length}`,
          );
        } catch (err) {
          this._log(`push_failed ${err}`, "error");
        }
      }
      if (!working) this._finishTurn(opId, turn);
    }

    // Rule 3: background assistant messages in this session (ONLY for primary bot or currently active bot)
    if ((isPrimaryBot || isActiveBot) && !working && sessionWechatTurns().length === 0 && assistantMsgs.length && !isFirstPoll) {
      const freshUserSeqs = new Set(userMsgs.map((u) => u.seq));
      for (const a of assistantMsgs) {
        if (pushedRule1Seqs.has(a.seq)) continue;
        if (Number(cursor.lastPushedSeq || 0) >= a.seq) continue;
        if (cursor.lastBackgroundSeq && a.seq <= cursor.lastBackgroundSeq) continue;
        const followingUser = [...freshUserSeqs].some((s) => s < a.seq);
        cursor.lastBackgroundSeq = a.seq;
        if (followingUser) {
          this._saveState(this.state);
          continue;
        }

        const decision = decidePush({ origin: "background" }, this.state, {
          pcActiveWindowSec: this.settings.pcActiveSilenceSec,
        });
        this._saveState(this.state);
        if (decision.push) {
          const raw = (a.body.blocks || [])
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n");
          const filtered = filterReplyText(raw);
          if (filtered && filtered.length < 4000) {
            const outText = this._formatBotText(filtered, { botKey, botName, sessionId, isHome, isActiveBot });
            const meta = { botKey, botName, sessionId, isHome };
            try {
              this._recordSentWechatMsg(outText, meta);
              await this.pushToOwner(outText, { meta });
              this._touchLastPushedSpeaker({ botKey, botName, sessionId, isHome });
              cursor.lastPushedSeq = Math.max(Number(cursor.lastPushedSeq || 0), a.seq);
              this._log(
                `push_background rule=3 reason=${decision.reason} bot=${botName || "-"} session=${sessionId.slice(0, 8)} seq=${a.seq}`,
              );
            } catch (err) {
              this._log(`push_background_failed ${err}`, "error");
            }
          }
        } else {
          this._log(`silent_background reason=${decision.reason} session=${sessionId.slice(0, 8)} seq=${a.seq}`);
        }
      }
    }

    // Advance session cursor
    if (items.length || isFirstPoll) {
      const maxSeq = items.reduce((m, it) => Math.max(m, Number(it.sequence || 0)), lastSeen);
      cursor.lastHistorySeq = maxSeq;
      cursor.lastHistoryEpoch = epoch;
      cursor.bootstrapped = true;
      if (isFirstPoll && !cursor.lastBackgroundSeq) {
        cursor.lastBackgroundSeq = maxSeq;
      }
      if (isFirstPoll && !cursor.lastPushedSeq) {
        cursor.lastPushedSeq = maxSeq;
      }
      if (isHome && isPrimaryBot) {
        this.state.lastHistorySeq = cursor.lastHistorySeq;
        this.state.lastHistoryEpoch = cursor.lastHistoryEpoch;
        this.state.historyBootstrapped = cursor.bootstrapped;
        this.state.lastBackgroundSeq = cursor.lastBackgroundSeq;
      }
      this._saveState(this.state);
    }

    this._sessionWorking.set(sessionId, Boolean(working));

    // Auto-drain any messages that were queued while this session was busy
    if (!working && sessionWechatTurns().length === 0 && this._queuedMessages.has(sessionId)) {
      await this._drainQueuedForSession(sessionId);
    }
  }

  /** Sync tracked sessions: primary bot (Home + /new), currently active bot, plus any in-flight turns on other bots. */
  async syncAllTrackedSessions({ trigger = "poll" } = {}) {
    if (this._syncAllLock) return this._syncAllLock;
    this._syncAllLock = (async () => {
      const synced = new Set();
      const primary = await this.getPrimaryBot({ refresh: true });
      const activeBot = await this.getActiveBot({ refresh: false });
      const activeKey = activeBot && !activeBot.missing ? activeBot.key : primary?.key || null;

      if (primary?.chatSessionId) {
        const isActive = primary.key === activeKey;
        synced.add(primary.chatSessionId);
        await this.syncSessionHistory(primary.chatSessionId, {
          orca: primary.orca,
          botKey: primary.key,
          botName: primary.name,
          isPrimaryBot: true,
          isActiveBot: isActive,
          isHome: true,
          sessionLabel: "Home Chat",
          trigger,
        });
        const primaryRouteId = this._getBotRouteSessionId(primary);
        if (primaryRouteId && primaryRouteId !== primary.chatSessionId) {
          synced.add(primaryRouteId);
          await this.syncSessionHistory(primaryRouteId, {
            orca: primary.orca,
            botKey: primary.key,
            botName: primary.name,
            isPrimaryBot: true,
            isActiveBot: isActive,
            isHome: false,
            sessionLabel: `/new 独立会话 (${primaryRouteId.slice(0, 8)}…)`,
            trigger,
          });
        }
      }

      if (activeBot && !activeBot.missing && activeBot.online && !activeBot.isPrimary) {
        if (activeBot.chatSessionId && !synced.has(activeBot.chatSessionId)) {
          synced.add(activeBot.chatSessionId);
          await this.syncSessionHistory(activeBot.chatSessionId, {
            orca: activeBot.orca,
            botKey: activeBot.key,
            botName: activeBot.name,
            isPrimaryBot: false,
            isActiveBot: true,
            isHome: true,
            sessionLabel: "Home Chat",
            trigger,
          });
        }
        const activeRouteId = this._getBotRouteSessionId(activeBot);
        if (activeRouteId && !synced.has(activeRouteId)) {
          synced.add(activeRouteId);
          await this.syncSessionHistory(activeRouteId, {
            orca: activeBot.orca,
            botKey: activeBot.key,
            botName: activeBot.name,
            isPrimaryBot: false,
            isActiveBot: true,
            isHome: false,
            sessionLabel: `/new 独立会话 (${activeRouteId.slice(0, 8)}…)`,
            trigger,
          });
        }
      }

      // Also finish any in-flight WeChat turns on bots we switched away from
      for (const turn of this._inFlightTurns.values()) {
        if (!turn.sessionId || synced.has(turn.sessionId)) continue;
        const turnOrca = this._resolveBotOrca(turn.botKey);
        if (!turnOrca) continue;
        synced.add(turn.sessionId);
        await this.syncSessionHistory(turn.sessionId, {
          orca: turnOrca,
          botKey: turn.botKey,
          botName: turn.botName,
          isPrimaryBot: Boolean(turn.isPrimaryBot),
          isActiveBot: turn.botKey === activeKey,
          isHome: turn.isHome !== false,
          sessionLabel: turn.isHome !== false ? "Home Chat" : `/new 独立会话 (${turn.sessionId.slice(0, 8)}…)`,
          trigger,
        });
      }

      // Also sync any sessions holding queued messages so they drain as soon as working becomes false
      for (const [qSid, q] of [...this._queuedMessages.entries()]) {
        if (!qSid || synced.has(qSid)) continue;
        const qOrca = q.targetBot?.orca || this._resolveBotOrca(q.targetBot?.key);
        if (!qOrca) continue;
        synced.add(qSid);
        await this.syncSessionHistory(qSid, {
          orca: qOrca,
          botKey: q.targetBot?.key,
          botName: q.targetBot?.name,
          isPrimaryBot: Boolean(q.targetBot?.isPrimary),
          isActiveBot: q.targetBot?.key === activeKey,
          isHome: q.isTargetHome !== false,
          sessionLabel: q.isTargetHome !== false ? "Home Chat" : `/new 独立会话 (${qSid.slice(0, 8)}…)`,
          trigger,
        });
      }
    })();
    try {
      await this._syncAllLock;
    } finally {
      this._syncAllLock = null;
    }
  }

  /** Backward-compatible single poll method (syncs tracked sessions). */
  async pollOrcaOnce(opts = {}) {
    await this.syncAllTrackedSessions({ trigger: opts.trigger || "poll" });
  }

  /** Handle real-time event emitted from `agentSession.subscribeTurnCompletions`. */
  async handleOrcaWsEvent(ev, { envName = "local" } = {}) {
    if (!ev || typeof ev !== "object") return;
    if (ev.type !== "completion" && ev.type !== "prompt") return;

    const sid = ev.type === "completion" ? ev.completion?.sessionId : ev.prompt?.sessionId;
    if (!sid) return;
    const trigger = ev.type === "prompt" ? "ws_prompt" : "ws_completion";

    const activeBot = await this.getActiveBot({ refresh: false });
    const activeKey = activeBot && !activeBot.missing ? activeBot.key : null;

    // 1. Primary local bot match
    if (envName === "local") {
      let primary = await this.getPrimaryBot({ refresh: false });
      let primaryRouteId = primary ? this._getBotRouteSessionId(primary) : this.state.activeRouteSessionId;
      if (sid !== primary?.chatSessionId && sid !== primaryRouteId) {
        // Check if Home Chat rotated via new-chat
        primary = await this.getPrimaryBot({ refresh: true });
        primaryRouteId = primary ? this._getBotRouteSessionId(primary) : this.state.activeRouteSessionId;
      }
      if (primary && (sid === primary.chatSessionId || sid === primaryRouteId)) {
        const isHome = sid === primary.chatSessionId;
        await this.syncSessionHistory(sid, {
          orca: primary.orca,
          botKey: primary.key,
          botName: primary.name,
          isPrimaryBot: true,
          isActiveBot: !activeKey || primary.key === activeKey,
          isHome,
          sessionLabel: isHome ? "Home Chat" : `/new 独立会话 (${sid.slice(0, 8)}…)`,
          trigger,
        });
        return;
      }
    }

    // 2. Active non-primary bot match (same host or paired remote host)
    if (activeBot && !activeBot.missing && activeBot.envName === envName) {
      const activeRouteId = this._getBotRouteSessionId(activeBot);
      if (sid === activeBot.chatSessionId || sid === activeRouteId) {
        const isHome = sid === activeBot.chatSessionId;
        await this.syncSessionHistory(sid, {
          orca: activeBot.orca,
          botKey: activeBot.key,
          botName: activeBot.name,
          isPrimaryBot: activeBot.isPrimary,
          isActiveBot: true,
          isHome,
          sessionLabel: isHome ? "Home Chat" : `/new 独立会话 (${sid.slice(0, 8)}…)`,
          trigger,
        });
        return;
      }
    }

    // 3. In-flight WeChat turn match on a bot the user switched away from (or temp-quoted turn)
    for (const turn of this._inFlightTurns.values()) {
      if (turn.sessionId === sid && (turn.envName || "local") === envName) {
        await this.syncSessionHistory(sid, {
          orca: this._resolveBotOrca(turn.botKey),
          botKey: turn.botKey,
          botName: turn.botName,
          isPrimaryBot: Boolean(turn.isPrimaryBot),
          isActiveBot: turn.botKey === activeKey,
          isHome: turn.isHome !== false,
          sessionLabel: turn.isHome !== false ? "Home Chat" : `/new 独立会话 (${sid.slice(0, 8)}…)`,
          trigger,
        });
        return;
      }
    }

    // 4. Queued message waiting for this session to finish (e.g. PC-started turn or switched-away bot)
    const queued = this._queuedMessages.get(sid);
    if (queued && (queued.targetBot?.envName || "local") === envName) {
      await this.syncSessionHistory(sid, {
        orca: queued.targetBot?.orca || this._resolveBotOrca(queued.targetBot?.key),
        botKey: queued.targetBot?.key,
        botName: queued.targetBot?.name,
        isPrimaryBot: Boolean(queued.targetBot?.isPrimary),
        isActiveBot: queued.targetBot?.key === activeKey,
        isHome: queued.isTargetHome !== false,
        sessionLabel: queued.isTargetHome !== false ? "Home Chat" : `/new 独立会话 (${sid.slice(0, 8)}…)`,
        trigger,
      });
    }
  }

  async _getTypingTicket(userId, { forceRefresh = false } = {}) {
    const wc = this.ensureWeixin();
    if (!wc || typeof wc.getConfig !== "function") return null;
    const now = Date.now();
    const cached = this._typingTickets.get(userId);
    if (!forceRefresh && cached?.ticket && now - cached.fetchedAt < 600_000) {
      return cached.ticket;
    }
    const ctx = this.contextTokenFor(userId) || "";
    const resp = await wc.getConfig({ ilinkUserId: userId, contextToken: ctx });
    if (resp?.typing_ticket) {
      this._typingTickets.set(userId, { ticket: resp.typing_ticket, fetchedAt: now });
      return resp.typing_ticket;
    }
    return null;
  }

  async _sendTypingPulse(userId, status) {
    const wc = this.ensureWeixin();
    if (!wc || typeof wc.getConfig !== "function" || typeof wc.sendTyping !== "function" || !userId) return;
    try {
      let ticket = await this._getTypingTicket(userId);
      if (!ticket) return;
      let resp = await wc.sendTyping({ ilinkUserId: userId, typingTicket: ticket, status });
      if (resp?.ret != null && Number(resp.ret) !== 0) {
        ticket = await this._getTypingTicket(userId, { forceRefresh: true });
        if (!ticket) return;
        await wc.sendTyping({ ilinkUserId: userId, typingTicket: ticket, status });
      }
    } catch (err) {
      this._log(`wechat_typing_error status=${status} err=${err.message}`, "warn");
    }
  }

  _hasActiveTypingTurns() {
    if (this._pendingCoalesce.size > 0 || this._queuedMessages.size > 0) return true;
    for (const t of this._inFlightTurns.values()) {
      if (!t.pushedSeq) return true;
    }
    return false;
  }

  _startTyping(userId) {
    if (this._closing || !userId) return;
    const wc = this.ensureWeixin();
    if (!wc || typeof wc.getConfig !== "function" || typeof wc.sendTyping !== "function") return;
    this._typingUserId = userId;
    this._typingStartedAt = Date.now();
    this._sendTypingPulse(userId, 1).catch(() => {});
    if (this._typingTimer) return;
    const intervalMs = Number(this._loadSettings().typingKeepaliveMs ?? DEFAULTS.typingKeepaliveMs ?? 5000);
    if (intervalMs <= 0) return;
    this._typingTimer = setInterval(() => {
      if (this._closing || !this._hasActiveTypingTurns() || Date.now() - this._typingStartedAt > 300_000) {
        this._stopTyping();
        return;
      }
      if (this._typingUserId) {
        this._sendTypingPulse(this._typingUserId, 1).catch(() => {});
      }
    }, intervalMs);
    if (typeof this._typingTimer.unref === "function") {
      this._typingTimer.unref();
    }
  }

  _stopTyping() {
    if (this._typingTimer) {
      clearInterval(this._typingTimer);
      this._typingTimer = null;
    }
    const uid = this._typingUserId;
    this._typingUserId = null;
    if (uid) {
      this._sendTypingPulse(uid, 2).catch(() => {});
    }
  }

  _maybeStopTyping() {
    if (!this._hasActiveTypingTurns()) {
      this._stopTyping();
    }
  }

  _finishTurn(opId, turn) {
    if (turn.ackTimer) clearTimeout(turn.ackTimer);
    this._inFlightTurns.delete(opId);
    this._maybeStopTyping();
  }

  _currentFallbackIntervalMs() {
    if (this.orcaWs?.subscribed) {
      return Number(this.settings.orcaFallbackPollIntervalMs || 60_000);
    }
    return Number(this.settings.orcaDisconnectedPollIntervalMs || 5_000);
  }

  _scheduleOrcaPoll(delayMs = this._currentFallbackIntervalMs()) {
    if (this._closing || !this.running) return;
    if (this._orcaTimer) clearTimeout(this._orcaTimer);
    this._orcaTimer = setTimeout(() => {
      this._orcaTimer = null;
      this.syncAllTrackedSessions({ trigger: "fallback_poll" })
        .catch((err) => this._log(`orca_poll_error ${err}`, "error"))
        .finally(() => this._scheduleOrcaPoll());
    }, delayMs);
  }

  /** WeChat getupdates long-poll loop with exponential backoff. */
  async wechatPollLoop() {
    while (this.running && !this._closing) {
      const wc = this.ensureWeixin();
      if (!wc) {
        await sleep(2000);
        continue;
      }
      try {
        const resp = await wc.getUpdates({ get_updates_buf: this.state.getUpdatesBuf || "" });
        this._backoffMs = 1000;
        if (isAuthFailure(resp)) {
          this.markAuthInvalid(new Error(`getupdates ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg || ""}`));
          await sleep(5000);
          continue;
        }
        this.markAuthOk();
        if (typeof resp.get_updates_buf === "string") {
          this.state.getUpdatesBuf = resp.get_updates_buf;
          this._saveState(this.state);
        }
        for (const msg of resp.msgs || []) {
          if (msg.message_type != null && Number(msg.message_type) !== 1) continue;
          try {
            await this.handleInboundMessage(msg);
          } catch (err) {
            this._log(`inbound_error ${err}`, "error");
          }
        }
      } catch (err) {
        if (isAuthFailure(err?.resp)) {
          this.markAuthInvalid(err);
        } else {
          this._log(`wechat_poll_error ${err}`, "error");
        }
        this._backoffMs = Math.min(this._backoffMs * 2, 60_000);
        await sleep(this._backoffMs);
      }
      await sleep(200);
    }
  }

  _startOrcaWs() {
    if (this.orcaWs) {
      this.orcaWs.start();
      return;
    }
    const opts = {
      orcaClient: this.ensureOrca(),
      log: this._log,
      onConnected: ({ reconnected, deviceId }) => {
        this._log(`orca_ws_connected reconnected=${reconnected} deviceId=${deviceId || "-"}`);
        this._scheduleOrcaPoll(this._currentFallbackIntervalMs());
        this.syncAllTrackedSessions({ trigger: reconnected ? "ws_reconnect" : "ws_connect" }).catch((err) =>
          this._log(`orca_ws_sync_error ${err.message}`, "error"),
        );
      },
      onDisconnected: ({ code, reason }) => {
        this._log(`orca_ws_disconnected code=${code} reason=${reason || ""}`, "warn");
        this._scheduleOrcaPoll(this._currentFallbackIntervalMs());
      },
      onEvent: (ev) => {
        this.handleOrcaWsEvent(ev).catch((err) => this._log(`orca_ws_event_error ${err.message}`, "error"));
      },
    };
    this.orcaWs = this._createOrcaWs ? this._createOrcaWs(opts) : new OrcaWsClient(opts);
    this.orcaWs.start();
  }

  _startRemoteRuntimes() {
    if (this.settings.includePairedEnvironments === false) return;
    let envs = [];
    try {
      envs = this._loadEnvironments() || [];
    } catch (err) {
      this._log(`load_environments_failed ${err.message}`, "warn");
      return;
    }
    for (const env of envs) {
      if (this._remoteRuntimes.has(env.name)) continue;
      const rt = { env, ws: null, orca: null, bots: [] };
      const wsOpts = {
        resolveDevice: () => {
          const latest = (this._loadEnvironments() || []).find((e) => e.name === env.name) || env;
          return {
            deviceId: latest.pairedDeviceId || null,
            deviceToken: latest.deviceToken,
            endpoint: latest.endpoint,
            publicKeyB64: latest.publicKeyB64,
            scope: "runtime",
          };
        },
        log: (m, lvl) => this._log(`[env:${env.name}] ${m}`, lvl),
        onConnected: async ({ reconnected }) => {
          try {
            const bots = await rt.orca.listBots();
            if (Array.isArray(bots)) {
              rt.bots = bots;
            }
            this._log(
              `orca_remote_connected env=${env.name} reconnected=${reconnected} bots=[${(rt.bots || []).map((b) => b.name).join(",")}]`,
            );
            // If active bot belongs to this remote env, sync its tracked session
            if (this.state.activeBotKey && this.state.activeBotKey.startsWith(`${env.name}:`)) {
              this.syncAllTrackedSessions({ trigger: reconnected ? "ws_reconnect" : "ws_connect" }).catch((err) =>
                this._log(`orca_remote_sync_error env=${env.name} err=${err.message}`, "error"),
              );
            }
          } catch (err) {
            this._log(`orca_remote_bots_list_failed env=${env.name} err=${err.message}`, "warn");
          }
        },
        onDisconnected: ({ code, reason }) => {
          this._log(`orca_remote_disconnected env=${env.name} code=${code} reason=${reason || ""}`, "warn");
        },
        onEvent: (ev) => {
          this.handleOrcaWsEvent(ev, { envName: env.name }).catch((err) =>
            this._log(`orca_remote_event_error env=${env.name} err=${err.message}`, "error"),
          );
        },
      };
      rt.ws = this._createRemoteWs ? this._createRemoteWs(env, wsOpts) : new OrcaWsClient(wsOpts);
      rt.orca = new OrcaClient({
        envName: env.name,
        isRemote: true,
        callFn: (method, params, timeoutMs) => rt.ws.call(method, params, timeoutMs),
      });
      this._remoteRuntimes.set(env.name, rt);
      rt.ws.start();
    }
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this._closing = false;
    ensureDirs();
    ensureInbox();
    cleanupInbox(this.settings.inboxRetentionDays);

    try {
      const h = await this.ensureOrca().resolveHomeChat();
      this._log(`orca_ok bot=${h.name} home=${h.chatSessionId}`);
    } catch (err) {
      this._log(`orca_connect_failed ${err}`, "error");
    }

    // Start local WebSocket E2EE subscription + paired remote Orca runtimes + 60s safety fallback
    this._startOrcaWs();
    this._startRemoteRuntimes();
    this._scheduleOrcaPoll(this._currentFallbackIntervalMs());

    // HTTP server always starts
    this.http = await startHttpServer(this, {
      host: this.settings.httpHost,
      port: this.settings.httpPort,
    });
    this._log(`http_listen http://${this.settings.httpHost}:${this.settings.httpPort}`);

    // WeChat loops only when logged in; otherwise awaiting_qr_login healthy state
    if (this.creds?.WEIXIN_TOKEN) {
      this.ensureWeixin();
      try {
        await this.ensureWeixin().notifyStart();
      } catch {
        /* ignore */
      }
      this.wechatPollLoop().catch((e) => this._log(`wechat_loop_crash ${e}`, "error"));
    } else {
      this._log("awaiting_qr_login — HTTP + Orca ready; run wechat-login to enable WeChat I/O");
      this._credWatch = setInterval(() => {
        const c = loadCredentials();
        if (c?.WEIXIN_TOKEN) {
          clearInterval(this._credWatch);
          this._log("credentials_detected — starting WeChat loops");
          this.creds = c;
          this.ensureWeixin();
          this.wechatPollLoop().catch((e) => this._log(`wechat_loop_crash ${e}`, "error"));
        }
      }, 3000);
    }

    this._cleanupTimer = setInterval(() => {
      try {
        const n = cleanupInbox(this.settings.inboxRetentionDays);
        if (n) this._log(`inbox_cleanup removed=${n}`);
      } catch {
        /* ignore */
      }
    }, 3600_000);
  }

  async stop() {
    this._closing = true;
    this.running = false;
    if (this._orcaTimer) {
      clearTimeout(this._orcaTimer);
      this._orcaTimer = null;
    }
    if (this._credWatch) {
      clearInterval(this._credWatch);
      this._credWatch = null;
    }
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    for (const b of this._pendingCoalesce.values()) {
      if (b.timer) clearTimeout(b.timer);
    }
    this._pendingCoalesce.clear();
    this._queuedMessages.clear();
    this._sessionWorking.clear();
    for (const t of this._inFlightTurns.values()) {
      if (t.ackTimer) clearTimeout(t.ackTimer);
    }
    this._inFlightTurns.clear();
    this._stopTyping();
    this.orcaWs?.stop();
    for (const rt of this._remoteRuntimes.values()) {
      try {
        rt.ws?.stop();
      } catch {
        /* ignore */
      }
    }
    this._remoteRuntimes.clear();
    try {
      await this.wc?.notifyStop();
    } catch {
      /* ignore */
    }
    if (this.http) {
      await new Promise((r) => this.http.close(r));
      this.http = null;
    }
    this._log("bridge_stopped");
  }

  /** Health payload for GET /health */
  health() {
    const auth = this.authStatus();
    const remoteRuntimes = {};
    for (const [envName, rt] of this._remoteRuntimes.entries()) {
      const st = rt.ws?.status ? rt.ws.status() : { connected: false, subscribed: false, mode: "disabled" };
      remoteRuntimes[envName] = {
        connected: st.connected,
        subscribed: st.subscribed,
        mode: st.mode,
        endpoint: st.endpoint || rt.env?.endpoint || null,
        bots: (rt.bots || []).map((b) => ({ id: b.id, name: b.name, paused: !!b.paused })),
        lastError: st.lastError || null,
      };
    }
    return {
      ok: true,
      status: auth.state,
      auth: auth.state,
      authDetail: auth.detail || null,
      orca: {
        connected: !!this.orca,
        homeChatId: this.orca?._homeCache?.chatSessionId || null,
        botId: this.orca?._homeCache?.botId || null,
        activeBotKey: this.state.activeBotKey || null,
        activeRouteSessionId: this.state.activeRouteSessionId || null,
        pendingPrompts: this._pendingPrompts.size,
        ws: this.orcaWs
          ? this.orcaWs.status()
          : { connected: false, subscribed: false, mode: "disabled" },
        remoteRuntimes,
      },
      wechat: {
        loggedIn: !!this.creds?.WEIXIN_TOKEN,
        accountId: this.creds?.WEIXIN_ACCOUNT_ID || null,
        targetUser: this.targetUser(),
        allowedSenders: this._loadSettings().allowedSenders || [],
        stickerBindingsCount: (this._loadSettings().stickerBindings || []).length,
      },
      mute: {
        muted: isMuted(this.state),
        mutedUntil: this.state.mutedUntil || 0,
      },
      lastPcActiveAt: this.state.lastPcActiveAt || 0,
      inFlightTurns: this._inFlightTurns.size,
      pendingCoalesce: this._pendingCoalesce.size,
      queuedMessages: [...this._queuedMessages.values()].reduce((sum, q) => sum + (q.entries?.length || 0), 0),
      http: { host: this.settings.httpHost, port: this.settings.httpPort },
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
    };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
