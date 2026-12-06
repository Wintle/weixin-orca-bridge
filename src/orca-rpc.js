import fs from "node:fs";
import net from "node:net";
import { randomUUID, createHash } from "node:crypto";
import { PATHS, loadJson } from "./config.js";

/**
 * Local Orca Runtime RPC over Unix socket (preferred) or WS fallback.
 * Protocol (from orcad-server.js): line-delimited JSON
 *   request  { id, authToken, method, params }
 *   response { id, ok:true, result } | { id, ok:false, error:{code,message} }
 *   streaming methods require WebSocket+e2ee; this bridge uses unary RPC only.
 */

export class OrcaRpcError extends Error {
  constructor(message, { code, method } = {}) {
    super(message);
    this.name = "OrcaRpcError";
    this.code = code;
    this.method = method;
  }
}

function loadRuntimeConfig() {
  const cfg = loadJson(PATHS.orcaRuntime, null);
  if (!cfg) throw new OrcaRpcError(`missing orca-runtime.json at ${PATHS.orcaRuntime}`, { code: "no_runtime" });
  return cfg;
}

export function resolveTransport() {
  const cfg = loadRuntimeConfig();
  const unix = (cfg.transports || []).find((t) => t.kind === "unix" && t.endpoint);
  const ws = (cfg.transports || []).find((t) => t.kind === "websocket" && t.endpoint);
  return {
    runtimeId: cfg.runtimeId,
    authToken: cfg.authToken,
    unixPath: unix?.endpoint || null,
    wsUrl: ws?.endpoint || null,
    pid: cfg.pid,
  };
}

function callOverUnix({ unixPath, authToken }, method, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(unixPath)) {
      reject(new OrcaRpcError(`unix socket not found: ${unixPath}`, { code: "no_socket", method }));
      return;
    }
    const id = randomUUID();
    const payload = JSON.stringify({ id, authToken, method, params: params ?? {} }) + "\n";
    const sock = net.createConnection(unixPath);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new OrcaRpcError(`rpc timeout ${method}`, { code: "timeout", method }));
    }, timeoutMs);

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      fn(arg);
    };

    sock.on("connect", () => sock.write(payload));
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== id) continue;
        if (msg.ok === false || msg.error) {
          finish(reject, new OrcaRpcError(msg.error?.message || "rpc error", {
            code: msg.error?.code || "rpc_error",
            method,
          }));
        } else {
          finish(resolve, msg.result ?? null);
        }
        return;
      }
    });
    sock.on("error", (err) => finish(reject, new OrcaRpcError(String(err), { code: "socket", method })));
    sock.on("close", () => {
      if (!settled) finish(reject, new OrcaRpcError("socket closed before response", { code: "closed", method }));
    });
  });
}

export class OrcaClient {
  constructor(opts = {}) {
    this._callFn = typeof opts.callFn === "function" ? opts.callFn : null;
    this.isRemote = Boolean(opts.isRemote || this._callFn);
    this.envName = opts.envName || "local";
    this.transport = opts.transport || (this._callFn ? null : resolveTransport());
    this.botName = opts.botName || null;
    this._homeCache = null;
  }

  async call(method, params, timeoutMs) {
    if (this._callFn) {
      return this._callFn(method, params, timeoutMs);
    }
    return callOverUnix(this.transport, method, params, timeoutMs);
  }

  /**
   * Dynamically resolve the primary Bot Home Chat id via bots.list.
   * Never hardcode chatSessionId — survives new-chat rotation.
   * When `botName` is configured it matches by name; otherwise the first
   * online non-paused bot is selected automatically.
   */
  async resolveHomeChat({ refresh = false } = {}) {
    if (!refresh && this._homeCache?.chatSessionId) return this._homeCache;
    const result = await this.call("bots.list", {});
    const bots = result?.bots || [];
    const bot =
      (this.botName ? bots.find((b) => b.name === this.botName) : null) ||
      bots.find((b) => b.id && b.name && !b.paused) ||
      bots[0];
    if (!bot) {
      throw new OrcaRpcError(this.botName ? `bot ${this.botName} not found in bots.list` : "no active bot in bots.list", {
        code: "bot_not_found",
        method: "bots.list",
      });
    }
    const chatSessionId = bot.chatSessionId || bot.homeSessionId || null;
    if (!chatSessionId) {
      throw new OrcaRpcError(`${bot.name} has no chatSessionId`, { code: "no_home_chat", method: "bots.list" });
    }
    this._homeCache = {
      botId: bot.id,
      name: bot.name,
      agent: bot.agent,
      chatSessionId,
      paused: !!bot.paused,
    };
    return this._homeCache;
  }

