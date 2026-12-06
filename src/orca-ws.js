import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { loadOrcaDevice, saveOrcaDevice } from "./config.js";
import { resolveTransport } from "./orca-rpc.js";

const MAX_LEGACY_SEALED_B64_LEN = Math.ceil((4 * 1024 * 1024 + 40) / 3) * 4;

export const DEFAULT_WS_CLIENT_CAPABILITIES = [
  "agent-session.structured.v1",
  "agent-session.structured.registered-agents.v1",
  "agent-session.structured.claude.v1",
  "agent-session.structured.pi-dialogs.v1",
  "agent-session.current-requests.v1",
  "agent-session.snapshot-catch-up.v1",
  "agent-session.question-answers.v1",
  "agent-session.options.optional-model.v1",
];

function decodeBase64UrlToString(b64u) {
  const norm = String(b64u).replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (norm.length % 4)) % 4;
  return Buffer.from(norm + "=".repeat(padLen), "base64").toString("utf8");
}

function decodePublicKey32(b64) {
  if (typeof b64 !== "string" || !b64 || b64.length > 64) {
    throw new Error("Invalid host public key encoding");
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length !== 32) {
    throw new Error(`Invalid host public key length: expected 32 bytes, got ${buf.length}`);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Parse `orca://pair?code=<base64url(JSON)>` (or `#code=...`) emitted by `pairing.createOffer`.
 */
export function decodePairingUrl(pairingUrl) {
  if (typeof pairingUrl !== "string" || !pairingUrl.trim()) {
    throw new Error("Empty pairingUrl");
  }
  let code = null;
  try {
    const url = new URL(pairingUrl);
    code = url.searchParams.get("code");
    if (!code && url.hash) {
      const hashStr = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
      const hp = new URLSearchParams(hashStr);
      code = hp.get("code") || (hashStr && !hashStr.includes("=") ? hashStr : null);
    }
  } catch (err) {
    throw new Error(`Invalid pairingUrl: ${err.message}`);
  }
  if (!code) {
    throw new Error("pairingUrl missing code parameter");
  }
  let parsed;
  try {
    parsed = JSON.parse(decodeBase64UrlToString(code));
  } catch (err) {
    throw new Error(`Failed to decode pairing payload: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.deviceToken !== "string" || !parsed.deviceToken) {
    throw new Error("Pairing payload missing deviceToken");
  }
  if (typeof parsed.publicKeyB64 !== "string" || !parsed.publicKeyB64) {
    throw new Error("Pairing payload missing publicKeyB64");
  }
  decodePublicKey32(parsed.publicKeyB64);
  return {
    v: parsed.v ?? 1,
    endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : null,
    deviceToken: parsed.deviceToken,
    publicKeyB64: parsed.publicKeyB64,
    pairedDeviceId: parsed.pairedDeviceId || null,
    scope: parsed.scope || "runtime",
  };
}

/** Generate X25519 keypair for legacy Orca WS E2EE handshake. */
export function generateE2eeKeyPair() {
  return nacl.box.keyPair();
}

export function encodePublicKeyB64(publicKey) {
  return Buffer.from(publicKey).toString("base64");
}

/** Derive NaCl Box shared precomputed key from client secret key and host base64 pubkey. */
export function deriveSharedKey(clientSecretKey, hostPublicKeyB64) {
  const hostPub = decodePublicKey32(hostPublicKeyB64);
  return nacl.box.before(hostPub, clientSecretKey);
}

/** Seal UTF-8 text as base64(nonce(24) || nacl.box.after) matching orcad `FZt`/`pXr`. */
export function sealLegacyText(text, sharedKey) {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const msg = new TextEncoder().encode(String(text));
  const boxed = nacl.box.after(msg, nonce, sharedKey);
  const out = new Uint8Array(nonce.length + boxed.length);
  out.set(nonce);
  out.set(boxed, nonce.length);
  return Buffer.from(out).toString("base64");
}

/** Open base64(nonce(24) || box) matching orcad `xjo`/`mXr`. Returns null if invalid. */
export function openLegacyText(b64, sharedKey) {
  if (typeof b64 !== "string" || !b64 || b64.length > MAX_LEGACY_SEALED_B64_LEN) return null;
  let buf;
  try {
    const raw = Buffer.from(b64, "base64");
    buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } catch {
    return null;
  }
  const minLen = nacl.box.nonceLength + nacl.box.overheadLength;
  if (buf.length < minLen) return null;
  const nonce = buf.subarray(0, nacl.box.nonceLength);
  const cipher = buf.subarray(nacl.box.nonceLength);
  const opened = nacl.box.open.after(cipher, nonce, sharedKey);
  if (!opened) return null;
  return new TextDecoder().decode(opened);
}

/** Parse decrypted JSON frame into keepalive / response / invalid. */
export function parseIncomingRpcFrame(plaintext) {
  if (typeof plaintext !== "string" || !plaintext.trim()) return { type: "invalid" };
  let msg;
  try {
    msg = JSON.parse(plaintext);
  } catch {
    return { type: "invalid" };
  }
  if (!msg || typeof msg !== "object") return { type: "invalid" };
  if (msg._keepalive === true) return { type: "keepalive" };
  if (typeof msg.id === "string" || typeof msg.id === "number") {
    return { type: "response", response: msg };
  }
  return { type: "control", payload: msg };
}

/**
 * Self-pair via Unix socket `pairing.createOffer` and cache `{deviceId, deviceToken, endpoint, publicKeyB64}`
 * with mode 0600. Reuses valid cached credential unless `forceRefresh` is requested.
 */
export async function ensurePairedDevice(
  orcaClient,
  { forceRefresh = false, loadDevice = loadOrcaDevice, saveDevice = saveOrcaDevice } = {},
) {
  let wsUrl = orcaClient?.transport?.wsUrl || null;
  if (!wsUrl) {
    try {
      wsUrl = resolveTransport().wsUrl;
    } catch {
      wsUrl = null;
    }
  }

  if (!forceRefresh) {
    const cached = loadDevice();
    const norm = (u) => String(u || "").replace(/\/$/, "");
    if (
      cached &&
      typeof cached.deviceToken === "string" &&
      cached.deviceToken &&
      typeof cached.publicKeyB64 === "string" &&
      cached.publicKeyB64 &&
      typeof cached.endpoint === "string" &&
      cached.endpoint &&
      (!wsUrl || norm(cached.endpoint) === norm(wsUrl))
    ) {
      return cached;
    }
  }

  const offer = await orcaClient.createPairingOffer({
    scope: "runtime",
    address: "127.0.0.1",
    rotate: forceRefresh,
  });
  if (!offer?.available || !offer?.pairingUrl) {
    throw new Error(offer?.guidance || offer?.reason || "pairing.createOffer unavailable");
  }

  const decoded = decodePairingUrl(offer.pairingUrl);
  const record = {
    deviceId: decoded.pairedDeviceId || offer.deviceId || null,
    deviceToken: decoded.deviceToken,
    endpoint: decoded.endpoint || offer.endpoint || wsUrl,
    publicKeyB64: decoded.publicKeyB64,
    scope: decoded.scope || "runtime",
    pairedAt: new Date().toISOString(),
  };
  if (!record.endpoint) {
    throw new Error("Paired runtime missing WebSocket endpoint");
  }
  saveDevice(record);
  return record;
}

function attachWsHandler(ws, event, fn) {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener(event, fn);
  } else if (typeof ws.on === "function") {
    ws.on(event, (...args) => {
      if (event === "message") fn({ data: args[0] });
      else if (event === "close") fn({ code: args[0], reason: args[1] ? String(args[1]) : "" });
      else fn(args[0] || {});
    });
  }
}

async function rawDataToString(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  if (data && typeof data.text === "function") return await data.text();
  return String(data ?? "");
}

/**
 * Persistent E2EE WebSocket client for Orca local runtime streaming RPC
 * (`agentSession.subscribeTurnCompletions` with `{ includePrompts: true }`).
 */
export class OrcaWsClient {
  constructor({
    orcaClient,
    staticDevice = null,
    resolveDevice = null,
    onEvent,
    onConnected,
    onDisconnected,
    log = () => {},
    WebSocketImpl = globalThis.WebSocket,
    loadDevice = loadOrcaDevice,
    saveDevice = saveOrcaDevice,
    keepaliveIntervalMs = 45_000,
    handshakeTimeoutMs = 10_000,
    initialBackoffMs = 1000,
    maxBackoffMs = 30_000,
    clientCapabilities = DEFAULT_WS_CLIENT_CAPABILITIES,
  } = {}) {
    this.orcaClient = orcaClient;
    this.staticDevice = staticDevice;
    this.resolveDevice = resolveDevice;
    this.onEvent = onEvent || (() => {});
    this.onConnected = onConnected || (() => {});
    this.onDisconnected = onDisconnected || (() => {});
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;
    this.loadDevice = loadDevice;
    this.saveDevice = saveDevice;
    this.keepaliveIntervalMs = keepaliveIntervalMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.initialBackoffMs = initialBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.clientCapabilities = Array.isArray(clientCapabilities) ? clientCapabilities : DEFAULT_WS_CLIENT_CAPABILITIES;

    this._running = false;
    this._stopping = false;
    this._ws = null;
    this._state = "idle";
    this._sharedKey = null;
    this._device = null;
    this._needsRePair = false;
    this._hasConnectedOnce = false;
    this._backoffMs = this.initialBackoffMs;
    this._reconnectTimer = null;
    this._handshakeTimer = null;
    this._keepaliveTimer = null;
    this._generation = 0;

    /** Streaming subscriptions retained across multiple frames for same id. */
    this.subscriptions = new Map();
    /** Unary requests (keepalive status.get). */
    this.pendingRequests = new Map();

    // Observability fields (no secrets)
    this.subscribed = false;
    this.reconnectCount = 0;
    this.lastConnectedAt = null;
    this.lastEventAt = null;
    this.lastFrameAt = null;
    this.lastError = null;
  }

  status() {
    return {
      connected: this._state === "ready",
      subscribed: this.subscribed,
      mode: this.subscribed ? "ws_realtime" : "fallback_poll",
      deviceId: this._device?.deviceId || null,
      endpoint: this._device?.endpoint || null,
      reconnectCount: this.reconnectCount,
      lastConnectedAt: this.lastConnectedAt,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
    };
  }

  start() {
    if (this._running) return;
    if (typeof this.WebSocketImpl !== "function") {
      this.lastError = "WebSocket implementation unavailable";
      this.log(`orca_ws_unavailable ${this.lastError}`, "warn");
      return;
    }
    this._running = true;
    this._stopping = false;
    this._connect().catch((err) => this._handleConnectFailure(err));
  }

  stop() {
    this._stopping = true;
    this._running = false;
    this._clearTimers();
    this._rejectPending(new Error("ws client stopped"));
    this.subscriptions.clear();
    this.subscribed = false;
    this._state = "stopped";
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try {
        ws.close(1000, "bridge stop");
      } catch {
        /* ignore */
      }
    }
  }

  _clearTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
  }

  _rejectPending(err) {
    for (const entry of this.pendingRequests.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pendingRequests.clear();
  }

  async _connect() {
    if (!this._running || this._stopping) return;
    const gen = ++this._generation;
    const forceRefresh = this._needsRePair;
    this._needsRePair = false;

    const device = this.resolveDevice
      ? await this.resolveDevice({ forceRefresh })
      : this.staticDevice
        ? this.staticDevice
        : await ensurePairedDevice(this.orcaClient, {
            forceRefresh,
            loadDevice: this.loadDevice,
            saveDevice: this.saveDevice,
          });
    if (!device?.endpoint || !device?.deviceToken || !device?.publicKeyB64) {
      throw new Error("Paired runtime device missing endpoint/token/publicKey");
    }
    if (!this._running || this._stopping || gen !== this._generation) return;

    this._device = device;
    const kp = generateE2eeKeyPair();
    const sharedKey = deriveSharedKey(kp.secretKey, device.publicKeyB64);
    this._sharedKey = sharedKey;
    this._state = "connecting";
    this.subscribed = false;

    const ws = new this.WebSocketImpl(device.endpoint);
    this._ws = ws;

    this._handshakeTimer = setTimeout(() => {
      if (gen !== this._generation || this._state === "ready") return;
      this.lastError = "WS handshake timeout";
      this.log(`orca_ws_handshake_timeout endpoint=${device.endpoint}`, "warn");
      try {
        ws.close(4000, "handshake timeout");
      } catch {
        /* ignore */
      }
    }, this.handshakeTimeoutMs);

    attachWsHandler(ws, "open", () => {
      if (gen !== this._generation || this._stopping) return;
      this._state = "awaiting_ready";
      try {
        ws.send(JSON.stringify({ type: "e2ee_hello", publicKeyB64: encodePublicKeyB64(kp.publicKey) }));
      } catch (err) {
        this._failSocket(ws, gen, `hello send failed: ${err.message}`);
      }
    });

    attachWsHandler(ws, "message", (ev) => {
      if (gen !== this._generation || this._stopping) return;
      rawDataToString(ev?.data)
        .then((raw) => {
          if (gen !== this._generation || this._stopping) return;
          this._handleRawMessage(ws, gen, raw);
        })
        .catch((err) => {
          this.log(`orca_ws_message_read_error ${err.message}`, "warn");
        });
    });

    attachWsHandler(ws, "error", (ev) => {
      if (gen !== this._generation || this._stopping) return;
      const msg = ev?.message || ev?.error?.message || "socket error";
      this.lastError = msg;
    });

    attachWsHandler(ws, "close", (ev) => {
      if (gen !== this._generation) return;
      const code = Number(ev?.code || 0);
      const reason = ev?.reason ? String(ev.reason) : "";
      this._handleSocketClosed(code, reason);
    });
  }

  _failSocket(ws, gen, msg) {
    if (gen !== this._generation) return;
    this.lastError = msg;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  _handleRawMessage(ws, gen, rawText) {
    if (this._state === "awaiting_ready") {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        this._failSocket(ws, gen, "invalid e2ee_ready json");
        return;
      }
      if (msg?.type !== "e2ee_ready") {
        this._failSocket(ws, gen, `unexpected ready frame type=${msg?.type || "unknown"}`);
        return;
      }
      this._state = "awaiting_authenticated";
      try {
        const sealedAuth = sealLegacyText(
          JSON.stringify({
            type: "e2ee_auth",
            deviceToken: this._device.deviceToken,
            clientCapabilities: this.clientCapabilities,
          }),
          this._sharedKey,
        );
        ws.send(sealedAuth);
      } catch (err) {
        this._failSocket(ws, gen, `auth send failed: ${err.message}`);
      }
      return;
    }

    const opened = openLegacyText(rawText, this._sharedKey);
    if (opened == null) {
      this._failSocket(ws, gen, "failed to decrypt WS frame");
      return;
    }

    if (this._state === "awaiting_authenticated") {
      let msg;
      try {
        msg = JSON.parse(opened);
      } catch {
        this._failSocket(ws, gen, "invalid e2ee_authenticated json");
        return;
      }
      if (msg?.type === "e2ee_authenticated") {
        this._enterReadyState(ws, gen);
        return;
      }
      const errCode = msg?.error?.code || msg?.type || "auth_rejected";
      if (errCode === "unauthorized" || errCode === "invalid_token" || errCode === "device_revoked") {
        this._needsRePair = true;
      }
      this.lastError = `WS auth rejected: ${errCode}`;
      this._failSocket(ws, gen, this.lastError);
      return;
    }

    if (this._state !== "ready") return;
    this.lastFrameAt = Date.now();
    const frame = parseIncomingRpcFrame(opened);
    if (frame.type === "keepalive") return;
    if (frame.type !== "response") return;

    const resp = frame.response;
    const sub = this.subscriptions.get(resp.id);
    if (sub) {
      if (resp.ok === false || resp.error) {
        const code = resp.error?.code || "subscription_error";
        const msg = resp.error?.message || code;
        this.lastError = `${sub.method}: ${msg}`;
        this.subscribed = false;
        this.subscriptions.delete(resp.id);
        if (code === "unauthorized") this._needsRePair = true;
        this.log(`orca_ws_sub_error method=${sub.method} code=${code} msg=${msg}`, "error");
        this._failSocket(ws, gen, this.lastError);
        return;
      }
      const result = resp.result;
      this.lastEventAt = Date.now();
      if (result?.type === "end") {
        this.subscribed = false;
        this.subscriptions.delete(resp.id);
        this.log(`orca_ws_sub_ended method=${sub.method}`, "warn");
        this._failSocket(ws, gen, "subscription ended");
        return;
      }
      try {
        this.onEvent(result);
      } catch (err) {
        this.log(`orca_ws_event_handler_error ${err.message}`, "error");
      }
      return;
    }

    const pending = this.pendingRequests.get(resp.id);
    if (pending) {
      this.pendingRequests.delete(resp.id);
      clearTimeout(pending.timer);
      if (resp.ok === false || resp.error) {
        const e = new Error(resp.error?.message || "rpc error");
        e.code = resp.error?.code || "rpc_error";
        pending.reject(e);
      } else {
        pending.resolve(resp.result ?? null);
      }
    }
  }

  _enterReadyState(ws, gen) {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    this._state = "ready";
    this.lastError = null;
    this._backoffMs = this.initialBackoffMs;
    const reconnected = this._hasConnectedOnce;
    this._hasConnectedOnce = true;
    if (reconnected) this.reconnectCount += 1;
    this.lastConnectedAt = Date.now();

    // Subscribe immediately to completion + prompt stream
    this.subscriptions.clear();
    const subId = randomUUID();
    this.subscriptions.set(subId, { method: "agentSession.subscribeTurnCompletions" });
    this.subscribed = true;
    this._sendSealedRpc(ws, {
      id: subId,
      deviceToken: this._device.deviceToken,
      method: "agentSession.subscribeTurnCompletions",
      params: { includePrompts: true },
    });

    if (this.keepaliveIntervalMs > 0) {
      if (this._keepaliveTimer) clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = setInterval(() => {
        if (gen !== this._generation || this._state !== "ready") return;
        this._sendUnary(ws, "status.get", {}, 10_000).catch((err) => {
          if (gen !== this._generation || this._stopping) return;
          if (err?.code === "unauthorized") this._needsRePair = true;
          this.lastError = `keepalive failed: ${err.message}`;
          this.log(`orca_ws_keepalive_failed ${err.message}`, "warn");
          this._failSocket(ws, gen, this.lastError);
        });
      }, this.keepaliveIntervalMs);
    }

    try {
      this.onConnected({ reconnected, deviceId: this._device?.deviceId || null });
    } catch (err) {
      this.log(`orca_ws_onConnected_error ${err.message}`, "error");
    }
  }

  /** Public unary RPC over the active E2EE WebSocket connection. */
  async call(method, params = {}, timeoutMs = 15_000) {
    if (this._state !== "ready" || !this._ws) {
      const err = new Error(`Orca WS not connected (${this._state})`);
      err.code = "ws_not_ready";
      throw err;
    }
    return this._sendUnary(this._ws, method, params, timeoutMs);
  }

  _sendSealedRpc(ws, payloadObj) {
    const sealed = sealLegacyText(JSON.stringify(payloadObj), this._sharedKey);
    ws.send(sealed);
  }

  _sendUnary(ws, method, params, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`ws rpc timeout ${method}`));
      }, timeoutMs);
      this.pendingRequests.set(id, { method, resolve, reject, timer });
      try {
        this._sendSealedRpc(ws, {
          id,
          deviceToken: this._device.deviceToken,
          method,
          params: params ?? {},
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  _handleSocketClosed(code, reason) {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
    this._ws = null;
    this.subscribed = false;
    this.subscriptions.clear();
    this._rejectPending(new Error(`ws closed code=${code}`));
    const wasReady = this._state === "ready";
    this._state = "disconnected";
    if (code === 4001) {
      this._needsRePair = true;
    }
    if (!this._stopping && (wasReady || !this.lastError)) {
      this.lastError = reason || `closed (${code || 0})`;
    }
    if (!this._stopping) {
      try {
        this.onDisconnected({ code, reason: this.lastError });
      } catch {
        /* ignore */
      }
      this._scheduleReconnect();
    }
  }

  _handleConnectFailure(err) {
    this.lastError = err?.message || String(err);
    this.subscribed = false;
    this._state = "disconnected";
    this.log(`orca_ws_connect_failed ${this.lastError}`, "warn");
    if (!this._stopping) {
      try {
        this.onDisconnected({ code: 0, reason: this.lastError });
      } catch {
        /* ignore */
      }
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (!this._running || this._stopping || this._reconnectTimer) return;
    const delay = this._backoffMs;
    this._backoffMs = Math.min(this._backoffMs * 2, this.maxBackoffMs);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect().catch((err) => this._handleConnectFailure(err));
    }, delay);
  }
}
