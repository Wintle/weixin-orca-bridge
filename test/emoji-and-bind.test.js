import test from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import omggif from "omggif";
import { OrcaClient } from "../src/orca-rpc.js";
import {
  parseCommand,
  parseFunctionalEmoji,
  parseBindableEmojiToken,
  matchEmojiBinding,
  normalizeBindAction,
  BIND_ACTION_LIST,
} from "../src/rules.js";
import {
  detectImageFormat,
  computeImageFingerprint,
  hammingDistanceHex,
  matchStickerBinding,
} from "../src/image-hash.js";
import { Bridge } from "../src/bridge.js";

function makeGradientPng(width = 32, height = 32, { shift = 0, transparentBg = false } = {}) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (transparentBg && x < width / 3) {
        png.data[idx] = 0;
        png.data[idx + 1] = 0;
        png.data[idx + 2] = 0;
        png.data[idx + 3] = 0;
      } else {
        // Horizontal + diagonal pattern so dHash has crisp gradient bits
        const v = Math.max(0, Math.min(255, Math.round((x / width) * 200 + (y / height) * 40 + shift)));
        png.data[idx] = v;
        png.data[idx + 1] = v;
        png.data[idx + 2] = Math.max(0, 255 - v);
        png.data[idx + 3] = 255;
      }
    }
  }
  return PNG.sync.write(png);
}

function makePatternJpegFromPng(pngBuf, { quality = 80, bgWhite = true } = {}) {
  const p = PNG.sync.read(pngBuf);
  const data = Buffer.alloc(p.width * p.height * 4);
  for (let i = 0; i < p.width * p.height; i++) {
    const idx = i * 4;
    const a = p.data[idx + 3] / 255;
    const bg = bgWhite ? 255 : 0;
    data[idx] = Math.round(p.data[idx] * a + bg * (1 - a));
    data[idx + 1] = Math.round(p.data[idx + 1] * a + bg * (1 - a));
    data[idx + 2] = Math.round(p.data[idx + 2] * a + bg * (1 - a));
    data[idx + 3] = 255;
  }
  return jpeg.encode({ data, width: p.width, height: p.height }, quality).data;
}

function makeDistinctPng(width = 32, height = 32) {
  // Inverted gradient -> large dHash Hamming distance from makeGradientPng
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const v = Math.max(0, Math.min(255, Math.round(((width - x) / width) * 230)));
      png.data[idx] = v;
      png.data[idx + 1] = v;
      png.data[idx + 2] = v;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeGif(width = 16, height = 16) {
  const out = Buffer.alloc(4096);
  const gw = new omggif.GifWriter(out, width, height);
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels[y * width + x] = x < width / 2 ? 0 : 1;
    }
  }
  gw.addFrame(0, 0, width, height, pixels, { palette: [0x000000, 0xffffff] });
  return out.subarray(0, gw.end());
}