  async listBots() {
    const r = await this.call("bots.list", {});
    return r?.bots || [];
  }

  /** Start a new independent chat session for a bot (defaults to primary bot); returns sessionId. */
  async startBotSession({ botId, agent } = {}) {
    let targetBotId = botId;
    if (!targetBotId) {
      const home = await this.resolveHomeChat({ refresh: true });
      targetBotId = home.botId;
    }
    const params = { botId: targetBotId };
    if (agent) params.agent = agent;
    const r = await this.call("bots.session.start", params, 20000);
    const sessionId = r?.sessionId;
    if (!sessionId) throw new OrcaRpcError("bots.session.start returned no sessionId", { code: "no_session", method: "bots.session.start" });
    return sessionId;
  }

  /**
   * Upload a binary buffer (image/file) as a session attachment on a remote/local Orca host.
   * Returns `{ path }` usable in `{ type: "image-ref", path }` blocks.
   */
  async uploadAttachment(sessionId, { name, buf }) {
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const start = await this.call(
      "agentSessionAttachment.uploadStart",
      { sessionId, name: name || `upload-${Date.now()}.bin`, byteLength: data.length },
      20000,
    );
    const uploadId = start?.uploadId;
    if (!uploadId) {
      throw new OrcaRpcError("agentSessionAttachment.uploadStart returned no uploadId", {
        code: "upload_failed",
        method: "agentSessionAttachment.uploadStart",
      });
    }
    const CHUNK = 384 * 1024; // 393216 bytes, matching orcad-server xGh
    try {
      if (data.length === 0) {
        await this.call("agentSessionAttachment.uploadAppend", { uploadId, offset: 0, contentBase64: "" }, 20000);
      } else {
        for (let offset = 0; offset < data.length; offset += CHUNK) {
          const slice = data.subarray(offset, Math.min(offset + CHUNK, data.length));
          await this.call(
            "agentSessionAttachment.uploadAppend",
            { uploadId, offset, contentBase64: slice.toString("base64") },
            20000,
          );
        }
      }
      const committed = await this.call("agentSessionAttachment.uploadCommit", { uploadId }, 20000);
      if (!committed?.path) {
        throw new OrcaRpcError("agentSessionAttachment.uploadCommit returned no path", {
          code: "upload_failed",
          method: "agentSessionAttachment.uploadCommit",
        });
      }
      return { path: committed.path };
    } catch (err) {
      await this.call("agentSessionAttachment.uploadAbort", { uploadId }, 5000).catch(() => {});
      throw err;
    }
  }

  /**
   * Stable fingerprint matching orcad-server CFt/rPs:
   * sha256(stableJson({method, sessionId, fields}))
   */
  static fingerprint(method, sessionId, fields) {
    const obj = { method, sessionId, fields };
    const s = stableStringify(obj);
    return createHash("sha256").update(s, "utf8").digest("hex");
  }

  /** Durable clientOperationId format: `${tsMs}-${uuid32hex}` (YH). */
  static newOperationId(now = Date.now()) {
    const hex = randomUUID().replaceAll("-", "").toLowerCase();
    return `${Math.trunc(now)}-${hex}`;
  }

  /**
   * Send a user message into an agent session (native image-ref supported).
   * blocks: [{type:'text',text}, {type:'image-ref',path}]
   */
  async sendMessage(sessionId, blocks, { expectedRuntimeFence = null } = {}) {
    const textBlocks = blocks.filter((b) => b.type === "text");
    const body = {
      kind: "message",
      role: "user",
      blocks,
    };
    // strip empty text-only body edge: keep blocks as provided
    if (blocks.length === 0) throw new OrcaRpcError("empty blocks", { code: "invalid_argument" });

    const clientOperationId = OrcaClient.newOperationId();
    const payloadFingerprint = OrcaClient.fingerprint("agentSession.send", sessionId, { body });
    const envelope = {
      sessionId,
      clientOperationId,
      expectedRuntimeFence: expectedRuntimeFence ?? null,
      payloadFingerprint,
    };
    const result = await this.call("agentSession.send", { envelope, body }, 30000);
    return {
      ok: result?.ok !== false,
      refusal: result?.refusal || null,
      value: result?.value ?? result,
      clientOperationId,
      textPreview: textBlocks.map((b) => b.text).join("\n").slice(0, 200),
    };
  }

  async sendText(sessionId, text, opts) {
    const blocks = [];
    if (text && text.length) blocks.push({ type: "text", text });
    return this.sendMessage(sessionId, blocks, opts);
  }

