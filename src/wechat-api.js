import { createHash, randomBytes } from "node:crypto";

const CHANNEL_VERSION = "1.0.0";
const ILINK_APP_ID = "bot";
const DEFAULT_BOT_AGENT = "WeixinOrcaBridge";

function buildClientVersion(version) {
  const parts = version.split(".").map((p) => parseInt(p, 10) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

const ILINK_APP_CLIENT_VERSION = buildClientVersion(CHANNEL_VERSION);

function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

function commonHeaders() {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
}

function authHeaders(token) {
  const h = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...commonHeaders(),
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function redactToken(t) {
  if (!t || typeof t !== "string" || t.length < 8) return "***";
  return `${t.slice(0, 4)}***${t.slice(-4)}`;
}

/** Preserve large uint64 id fields as strings. */
export function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  const LOSSLESS = new Set(["message_id", "msg_id", "svr_id"]);
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;
    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

export class WeixinApiError extends Error {
  constructor(message, { status, ret, errcode, errmsg, endpoint } = {}) {
    super(message);
    this.name = "WeixinApiError";
    this.status = status;
    this.ret = ret;
    this.errcode = errcode;
    this.errmsg = errmsg;
    this.endpoint = endpoint;
  }
}

/** Error codes that mean login/token invalid. */
export const AUTH_FAIL_RETS = new Set([-14, -2, -3, -5, 401, 403]);

export function isAuthFailure(resp) {
  if (!resp || typeof resp !== "object") return false;
  const ret = resp.ret;
  const errcode = resp.errcode;
  if (ret !== undefined && AUTH_FAIL_RETS.has(Number(ret))) return true;
  if (errcode !== undefined && AUTH_FAIL_RETS.has(Number(errcode))) return true;
  return false;
}

export class WeixinClient {
  constructor({ baseUrl, token, cdnBaseUrl, timeoutMs = 15000, longPollTimeoutMs = 35000, log = console } = {}) {
    this.baseUrl = baseUrl || "https://ilinkai.weixin.qq.com";
    this.token = token;
    this.cdnBaseUrl = cdnBaseUrl || "https://novac2c.cdn.weixin.qq.com/c2c";
    this.timeoutMs = timeoutMs;
    this.longPollTimeoutMs = longPollTimeoutMs;
    this.log = log;
  }

  setToken(token) {
    this.token = token;
  }

  async get(endpoint, { timeoutMs, label = "GET" } = {}) {
    const base = ensureTrailingSlash(this.baseUrl);
    const url = new URL(endpoint, base);
    const controller = new AbortController();
    const t = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, { method: "GET", headers: commonHeaders(), signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new WeixinApiError(`${label} HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status, endpoint });
      return text;
    } finally {
      if (t) clearTimeout(t);
    }
  }

  async post(endpoint, body, { timeoutMs, label = "POST", token = this.token } = {}) {
    const base = ensureTrailingSlash(this.baseUrl);
    const url = new URL(endpoint, base);
    const controller = new AbortController();
    const t = timeoutMs != null ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: authHeaders(token),
        body: typeof body === "string" ? body : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new WeixinApiError(`${label} HTTP ${res.status}: ${text.slice(0, 300)}`, {
          status: res.status,
          endpoint,
        });
      }
      return text;
    } finally {
      if (t) clearTimeout(t);
    }
  }

  baseInfo() {
    return {
      channel_version: CHANNEL_VERSION,
      bot_agent: DEFAULT_BOT_AGENT,
    };
  }

  async fetchQrCode({ botType = "3", localTokenList = [] } = {}) {
    const raw = await this.post(
      `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      { local_token_list: localTokenList },
      { label: "fetchQrCode", timeoutMs: 15000 },
    );
    return JSON.parse(raw);
  }

  async pollQrStatus(qrcode, { verifyCode, timeoutMs = 35000, baseUrl } = {}) {
    const base = ensureTrailingSlash(baseUrl || this.baseUrl);
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
    try {
      const raw = await this.get(endpoint, { timeoutMs, label: "pollQrStatus" });
      return JSON.parse(raw);
    } catch (err) {
      if (err?.name === "AbortError") return { status: "wait" };
      return { status: "wait", _networkError: String(err) };
    }
  }

  async getUpdates({ get_updates_buf = "", timeoutMs } = {}) {
    const raw = await this.post(
      "ilink/bot/getupdates",
      { get_updates_buf, base_info: this.baseInfo() },
      { timeoutMs: timeoutMs ?? this.longPollTimeoutMs, label: "getUpdates" },
    );
    return parseWeixinApiJson(raw);
  }

  async sendMessage({ msg }) {
    const raw = await this.post(
      "ilink/bot/sendmessage",
      { msg, base_info: this.baseInfo() },
      { label: "sendMessage", timeoutMs: this.timeoutMs },
    );
    const resp = parseWeixinApiJson(raw);
    if (resp.ret != null && Number(resp.ret) !== 0) {
      const err = new WeixinApiError(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`, {
        ret: Number(resp.ret),
        errmsg: resp.errmsg,
        endpoint: "ilink/bot/sendmessage",
      });
      err.resp = resp;
      throw err;
    }
    return resp;
  }

  async getConfig({ ilinkUserId, contextToken = "", timeoutMs = 10000 }) {
    const body = { ilink_user_id: ilinkUserId, base_info: this.baseInfo() };
    if (contextToken) body.context_token = contextToken;
    const raw = await this.post("ilink/bot/getconfig", body, { label: "getConfig", timeoutMs });
    return parseWeixinApiJson(raw);
  }

  async sendTyping({ ilinkUserId, typingTicket, status = 1, timeoutMs = 10000 }) {
    const raw = await this.post(
      "ilink/bot/sendtyping",
      {
        ilink_user_id: ilinkUserId,
        typing_ticket: typingTicket,
        status,
        base_info: this.baseInfo(),
      },
      { label: "sendTyping", timeoutMs },
    );
    return parseWeixinApiJson(raw);
  }

  async getUploadUrl(params) {
    const raw = await this.post(
      "ilink/bot/getuploadurl",
      { ...params, base_info: this.baseInfo() },
      { label: "getUploadUrl" },
    );
    return JSON.parse(raw);
  }

  async notifyStart() {
    try {
      await this.post("ilink/bot/msg/notifystart", { base_info: this.baseInfo() }, { label: "notifyStart" });
    } catch {
      /* non-fatal */
    }
  }

  async notifyStop() {
    try {
      await this.post("ilink/bot/msg/notifystop", { base_info: this.baseInfo() }, { label: "notifyStop" });
    } catch {
      /* non-fatal */
    }
  }
}

export { redactToken };
