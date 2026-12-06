import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { resolveMaxSendFileBytes, makeFileTooLargeError } from "./cdn.js";

/**
 * Local-only HTTP API for the bridge.
 *  GET  /health  → status JSON (always available, even awaiting_qr_login)
 *  POST /send    → { text, file? } push to owner WeChat
 */
export function startHttpServer(bridge, { host = "127.0.0.1", port = 18790 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const sendJson = (code, obj) => {
        const body = JSON.stringify(obj, null, 2);
        res.writeHead(code, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        });
        res.end(body);
      };

      // Only loopback is expected; still reject non-local Host for safety
      const remote = req.socket.remoteAddress;
      if (remote && remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
        return sendJson(403, { ok: false, error: "forbidden", message: "loopback only" });
      }

      try {
        if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
          return sendJson(200, bridge.health());
        }

        if (req.method === "POST" && url.pathname === "/send") {
          const raw = await readBody(req, 1 * 1024 * 1024);
          let payload;
          try {
            payload = raw ? JSON.parse(raw) : {};
          } catch {
            return sendJson(400, { ok: false, error: "invalid_json", message: "body must be JSON" });
          }
          const text = typeof payload.text === "string" ? payload.text : "";
          const file = typeof payload.file === "string" ? payload.file : null;
          if (!text.trim() && !file) {
            return sendJson(400, { ok: false, error: "empty", message: "provide text and/or file" });
          }
          if (file && !path.isAbsolute(file)) {
            return sendJson(400, { ok: false, error: "file_not_absolute", message: "file must be an absolute path" });
          }
          if (file && !fs.existsSync(file)) {
            return sendJson(404, { ok: false, error: "file_not_found", message: `no such file: ${file}` });
          }
          if (file) {
            const rawMax = bridge._loadSettings?.()?.maxSendFileBytes ?? bridge.settings?.maxSendFileBytes;
            const maxBytes = resolveMaxSendFileBytes(rawMax);
            if (maxBytes > 0) {
              const st = fs.statSync(file);
              if (st.size > maxBytes) {
                const err = makeFileTooLargeError(st.size, maxBytes);
                return sendJson(413, {
                  ok: false,
                  error: "file_too_large",
                  message: err.message,
                  fileSize: st.size,
                  maxBytes,
                });
              }
            }
          }

          const health = bridge.health();
          if (health.status === "awaiting_qr_login") {
            return sendJson(503, {
              ok: false,
              error: "awaiting_qr_login",
              message: "微信尚未扫码登录；请先运行 wechat-login",
              status: "awaiting_qr_login",
            });
          }
          if (health.status === "auth_invalid") {
            return sendJson(401, {
              ok: false,
              error: "auth_invalid",
              message: "微信登录态失效 (ret=-14)；请重新 wechat-login",
              status: "auth_invalid",
              detail: health.authDetail,
            });
          }
          if (!health.wechat.loggedIn) {
            return sendJson(503, {
              ok: false,
              error: "not_logged_in",
              message: "未登录微信",
              status: health.status,
            });
          }

          try {
            if (file) {
              await bridge.pushToOwner(text || "", { file });
            } else {
              await bridge.pushToOwner(text);
            }
            return sendJson(200, { ok: true, sent: { text: !!text, file: file || null } });
          } catch (err) {
            const code = err?.code;
            if (code === "not_logged_in") {
              return sendJson(503, { ok: false, error: "not_logged_in", message: "未登录微信" });
            }
            if (code === "no_target_user") {
              return sendJson(409, {
                ok: false,
                error: "no_target_user",
                message: "无白名单目标用户；请扫码登录并绑定 allowedSenders",
              });
            }
            if (code === "file_not_found") {
              return sendJson(404, { ok: false, error: "file_not_found", message: err.message });
            }
            if (code === "file_too_large") {
              return sendJson(413, {
                ok: false,
                error: "file_too_large",
                message: err.message,
                fileSize: err.fileSize,
                maxBytes: err.maxBytes,
              });
            }
            if (err?.resp && (err.resp.ret === -14 || err.resp.errcode === -14)) {
              return sendJson(401, {
                ok: false,
                error: "auth_invalid",
                message: "token 失效 ret=-14，请重新 wechat-login",
              });
            }
            return sendJson(500, { ok: false, error: "send_failed", message: String(err?.message || err) });
          }
        }

        return sendJson(404, { ok: false, error: "not_found", message: "GET /health  POST /send" });
      } catch (err) {
        return sendJson(500, { ok: false, error: "internal", message: String(err?.message || err) });
      }
    });

    server.on("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