  async sendImage(sessionId, imagePath, { text = "" } = {}) {
    const blocks = [];
    if (text) blocks.push({ type: "text", text });
    // Native image-ref path — verified in orcad-server.js schema:
    // H({type:oe("image-ref"),path:M().optional(),url:M().optional(),alt:M().optional()})
    // and hKt() builds blocks with {type:"image-ref",path:o.path}
    blocks.push({ type: "image-ref", path: imagePath });
    return this.sendMessage(sessionId, blocks);
  }

  /**
   * Fetch recent history for a given sessionId (tail).
   */
  async historyTailFor(sessionId, { limit = 40 } = {}) {
    const r = await this.call(
      "agentSession.history",
      {
        sessionId,
        direction: "tail",
        limit,
      },
      15000,
    );
    return r?.page || r || null;
  }

  /**
   * Fetch history after a sequence cursor for a given sessionId.
   */
  async historyAfterFor(sessionId, { epoch, sequence, limit = 50 } = {}) {
    const params = { sessionId, direction: "after", limit, cursor: { epoch, sequence } };
    const r = await this.call("agentSession.history", params, 15000);
    return r?.page || r || null;
  }

  /**
   * Poll recent history for Home Chat.
   */
  async historyTail({ limit = 30 } = {}) {
    const home = await this.resolveHomeChat();
    return this.historyTailFor(home.chatSessionId, { limit });
  }

  async historyAfter({ epoch, sequence, limit = 50 } = {}) {
    const home = await this.resolveHomeChat();
    return this.historyAfterFor(home.chatSessionId, { epoch, sequence, limit });
  }

  /** Create a runtime pairing offer over owner-scoped Unix Socket. */
  async createPairingOffer({ address = "127.0.0.1", scope = "runtime", rotate = false } = {}) {
    const params = { scope, address };
    if (rotate) params.rotate = true;
    return this.call("pairing.createOffer", params, 15000);
  }

  /** Build envelope for agentSession.respondToApproval / respondToQuestion. */
  buildPromptEnvelope(kind, sessionId, fields, { expectedRuntimeFence = null } = {}) {
    const method = `agentSession.respondTo:${kind}`;
    const payloadFingerprint = OrcaClient.fingerprint(method, sessionId, fields);
    return {
      sessionId,
      clientOperationId: OrcaClient.newOperationId(),
      expectedRuntimeFence: expectedRuntimeFence ?? null,
      payloadFingerprint,
    };
  }

  /** Approve or deny an approval prompt item. */
  async respondToApproval({ sessionId, itemId, expectedRevision, optionId, feedback, expectedRuntimeFence = null }) {
    const fields = { itemId, expectedRevision, optionId };
    if (feedback !== undefined) fields.feedback = feedback;
    const envelope = this.buildPromptEnvelope("approval", sessionId, fields, { expectedRuntimeFence });
    const result = await this.call("agentSession.respondToApproval", { envelope, ...fields }, 20000);
    return {
      ok: result?.ok !== false,
      refusal: result?.refusal || null,
      value: result?.value ?? result,
    };
  }

  /** Answer a question prompt item (provide exactly one of optionId or answers). */
  async respondToQuestion({ sessionId, itemId, expectedRevision, optionId, answers, expectedRuntimeFence = null }) {
    const hasOption = optionId !== undefined;
    const hasAnswers = answers !== undefined;
    if (hasOption === hasAnswers) {
      throw new OrcaRpcError("respondToQuestion requires exactly one of optionId or answers", {
        code: "invalid_argument",
        method: "agentSession.respondToQuestion",
      });
    }
    const fields = { itemId, expectedRevision };
    if (hasOption) fields.optionId = optionId;
    if (hasAnswers) fields.answers = answers;
    const envelope = this.buildPromptEnvelope("question", sessionId, fields, { expectedRuntimeFence });
    const result = await this.call("agentSession.respondToQuestion", { envelope, ...fields }, 20000);
    return {
      ok: result?.ok !== false,
      refusal: result?.refusal || null,
      value: result?.value ?? result,
    };
  }

  /** Cancel / interrupt current active turn in a session via agentSession.cancel. */
  async cancelSession(sessionId, { expectedRuntimeFence = null } = {}) {
    const payloadFingerprint = OrcaClient.fingerprint("agentSession.cancel", sessionId, {});
    const envelope = {
      sessionId,
      clientOperationId: OrcaClient.newOperationId(),
      expectedRuntimeFence: expectedRuntimeFence ?? null,
      payloadFingerprint,
    };
    const result = await this.call("agentSession.cancel", { envelope }, 15000);
    return {
      ok: result?.ok !== false,
      refusal: result?.refusal || null,
      value: result?.value ?? result,
    };
  }
}

/** Canonical JSON: sorted keys, drop undefined — matches rPs/CFt. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const parts = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${parts.join(",")}}`;
}
