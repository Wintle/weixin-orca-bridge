import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();

export const PATHS = {
  configDir: process.env.WEIXIN_BRIDGE_CONFIG_DIR || path.join(HOME, ".config/weixin-orca-bridge"),
  credentials: process.env.WEIXIN_BRIDGE_CREDENTIALS || path.join(HOME, ".config/weixin-orca-bridge/credentials.json"),
  settings: process.env.WEIXIN_BRIDGE_SETTINGS || path.join(HOME, ".config/weixin-orca-bridge/settings.json"),
  state: process.env.WEIXIN_BRIDGE_STATE || path.join(HOME, ".config/weixin-orca-bridge/state.json"),
  auditLog: process.env.WEIXIN_BRIDGE_AUDIT || path.join(HOME, ".config/weixin-orca-bridge/audit.log"),
  inbox: process.env.WEIXIN_BRIDGE_INBOX || path.join(HOME, ".config/weixin-orca-bridge/inbox"),
  orcaRuntime: process.env.ORCA_RUNTIME_JSON || path.join(HOME, ".orca/orca-runtime.json"),
  orcaEnvironments: process.env.ORCA_ENVIRONMENTS_JSON || path.join(HOME, ".orca/orca-environments.json"),
  orcaDevice: process.env.WEIXIN_BRIDGE_ORCA_DEVICE || path.join(HOME, ".config/weixin-orca-bridge/orca-device.json"),
  logs: process.env.WEIXIN_BRIDGE_LOG_DIR || path.join(HOME, ".config/weixin-orca-bridge/logs"),
  qrExport: process.env.WEIXIN_BRIDGE_QR_DIR || path.join(HOME, ".config/weixin-orca-bridge/qr"),
};

export const DEFAULTS = {
  baseUrl: "https://ilinkai.weixin.qq.com",
  cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
  botType: "3",
  httpHost: "127.0.0.1",
  httpPort: 18790,
  /** primary bot name; null = auto-pick the first online non-paused bot (override in settings.json) */
  botName: null,
  allowedSenders: [],
  /** Push rules */
  pcActiveSilenceSec: 600,
  /** text ack bubble disabled by default (replaced by native WeChat sendTyping top-bar indicator) */
  ackThresholdMs: 0,
  /** refresh interval for native WeChat "typing..." top-bar indicator (ms) */
  typingKeepaliveMs: 5000,
  /** inbound message debounce coalescing window (ms); 0 disables coalescing */
  inboundCoalesceMs: 5000,
  /** hard cap from first buffered message before forcing flush (ms) */
  inboundCoalesceMaxMs: 20000,
  /** when target session is busy, queue inbound messages instead of interrupting by default */
  queueWhenBusy: true,
  /** standalone icons/emojis that trigger immediate interrupt + send when replying (or quoting a queued message) */
  rushIcons: ["⏩", "⏭", "❗", "‼️"],
  /** long-poll */
  longPollTimeoutMs: 35000,
  /** inbox retention days */
  inboxRetentionDays: 7,
  /** max single WeChat text segment */
  maxSegmentChars: 1800,
  /** max outbound file size (bytes) allowed by /send & CDN upload; <= 0 disables */
  maxSendFileBytes: 100 * 1024 * 1024,
  /** legacy poll interval field (kept for compatibility) */
  orcaPollIntervalMs: 4000,
  /** low-frequency safety fallback poll interval while WS is subscribed (ms) */
  orcaFallbackPollIntervalMs: 60000,
  /** temporary fallback poll interval while WS is disconnected (ms) */
  orcaDisconnectedPollIntervalMs: 5000,
  /** custom sticker bindings saved by user */
  stickerBindings: [],
  /** max dHash Hamming distance (out of 64 bits) */
  stickerDhashThreshold: 8,
  /** /bind wizard timeout (ms) */
  bindWizardTtlMs: 120000,
  /** auto-discover paired Orca servers from ~/.orca/orca-environments.json for multi-bot switching */
  includePairedEnvironments: true,
  /** display icons for bot badges — fully configured via settings.json; default badge icon is 🤖 */
  botIcons: {},
  /** repeat bot header badge for same bot+session only after this silence gap (ms) */
  botBadgeRepeatGapMs: 600_000,
};