test("parseFunctionalEmoji matches standalone functional emojis only and ignores messages with normal text", () => {
  assert.deepEqual(parseFunctionalEmoji("🆕"), { cmd: "new", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("  🧹  "), { cmd: "new", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🏠"), { cmd: "home", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🔇"), { cmd: "mute", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🔇 2h"), { cmd: "mute", arg: "2h" });
  assert.deepEqual(parseFunctionalEmoji("🔇 30m"), { cmd: "mute", arg: "30m" });
  assert.deepEqual(parseFunctionalEmoji("🔔"), { cmd: "unmute", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🛑"), { cmd: "cancel", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("⏹️"), { cmd: "cancel", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("⏹"), { cmd: "cancel", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("📊"), { cmd: "status", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🏷️"), { cmd: "bind", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🏷"), { cmd: "bind", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🔗"), { cmd: "bind", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🏷️ allow"), { cmd: "bind", arg: "allow" });
  assert.deepEqual(parseFunctionalEmoji("🔗 stop"), { cmd: "bind", arg: "stop" });

  // Normal text / URLs containing emojis MUST NOT trigger functional commands
  assert.equal(parseFunctionalEmoji("🔇 今天别吵我"), null);
  assert.equal(parseFunctionalEmoji("🔗 https://example.com/doc"), null);
  assert.equal(parseFunctionalEmoji("🏠 回家再聊"), null);
  assert.equal(parseFunctionalEmoji("🆕 帮忙写个新接口"), null);
  assert.equal(parseFunctionalEmoji("🛑 先等等再说"), null);
  assert.equal(parseFunctionalEmoji("👍"), null);

  assert.deepEqual(parseCommand("/stop"), { cmd: "cancel", arg: "" });
  assert.deepEqual(parseCommand("/cancel"), { cmd: "cancel", arg: "" });
  assert.deepEqual(parseCommand("/status"), { cmd: "status", arg: "" });
  assert.deepEqual(parseCommand("/bind"), { cmd: "bind", arg: "" });
  assert.deepEqual(parseCommand("/binds"), { cmd: "binds", arg: "" });
  assert.deepEqual(parseCommand("/unbind allow"), { cmd: "unbind", arg: "allow" });
});

test("normalizeBindAction covers 1..11, names, bot:<name>, and stop/now aliases", () => {
  assert.equal(BIND_ACTION_LIST.length, 11);
  assert.equal(normalizeBindAction("1"), "allow");
  assert.equal(normalizeBindAction("7"), "cancel");
  assert.equal(normalizeBindAction("9"), "bind");
  assert.equal(normalizeBindAction("10"), "bot");
  assert.equal(normalizeBindAction("11"), "rush");
  assert.equal(normalizeBindAction("bot:OpsBot"), "bot:OpsBot");
  assert.equal(normalizeBindAction("bot:next"), "bot:next");
  assert.equal(normalizeBindAction("stop"), "cancel");
  assert.equal(normalizeBindAction("now"), "rush");
  assert.equal(normalizeBindAction("BIND"), "bind");
  assert.equal(normalizeBindAction("unknown"), null);
});

test("OrcaClient.cancelSession builds mca envelope + empty-fields fingerprint", async () => {
  const calls = [];
  const client = new OrcaClient({
    transport: { unixPath: "/tmp/unused", authToken: "a", wsUrl: "ws://127.0.0.1:6800" },
  });
  client.call = async (method, params) => {
    calls.push({ method, params });
    return { ok: true };
  };
  const r = await client.cancelSession("sess-cancel-1");
  assert.equal(r.ok, true);
  assert.equal(calls[0].method, "agentSession.cancel");
  assert.equal(
    calls[0].params.envelope.payloadFingerprint,
    OrcaClient.fingerprint("agentSession.cancel", "sess-cancel-1", {}),
  );
});

test("image-hash computes SHA-256 + dHash for PNG/JPEG/GIF and matches recompressed stickers within tolerance", () => {
  const pngA = makeGradientPng(40, 40, { shift: 0, transparentBg: true });
  const jpegA = makePatternJpegFromPng(pngA, { quality: 65, bgWhite: true });
  const pngOther = makeDistinctPng(40, 40);
  const gif = makeGif(16, 16);

  assert.equal(detectImageFormat(pngA), "png");
  assert.equal(detectImageFormat(jpegA), "jpeg");
  assert.equal(detectImageFormat(gif), "gif");

  const fpPng = computeImageFingerprint(pngA);
  const fpJpeg = computeImageFingerprint(jpegA);
  const fpOther = computeImageFingerprint(pngOther);
  const fpGif = computeImageFingerprint(gif);

  assert.equal(fpPng.dhash.length, 16);
  assert.equal(fpJpeg.dhash.length, 16);
  assert.equal(fpGif.dhash.length, 16);

  // Transparent PNG composited on white matches white-bg JPEG recompression within tolerance
  const distSame = hammingDistanceHex(fpPng.dhash, fpJpeg.dhash);
  assert.ok(distSame <= 4, `expected low Hamming distance for recompressed image, got ${distSame}`);

  const distDiff = hammingDistanceHex(fpPng.dhash, fpOther.dhash);
  assert.ok(distDiff > 20, `expected high Hamming distance for inverted image, got ${distDiff}`);

  const bindings = [{ action: "allow", sha256: fpPng.sha256, dhash: fpPng.dhash }];
  const exactHit = matchStickerBinding(bindings, fpPng, { maxDistance: 8 });
  assert.equal(exactHit?.matchType, "sha256");
  assert.equal(exactHit?.distance, 0);

  const dhashHit = matchStickerBinding(bindings, fpJpeg, { maxDistance: 8 });
  assert.equal(dhashHit?.matchType, "dhash");
  assert.equal(dhashHit?.binding.action, "allow");

  assert.equal(matchStickerBinding(bindings, fpOther, { maxDistance: 8 }), null);

  // Degenerate flat/monochrome PNG yields dhash=null so blank screenshots never collide via dHash
  const flatWhite = new PNG({ width: 16, height: 16 });
  flatWhite.data.fill(255);
  const flatBlack = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < 16 * 16; i++) {
    flatBlack.data[i * 4 + 3] = 255;
  }
  const fpWhite = computeImageFingerprint(PNG.sync.write(flatWhite));
  const fpBlack = computeImageFingerprint(PNG.sync.write(flatBlack));
  assert.equal(fpWhite.dhash, null);
  assert.equal(fpBlack.dhash, null);
  assert.equal(
    matchStickerBinding([{ action: "status", sha256: fpWhite.sha256, dhash: fpWhite.dhash }], fpBlack, {
      maxDistance: 8,
    }),
    null,
  );
});

test("Bridge /bind 2-step zero-typing wizard, sticker binding to bind/allow/new/cancel/status, timeout, and no-prompt passthrough", async () => {
  const sentToWechat = [];
  const sentToOrca = [];
  const cancelCalls = [];
  const approvalCalls = [];
  let startSessionCount = 0;

  const stickerAllowPng = makeGradientPng(32, 32, { shift: 0, transparentBg: true });
  const stickerAllowJpegRecompressed = makePatternJpegFromPng(stickerAllowPng, { quality: 72 });
  const stickerBindPng = makeDistinctPng(32, 32);
  const stickerStatusGif = makeGif(16, 16);

  const memSettings = {
    botName: "Alpha",
    boundUserId: "u1",
    allowedSenders: ["u1"],
    stickerBindings: [],
    stickerDhashThreshold: 8,
    bindWizardTtlMs: 120_000,
    ackThresholdMs: 0,
    maxSegmentChars: 1800,
    inboxRetentionDays: 7,
  };
  const memState = {
    getUpdatesBuf: "",
    lastPcActiveAt: 0,
    mutedUntil: 0,
    wechatMsgIds: [],
    contextTokens: { u1: "ct1" },
    activeRouteSessionId: null,
    authStatus: "ok",
    sessionCursors: {
      home_1: { lastHistorySeq: 1, lastHistoryEpoch: "e1", bootstrapped: true, lastBackgroundSeq: 1 },
    },
    notifiedPromptKeys: [],
  };

  const fakeOrca = {
    _homeCache: { botId: "b1", name: "Alpha", chatSessionId: "home_1" },
    async resolveHomeChat() {
      return this._homeCache;
    },
    async startBotSession() {
      startSessionCount++;
      return `new_${startSessionCount}`;
    },
    async sendMessage(sessionId, blocks) {
      sentToOrca.push({ sessionId, blocks });
      return { ok: true, clientOperationId: `op-${sentToOrca.length}` };
    },
    async cancelSession(sessionId) {
      cancelCalls.push(sessionId);
      return { ok: true };
    },
    async respondToApproval(p) {
      approvalCalls.push(p);
      return { ok: true };
    },
  };

  const bridge = new Bridge({
    orca: fakeOrca,
    orcaWs: { subscribed: true, status: () => ({ connected: true, subscribed: true, mode: "ws_realtime" }), stop() {} },
    state: memState,
    settings: memSettings,
    creds: { WEIXIN_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "b1" },
    loadSettingsFn: () => memSettings,
    saveSettingsFn: (s) => Object.assign(memSettings, s),
    loadCredentialsFn: () => ({ WEIXIN_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "b1" }),
    saveStateFn: () => {},
    downloadImageFn: async ({ item }) => ({ buf: item.image_item._mockBuf, kind: "image" }),
    persistImageBufferFn: (buf) => ({
      path: `/tmp/mock-inbox/img-${buf.length}.jpg`,
      filename: `img-${buf.length}.jpg`,
      bytes: buf.length,
      kind: "image",
    }),
    log: () => {},
  });
  bridge.pushToOwner = async (text) => {
    sentToWechat.push(text);
  };

  const textMsg = (t) => ({ from_user_id: "u1", context_token: "ct", item_list: [{ type: 1, text_item: { text: t } }] });
  const imgMsg = (buf) => ({
    from_user_id: "u1",
    context_token: "ct",
    item_list: [{ type: 2, image_item: { _mockBuf: buf } }],
  });

  // 1. Standalone 🏷️ opens interactive Markdown table menu
  await bridge.handleInboundMessage(textMsg("🏷️"));
  assert.match(sentToWechat.at(-1), /\|\s*`1`\s*\|\s*`allow`\s*\|/);
  assert.match(sentToWechat.at(-1), /\|\s*`9`\s*\|\s*`bind`\s*\|/);
  assert.match(sentToWechat.at(-1), /\|\s*`0`\s*\|\s*`取消`\s*\|/);

  // 2. Choose "1" -> waits for image -> sends PNG -> bound to allow!
  await bridge.handleInboundMessage(textMsg("1"));
  assert.match(sentToWechat.at(-1), /请在 2 分钟内发送要绑定到 \[allow\]/);
  await bridge.handleInboundMessage(imgMsg(stickerAllowPng));
  assert.match(sentToWechat.at(-1), /已绑定图片表情到 \[allow\]/);
  assert.equal(memSettings.stickerBindings.length, 1);

  // 3. Direct 🔗 bind -> sends sticker -> bound to `bind` itself!
  await bridge.handleInboundMessage(textMsg("🔗 bind"));
  assert.match(sentToWechat.at(-1), /\[bind\]/);
  await bridge.handleInboundMessage(imgMsg(stickerBindPng));
  assert.equal(memSettings.stickerBindings.length, 2);

  // 4. Send the `bind` sticker directly (zero typing!) -> pops interactive menu! Then press 0 to exit
  await bridge.handleInboundMessage(imgMsg(stickerBindPng));
  assert.match(sentToWechat.at(-1), /请选择要绑定的动作/);
  await bridge.handleInboundMessage(textMsg("0"));
  assert.match(sentToWechat.at(-1), /已取消表情包绑定向导/);

  // 5. Wizard timeout auto-expires (2m) and does not intercept subsequent messages
  await bridge.handleInboundMessage(textMsg("/bind status"));
  const wizard = bridge._pendingBinds.get("u1");
  wizard.expiresAt = Date.now() - 1000;
  await bridge.handleInboundMessage(textMsg("正常对话文本"));
  assert.equal(sentToOrca.at(-1)?.blocks[0]?.text, "正常对话文本");

  // 6. Bind status to GIF sticker using /bind status -> then trigger via GIF -> returns 📊 status without reaching Bot!
  await bridge.handleInboundMessage(textMsg("/bind status"));
  await bridge.handleInboundMessage(imgMsg(stickerStatusGif));
  const orcaCountBeforeStatus = sentToOrca.length;
  await bridge.handleInboundMessage(imgMsg(stickerStatusGif));
  assert.equal(sentToOrca.length, orcaCountBeforeStatus);
  assert.match(sentToWechat.at(-1), /📊 Bridge 状态摘要/);

  // 7. Recompressed JPEG matching `allow` binding when NO prompt is pending MUST pass through as image-ref to Bot!
  await bridge.handleInboundMessage(imgMsg(stickerAllowJpegRecompressed));
  assert.equal(sentToOrca.length, orcaCountBeforeStatus + 1);
  assert.equal(sentToOrca.at(-1).blocks[0].type, "image-ref");
  assert.equal(approvalCalls.length, 0);

  // 8. Recompressed JPEG matching `allow` binding when an approval prompt IS pending MUST approve via dHash!
  bridge._pendingPrompts.set("ap_bind_1", {
    kind: "approval",
    itemId: "ap_bind_1",
    revision: 1,
    sessionId: "home_1",
    shortIndex: 1,
    options: [
      { num: 1, id: "allow_once", label: "允许", intent: "allow_once" },
      { num: 2, id: "reject_once", label: "拒绝", intent: "reject_once" },
    ],
  });
  await bridge.handleInboundMessage(imgMsg(stickerAllowJpegRecompressed));
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].optionId, "allow_once");

  // 9. Functional emojis: 🔇 2h, 📊, 🛑, 🔗 text passthrough
  await bridge.handleInboundMessage(textMsg("🔇 2h"));
  assert.match(sentToWechat.at(-1), /120 分钟/);
  await bridge.handleInboundMessage(textMsg("🛑"));
  assert.deepEqual(cancelCalls, ["home_1"]);
  await bridge.handleInboundMessage(textMsg("🔔"));
  assert.match(sentToWechat.at(-1), /已取消静音/);
  await bridge.handleInboundMessage(textMsg("🔗 https://example.com"));
  assert.equal(sentToOrca.at(-1).blocks[0].text, "🔗 https://example.com");

  // 10. /binds and /unbind
  await bridge.handleInboundMessage(textMsg("/binds"));
  assert.match(sentToWechat.at(-1), /allow/);
  assert.match(sentToWechat.at(-1), /bind/);
  await bridge.handleInboundMessage(textMsg("/unbind allow"));
  assert.equal(memSettings.stickerBindings.some((b) => b.action === "allow"), false);
  await bridge.handleInboundMessage(textMsg("/unbind all"));
  assert.equal(memSettings.stickerBindings.length, 0);

  // 11. Bind WeChat built-in emoji [旺柴] -> status, Unicode emoji 🔥 -> allow, and reject [动画表情] / empty item_list
  assert.equal(parseBindableEmojiToken("[旺柴]")?.token, "[旺柴]");
  assert.equal(parseBindableEmojiToken("[666]")?.token, "[666]");
  assert.equal(parseBindableEmojiToken("🔥")?.token, "🔥");
  assert.equal(parseBindableEmojiToken("/:dig")?.token, "/:dig");
  assert.equal(parseBindableEmojiToken("\uE056")?.token, "\uE056");
  assert.equal(parseBindableEmojiToken("[动画表情]")?.rejected, "placeholder");
  assert.equal(parseBindableEmojiToken("8"), null);
  assert.equal(parseBindableEmojiToken("正常消息"), null);

  await bridge.handleInboundMessage(textMsg("/bind status"));
  await bridge.handleInboundMessage(textMsg("[动画表情]"));
  assert.match(sentToWechat.at(-1), /通用占位符/);
  await bridge.handleInboundMessage({ from_user_id: "u1", context_token: "ct", item_list: [] });
  assert.match(sentToWechat.at(-1), /未下发该收藏表情包的内容/);
  await bridge.handleInboundMessage(textMsg("[旺柴]"));
  assert.match(sentToWechat.at(-1), /已绑定表情「\[旺柴\]」到 \[status\]/);

  const orcaBeforeEmojiStatus = sentToOrca.length;
  await bridge.handleInboundMessage(textMsg("[旺柴]"));
  assert.equal(sentToOrca.length, orcaBeforeEmojiStatus);
  assert.match(sentToWechat.at(-1), /📊 Bridge 状态摘要/);
  assert.match(sentToWechat.at(-1), /status\(\[旺柴\]\)/);

  // Bind 🔥 -> allow: passthrough when no prompt, approve when prompt pending
  await bridge.handleInboundMessage(textMsg("/bind allow"));
  await bridge.handleInboundMessage(textMsg("🔥"));
  assert.equal(matchEmojiBinding(memSettings.stickerBindings, "🔥")?.binding.action, "allow");

  await bridge.handleInboundMessage(textMsg("🔥"));
  assert.equal(sentToOrca.at(-1).blocks[0].text, "🔥");

  bridge._pendingPrompts.set("ap_emoji_bind", {
    kind: "approval",
    itemId: "ap_emoji_bind",
    revision: 1,
    sessionId: "home_1",
    shortIndex: 2,
    options: [
      { num: 1, id: "allow_once", label: "允许", intent: "allow_once" },
      { num: 2, id: "reject_once", label: "拒绝", intent: "reject_once" },
    ],
  });
  const approvalsBefore = approvalCalls.length;
  await bridge.handleInboundMessage(textMsg("🔥"));
  assert.equal(approvalCalls.length, approvalsBefore + 1);
  assert.equal(approvalCalls.at(-1).itemId, "ap_emoji_bind");
});
