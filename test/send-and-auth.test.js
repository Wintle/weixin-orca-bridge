import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildTextMessageReq,
  buildItemMessageReq,
  buildImageItem,
  buildFileItem,
  buildVideoItem,
  generateClientId,
} from "../src/send-builders.js";
import { parseAesKey } from "../src/aes.js";
import { uploadMediaToCdn, UploadMediaType, resolveMaxSendFileBytes, readFileBounded } from "../src/cdn.js";
import { DEFAULTS } from "../src/config.js";
import { startHttpServer } from "../src/http-server.js";
import { MessageType, MessageItemType, MessageState } from "../src/constants.js";
import { WeixinClient, isAuthFailure, parseWeixinApiJson } from "../src/wechat-api.js";

test("buildTextMessageReq uses BOT/FINISH and context_token", () => {
  const req = buildTextMessageReq({
    to: "user-abc",
    text: "hello",
    contextToken: "ct-1",
    clientId: "cid-1",
  });
  assert.equal(req.msg.to_user_id, "user-abc");
  assert.equal(req.msg.message_type, MessageType.BOT);
  assert.equal(req.msg.message_state, MessageState.FINISH);
  assert.equal(req.msg.context_token, "ct-1");
  assert.equal(req.msg.client_id, "cid-1");
  assert.equal(req.msg.item_list[0].type, MessageItemType.TEXT);
  assert.equal(req.msg.item_list[0].text_item.text, "hello");
});

test("buildImageItem / buildFileItem / buildVideoItem encode aes_key as base64(32-char hex)", () => {
  const uploaded = {
    downloadEncryptedQueryParam: "dp",
    aeskey: "00112233445566778899aabbccddeeff",
    fileSize: 100,
    fileSizeCiphertext: 112,
  };
  const expectedB64 = Buffer.from(uploaded.aeskey).toString("base64");
  const expectedRaw = Buffer.from(uploaded.aeskey, "hex");

  const img = buildImageItem(uploaded);
  assert.equal(img.type, MessageItemType.IMAGE);
  assert.equal(img.image_item.media.encrypt_query_param, "dp");
  assert.equal(img.image_item.media.aes_key, expectedB64);
  assert.equal(img.image_item.media.aes_key.length, 44);
  assert.equal(Buffer.from(img.image_item.media.aes_key, "base64").toString("ascii"), uploaded.aeskey);
  assert.deepEqual(parseAesKey(img.image_item.media.aes_key), expectedRaw);

  const file = buildFileItem(uploaded, "report.pdf");
  assert.equal(file.type, MessageItemType.FILE);
  assert.equal(file.file_item.file_name, "report.pdf");
  assert.equal(file.file_item.len, "100");
  assert.equal(file.file_item.media.aes_key, expectedB64);
  assert.deepEqual(parseAesKey(file.file_item.media.aes_key), expectedRaw);

  const video = buildVideoItem(uploaded);
  assert.equal(video.type, MessageItemType.VIDEO);
  assert.equal(video.video_item.media.aes_key, expectedB64);
  assert.deepEqual(parseAesKey(video.video_item.media.aes_key), expectedRaw);
});

test("buildItemMessageReq single item", () => {
  const item = buildFileItem(
    { downloadEncryptedQueryParam: "x", aeskey: "00112233445566778899aabbccddeeff", fileSize: 1, fileSizeCiphertext: 16 },
    "a.txt",
  );
  const req = buildItemMessageReq({ to: "u", item, contextToken: "t", clientId: "c" });
  assert.equal(req.msg.item_list.length, 1);
  assert.equal(req.msg.context_token, "t");
});

test("isAuthFailure recognizes ret=-14", () => {
  assert.equal(isAuthFailure({ ret: -14 }), true);
  assert.equal(isAuthFailure({ errcode: -14 }), true);
  assert.equal(isAuthFailure({ ret: 0 }), false);
  assert.equal(isAuthFailure(null), false);
});

test("parseWeixinApiJson keeps large message_id as string", () => {
  const raw = '{"ret":0,"message_id":18446744073709551615,"errmsg":"ok"}';
  const parsed = parseWeixinApiJson(raw);
  assert.equal(parsed.message_id, "18446744073709551615");
});

test("generateClientId unique-ish", () => {
  const a = generateClientId();
  const b = generateClientId();
  assert.notEqual(a, b);
  assert.ok(a.startsWith("wxb-"));
});

// --- ret=-14 alarm state (unit-level, no network) ---
test("ret=-14 triggers auth invalid state via WeixinClient error path", async () => {
  // simulate by checking isAuthFailure on getupdates-like resp
  const resp = { ret: -14, errmsg: "session timeout", msgs: [] };
  assert.equal(isAuthFailure(resp), true);

  // WeixinApiError carries ret
  const { WeixinApiError } = await import("../src/wechat-api.js");
  const err = new WeixinApiError("boom", { ret: -14, errmsg: "session timeout" });
  assert.equal(err.ret, -14);
  assert.equal(isAuthFailure({ ret: err.ret }), true);
});

test("uploadMediaToCdn and HTTP /send reject oversized files and fail-safe on non-finite maxSendFileBytes", async () => {
  assert.equal(DEFAULTS.maxSendFileBytes, 100 * 1024 * 1024);
  assert.equal(resolveMaxSendFileBytes("not-a-number", 1024), 1024);
  assert.equal(resolveMaxSendFileBytes(Number.NaN, 1024), 1024);
  assert.equal(resolveMaxSendFileBytes(Number.POSITIVE_INFINITY, 1024), 1024);
  assert.equal(resolveMaxSendFileBytes(0, 1024), 0);
  assert.equal(resolveMaxSendFileBytes(-1, 1024), 0);
  assert.equal(resolveMaxSendFileBytes("2048", 1024), 2048);

  const tmpFile = path.join(os.tmpdir(), `wxb-oversize-${process.pid}-${Date.now()}.bin`);
  fs.writeFileSync(tmpFile, Buffer.alloc(2048, 0x41));
  try {
    // Bounded reader succeeds within limit and rejects above limit
    const exact = await readFileBounded(tmpFile, 2048);
    assert.equal(exact.length, 2048);
    await assert.rejects(() => readFileBounded(tmpFile, 2047), (err) => err?.code === "file_too_large");

    let uploadUrlCalled = false;
    await assert.rejects(
      () =>
        uploadMediaToCdn({
          filePath: tmpFile,
          toUserId: "user@example.test",
          client: {
            async getUploadUrl() {
              uploadUrlCalled = true;
              return {};
            },
          },
          mediaType: UploadMediaType.FILE,
          maxBytes: 1024,
        }),
      (err) => err?.code === "file_too_large" && err.fileSize === 2048 && err.maxBytes === 1024,
    );
    assert.equal(uploadUrlCalled, false, "getUploadUrl must not be called when file exceeds maxBytes");

    let pushCalled = false;
    const mockBridge = {
      settings: { maxSendFileBytes: 1024 },
      _loadSettings: () => ({ maxSendFileBytes: 1024 }),
      health: () => ({ ok: true, status: "ok", wechat: { loggedIn: true } }),
      pushToOwner: async () => {
        pushCalled = true;
      },
    };
    const server = await startHttpServer(mockBridge, { host: "127.0.0.1", port: 0 });
    try {
      const { port } = server.address();
      const res = await fetch(`http://127.0.0.1:${port}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "big file", file: tmpFile }),
      });
      assert.equal(res.status, 413);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error, "file_too_large");
      assert.equal(body.fileSize, 2048);
      assert.equal(body.maxBytes, 1024);
      assert.equal(pushCalled, false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});