export function ensureDirs() {
  for (const d of [PATHS.configDir, PATHS.logs, PATHS.qrExport, PATHS.inbox]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function loadJson(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function saveJson(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* best effort */
  }
}

export function loadCredentials() {
  return loadJson(PATHS.credentials, null);
}

export function saveCredentials(creds) {
  saveJson(PATHS.credentials, creds, 0o600);
}

export function loadSettings() {
  const s = loadJson(PATHS.settings, {});
  return {
    ...DEFAULTS,
    ...s,
    botIcons: { ...DEFAULTS.botIcons, ...(s.botIcons && typeof s.botIcons === "object" ? s.botIcons : {}) },
    allowedSenders: Array.isArray(s.allowedSenders) ? s.allowedSenders : DEFAULTS.allowedSenders,
    stickerBindings: Array.isArray(s.stickerBindings) ? s.stickerBindings : DEFAULTS.stickerBindings,
  };
}

export function saveSettings(settings) {
  saveJson(PATHS.settings, settings, 0o600);
}

export function loadOrcaDevice() {
  return loadJson(PATHS.orcaDevice, null);
}

export function saveOrcaDevice(device) {
  saveJson(PATHS.orcaDevice, device, 0o600);
}

/**
 * Load paired remote Orca environments (read-only) from ~/.orca/orca-environments.json.
 * Never logs or exposes credentials; returns sanitized entries with ws endpoint info.
 */
export function loadOrcaEnvironments(filePath = PATHS.orcaEnvironments) {
  const data = loadJson(filePath, null);
  const envs = Array.isArray(data?.environments) ? data.environments : [];
  const out = [];
  for (const env of envs) {
    if (!env || typeof env !== "object" || !env.name) continue;
    const endpoints = Array.isArray(env.endpoints) ? env.endpoints : [];
    const preferred =
      endpoints.find((ep) => ep?.id && ep.id === env.preferredEndpointId && ep.kind === "websocket") ||
      endpoints.find((ep) => ep?.kind === "websocket" && ep.endpoint && ep.deviceToken && ep.publicKeyB64);
    if (!preferred?.endpoint || !preferred?.deviceToken || !preferred?.publicKeyB64) continue;
    out.push({
      id: env.id || env.name,
      name: String(env.name),
      runtimeId: env.runtimeId || null,
      pairedDeviceId: env.pairedDeviceId || null,
      endpoint: preferred.endpoint,
      deviceToken: preferred.deviceToken,
      publicKeyB64: preferred.publicKeyB64,
    });
  }
  return out;
}

export function loadState() {
  const defaults = {
    getUpdatesBuf: "",
    lastPcActiveAt: 0,
    mutedUntil: 0,
    wechatMsgIds: [],
    contextTokens: {},
    activeBotKey: null,
    activeRouteSessionId: null,
    activeRouteSessionByBot: {},
    lastFence: null,
    authStatus: "unknown",
    authError: null,
    lastHistorySeq: 0,
    lastHistoryEpoch: null,
    historyBootstrapped: false,
    lastBackgroundSeq: 0,
    sessionCursors: {},
    notifiedPromptKeys: [],
    sentWechatMsgs: [],
    lastPushedSpeaker: null,
  };
  const loaded = loadJson(PATHS.state, null);
  if (!loaded || typeof loaded !== "object") return defaults;
  return {
    ...defaults,
    ...loaded,
    activeRouteSessionByBot:
      loaded.activeRouteSessionByBot && typeof loaded.activeRouteSessionByBot === "object"
        ? loaded.activeRouteSessionByBot
        : {},
    sessionCursors: loaded.sessionCursors && typeof loaded.sessionCursors === "object" ? loaded.sessionCursors : {},
    notifiedPromptKeys: Array.isArray(loaded.notifiedPromptKeys) ? loaded.notifiedPromptKeys : [],
    sentWechatMsgs: Array.isArray(loaded.sentWechatMsgs) ? loaded.sentWechatMsgs : [],
  };
}

export function saveState(state) {
  saveJson(PATHS.state, state, 0o600);
}
