import test from "node:test";
import assert from "node:assert/strict";
import { Bridge, mergeCoalescedBlocks } from "../src/bridge.js";
import { DEFAULTS } from "../src/config.js";
import { OrcaClient } from "../src/orca-rpc.js";
import {
  parseCommand,
  parseFunctionalEmoji,
  normalizeBindAction,
  describeBindAction,
  keycapEmojiForIndex,
} from "../src/rules.js";

function makeTextMsg(text, sender = "owner@im.wechat") {
  return {
    from_user_id: sender,
    context_token: "ctx-1",
    message_type: 1,
    item_list: [{ type: 1, text_item: { text } }],
  };
}

function makeMockOrca({ bots, envName = "local", isRemote = false } = {}) {
  const sent = [];
  const approvals = [];
  const questions = [];
  const cancelled = [];
  const uploads = [];
  const histories = new Map();
  let newCounter = 0;

  return {
    envName,
    isRemote,
    sent,
    approvals,
    questions,
    cancelled,
    uploads,
    histories,
    _homeCache: bots[0]
      ? {
          botId: bots[0].id,
          name: bots[0].name,
          chatSessionId: bots[0].chatSessionId,
          paused: false,
        }
      : null,
    async listBots() {
      return bots;
    },
    async resolveHomeChat() {
      const b = bots[0];
      return {
        botId: b.id,
        name: b.name,
        chatSessionId: b.chatSessionId,
        paused: false,
      };
    },
    async startBotSession({ botId } = {}) {
      newCounter += 1;
      const sid = `${envName}-new-${botId}-${newCounter}`;
      histories.set(sid, { epoch: "ep-1", working: false, items: [] });
      return sid;
    },
    async sendMessage(sessionId, blocks) {
      const clientOperationId = `${Date.now()}-${envName}-${sent.length + 1}`;
      sent.push({ sessionId, blocks, clientOperationId });
      return { ok: true, clientOperationId };
    },
    async sendText(sessionId, text) {
      return this.sendMessage(sessionId, [{ type: "text", text }]);
    },
    async uploadAttachment(sessionId, { name, buf }) {
      uploads.push({ sessionId, name, bytes: buf.length });
      return { path: `/remote/uploads/${name}` };
    },
    async historyTailFor(sessionId) {
      return histories.get(sessionId) || { epoch: "ep-1", working: false, items: [] };
    },
    async historyAfterFor(sessionId) {
      return histories.get(sessionId) || { epoch: "ep-1", working: false, items: [] };
    },
    async cancelSession(sessionId) {
      cancelled.push(sessionId);
      return { ok: true };
    },
    async respondToApproval(params) {
      approvals.push(params);
      return { ok: true };
    },
    async respondToQuestion(params) {
      questions.push(params);
      return { ok: true };
    },
  };
}

function makeMultiBotBridge({ remoteOnline = true } = {}) {
  const localOrca = makeMockOrca({
    envName: "local",
    isRemote: false,
    bots: [{ id: "bot-alpha", name: "Alpha", chatSessionId: "sess-alpha-home", paused: false }],
  });
  const remoteBots = [
    { id: "bot-ops", name: "OpsBot", chatSessionId: "sess-ops-home", paused: false },
    { id: "bot-doc", name: "DocBot", chatSessionId: "sess-doc-home", paused: false },
    { id: "bot-research", name: "ResearchBot", chatSessionId: "sess-research-home", paused: false },
  ];
  const remoteOrca = makeMockOrca({
    envName: "RemoteHost",
    isRemote: true,
    bots: remoteBots,
  });
  // Seed pre-existing history on remote bots to ensure switching bootstraps silently without replaying old msgs
  remoteOrca.histories.set("sess-ops-home", {
    epoch: "ep-r1",
    working: false,
    items: [
      {
        itemId: "old-1",
        sequence: 10,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "旧历史消息不应重放" }] },
      },
    ],
  });

  const pushed = [];
  const logs = [];
  let settings = {
    botName: "Alpha",
    botIcons: { Alpha: "⚡", OpsBot: "🔧", DocBot: "📋", ResearchBot: "🚀" },
    allowedSenders: ["owner@im.wechat"],
    ackThresholdMs: 0,
    pcActiveSilenceSec: 600,
    stickerBindings: [],
    stickerDhashThreshold: 8,
    bindWizardTtlMs: 120_000,
    includePairedEnvironments: true,
  };
  const state = {
    getUpdatesBuf: "",
    lastPcActiveAt: 0,
    mutedUntil: 0,
    wechatMsgIds: [],
    contextTokens: {},
    activeBotKey: null,
    activeRouteSessionId: null,
    activeRouteSessionByBot: {},
    sessionCursors: {},
    notifiedPromptKeys: [],
  };

  let onlineFlag = remoteOnline;
  const remoteWs = {
    get subscribed() {
      return onlineFlag;
    },
    status() {
      return {
        connected: onlineFlag,
        subscribed: onlineFlag,
        mode: onlineFlag ? "ws_realtime" : "fallback_poll",
        endpoint: "ws://192.0.2.10:6768",
      };
    },
    stop() {},
  };

  const bridge = new Bridge({
    wc: { setToken() {} },
    orca: localOrca,
    orcaWs: {
      subscribed: true,
      status: () => ({ connected: true, subscribed: true, mode: "ws_realtime" }),
      stop() {},
    },
    remoteRuntimes: {
      "RemoteHost": {
        env: { name: "RemoteHost", endpoint: "ws://192.0.2.10:6768" },
        ws: remoteWs,
        orca: remoteOrca,
        bots: remoteBots,
      },
    },
    settings,
    state,
    creds: { WEIXIN_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "acc" },
    loadSettingsFn: () => settings,
    saveSettingsFn: (next) => {
      settings = next;
    },
    saveStateFn: () => {},
    log: (m, lvl = "info") => logs.push({ m, lvl }),
  });
  bridge.pushToOwner = async (text) => {
    pushed.push(text);
  };

  return {
    bridge,
    localOrca,
    remoteOrca,
    pushed,
    logs,
    state,
    getSettings: () => settings,
    setRemoteOnline: (v) => {
      onlineFlag = v;
    },
  };
}

test("parseFunctionalEmoji and parseCommand support 1-icon Bot switching without intercepting normal chat", () => {
  assert.deepEqual(parseFunctionalEmoji("🤖"), { cmd: "bot", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🔀"), { cmd: "bot", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("🔄"), { cmd: "bot", arg: "next" });
  assert.deepEqual(parseFunctionalEmoji("1️⃣"), { cmd: "bot", arg: "1" });
  assert.deepEqual(parseFunctionalEmoji("2\u20E3"), { cmd: "bot", arg: "2" });
  assert.deepEqual(parseFunctionalEmoji("9️⃣"), { cmd: "bot", arg: "9" });
  assert.deepEqual(parseFunctionalEmoji("🏷️ bot:OpsBot"), { cmd: "bind", arg: "bot:OpsBot" });
  assert.deepEqual(parseFunctionalEmoji("🏷️ 10"), { cmd: "bind", arg: "10" });

  // Must NOT intercept normal chat
  assert.equal(parseFunctionalEmoji("🤖 帮我写个脚本"), null);
  assert.equal(parseFunctionalEmoji("1️⃣ 方案更好"), null);
  assert.equal(parseFunctionalEmoji("🔄 刷新一下"), null);
  assert.equal(parseFunctionalEmoji("0️⃣"), null);

  assert.deepEqual(parseCommand("/bot"), { cmd: "bot", arg: "" });
  assert.deepEqual(parseCommand("/bots"), { cmd: "bot", arg: "" });
  assert.deepEqual(parseCommand("/bot OpsBot"), { cmd: "bot", arg: "OpsBot" });
  assert.deepEqual(parseCommand("/bot 2"), { cmd: "bot", arg: "2" });

  assert.equal(normalizeBindAction("bot:OpsBot"), "bot:OpsBot");
  assert.equal(normalizeBindAction("bot:NEXT"), "bot:next");
  assert.equal(describeBindAction("bot:OpsBot"), "一键切换至【OpsBot】");
  assert.equal(keycapEmojiForIndex(2), "2️⃣");
});

test("DEFAULTS.botName is null and resolveHomeChat auto-selects the first active bot", async () => {
  assert.equal(DEFAULTS.botName, null);

  const bots = [
    { id: "bot-paused", name: "PausedBot", chatSessionId: "sess-paused-home", paused: true },
    { id: "bot-alpha", name: "Alpha", chatSessionId: "sess-alpha-home", paused: false },
    { id: "bot-ops", name: "OpsBot", chatSessionId: "sess-ops-home", paused: false },
  ];
  const callFn = async (method) => (method === "bots.list" ? { bots } : null);

  // botName unset (DEFAULTS.botName === null) -> first online non-paused bot wins, paused bots are skipped
  const auto = new OrcaClient({ botName: DEFAULTS.botName, callFn });
  const home = await auto.resolveHomeChat();
  assert.equal(home.name, "Alpha");
  assert.equal(home.chatSessionId, "sess-alpha-home");

  // Explicit botName still takes precedence over auto-selection
  const explicit = new OrcaClient({ botName: "OpsBot", callFn });
  const explicitHome = await explicit.resolveHomeChat();
  assert.equal(explicitHome.name, "OpsBot");
  assert.equal(explicitHome.chatSessionId, "sess-ops-home");
});

test("1-icon Bot switching via 2️⃣, 🔄, 🤖 menu picker, silent cursor bootstrap, and message routing", async () => {
  const { bridge, localOrca, remoteOrca, pushed } = makeMultiBotBridge();

  // 1. Open menu with 🤖 -> lists Alpha (#1) + RemoteHost bots in compact Markdown table with bot icons
  await bridge.handleInboundMessage(makeTextMsg("🤖"));
  assert.match(pushed.at(-1), /1️⃣\s*\|\s*⚡ \*\*Alpha\*\*\s*✅\s*\|\s*🟢 local/);
  assert.match(pushed.at(-1), /🔧 \*\*OpsBot\*\*.*🟢 RemoteHost/);
  assert.match(pushed.at(-1), /📋 \*\*DocBot\*\*.*🟢 RemoteHost/);
  assert.match(pushed.at(-1), /🚀 \*\*ResearchBot\*\*.*🟢 RemoteHost/);

  // 1.5 Direct 1-icon switch using Bot's own icon (🔧 -> OpsBot, ⚡ / WeChat /:li / [闪电] -> Alpha)
  await bridge.handleInboundMessage(makeTextMsg("🔧"));
  assert.match(pushed.at(-1), /已切换至【OpsBot】/);
  await bridge.handleInboundMessage(makeTextMsg("/:li"));
  assert.match(pushed.at(-1), /已切换至【Alpha】/);
  await bridge.handleInboundMessage(makeTextMsg("🔧"));
  assert.match(pushed.at(-1), /已切换至【OpsBot】/);
  await bridge.handleInboundMessage(makeTextMsg("⚡"));
  assert.match(pushed.at(-1), /已切换至【Alpha】/);

  // 2. Normal text clears bot picker and forwards to active bot (Alpha) without trapping
  await bridge.handleInboundMessage(makeTextMsg("普通聊天不该被拦截"));
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].sessionId, "sess-alpha-home");

  // 3. Direct 1-icon jump via 2️⃣ -> switches to #2 bot on RemoteHost without replaying old history
  const bots = await bridge.listAllBots();
  const secondBot = bots[1];
  await bridge.handleInboundMessage(makeTextMsg("2️⃣"));
  assert.match(pushed.at(-1), new RegExp(`已切换至【${secondBot.name}】`));
  assert.equal(
    pushed.some((p) => p.includes("旧历史消息不应重放")),
    false,
  );

  // 4. Send message while on secondBot -> routes to remoteOrca, reply arrives prefixed with 【Bot名】
  await bridge.handleInboundMessage(makeTextMsg("帮我看下状态"));
  assert.equal(remoteOrca.sent.length, 1);
  assert.equal(remoteOrca.sent[0].sessionId, secondBot.chatSessionId);

  const curHist = remoteOrca.histories.get(secondBot.chatSessionId) || { epoch: "ep-r1", items: [] };
  remoteOrca.histories.set(secondBot.chatSessionId, {
    epoch: curHist.epoch,
    working: false,
    items: [
      ...(curHist.items || []),
      {
        itemId: "r-reply-1",
        sequence: 20,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "全部正常" }] },
      },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "completion", completion: { sessionId: secondBot.chatSessionId } },
    { envName: "RemoteHost" },
  );
  // #2 in menu order is DocBot (📋 icon)
  assert.equal(pushed.at(-1), `> **📋 ${secondBot.name}**\n\n全部正常`);

  // 5. 🔄 cycles to next bot (#3), and 1️⃣ jumps straight back to Alpha
  await bridge.handleInboundMessage(makeTextMsg("🔄"));
  assert.match(pushed.at(-1), new RegExp(`已切换至【${bots[2].name}】`));

  await bridge.handleInboundMessage(makeTextMsg("1️⃣"));
  assert.match(pushed.at(-1), /已切换至【Alpha】/);
});

test("Mid-turn Bot switch still delivers remote reply and routes remote prompt approval to remote host", async () => {
  const { bridge, localOrca, remoteOrca, pushed } = makeMultiBotBridge();

  // Switch to OpsBot
  await bridge.handleInboundMessage(makeTextMsg("/bot OpsBot"));
  assert.match(pushed.at(-1), /已切换至【OpsBot】/);

  // Ask OpsBot something
  await bridge.handleInboundMessage(makeTextMsg("执行检查"));
  assert.equal(remoteOrca.sent.length, 1);

  // Immediately tap 1️⃣ to switch back to Alpha BEFORE OpsBot responds
  await bridge.handleInboundMessage(makeTextMsg("1️⃣"));
  assert.match(pushed.at(-1), /已切换至【Alpha】/);

  // OpsBot raises an approval prompt AND later finishes its reply
  remoteOrca.histories.set("sess-ops-home", {
    epoch: "ep-r1",
    working: true,
    items: [
      {
        itemId: "prompt-ops-1",
        sequence: 11,
        revision: 1,
        body: {
          kind: "approval",
          resolution: { state: "pending" },
          title: "允许执行 systemctl restart？",
          options: [
            { id: "allow_once", label: "允许一次", kind: "allow" },
            { id: "deny", label: "拒绝", kind: "deny" },
          ],
        },
      },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "prompt", prompt: { sessionId: "sess-ops-home" } },
    { envName: "RemoteHost" },
  );
  assert.match(pushed.at(-1), /🔧 OpsBot/);
  assert.match(pushed.at(-1), /允许执行 systemctl restart/);

  // Owner taps 👍 while activeBot is Alpha -> must resolve on remoteOrca (OpsBot), NOT localOrca!
  await bridge.handleInboundMessage(makeTextMsg("👍"));
  assert.equal(remoteOrca.approvals.length, 1);
  assert.equal(remoteOrca.approvals[0].itemId, "prompt-ops-1");
  assert.equal(localOrca.approvals.length, 0);
  assert.match(pushed.at(-1), /🔧 OpsBot.*已允许/);

  // OpsBot finishes its turn -> reply still delivered with 🔧 OpsBot badge + 临时回复 tag
  remoteOrca.histories.set("sess-ops-home", {
    epoch: "ep-r1",
    working: false,
    items: [
      {
        itemId: "ops-done-1",
        sequence: 12,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "重启完成" }] },
      },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "completion", completion: { sessionId: "sess-ops-home" } },
    { envName: "RemoteHost" },
  );
  assert.equal(pushed.at(-1), "> **🔧 OpsBot** · `临时回复`\n\n重启完成");
});

test("Idle remote bots never push unsolicited background messages, and offline remote bots fail safely", async () => {
  const { bridge, remoteOrca, pushed, setRemoteOnline } = makeMultiBotBridge();

  // Active bot is Alpha (default). Remote bot DocBot completes a background task on RemoteHost -> must stay silent!
  remoteOrca.histories.set("sess-doc-home", {
    epoch: "ep-w1",
    working: false,
    items: [
      {
        itemId: "doc-bg-1",
        sequence: 5,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "后台自言自语" }] },
      },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "completion", completion: { sessionId: "sess-doc-home" } },
    { envName: "RemoteHost" },
  );
  assert.equal(pushed.length, 0);

  // Take RemoteHost offline -> switching to OpsBot reports offline cleanly
  setRemoteOnline(false);
  await bridge.handleInboundMessage(makeTextMsg("/bot OpsBot"));
  assert.match(pushed.at(-1), /离线/);
});

test("Zero-typing /bind wizard (🏷️ -> 10 -> pick bot -> emoji) enables custom 1-icon Bot switching", async () => {
  const { bridge, pushed, getSettings } = makeMultiBotBridge();

  // Step 1: 🏷️ opens 1..10 Markdown table menu
  await bridge.handleInboundMessage(makeTextMsg("🏷️"));
  assert.match(pushed.at(-1), /\|\s*`10`\s*\|\s*`bot`\s*\|/);

  // Step 2: Reply 10 -> opens Bot picker menu
  await bridge.handleInboundMessage(makeTextMsg("10"));
  assert.match(pushed.at(-1), /请选择要绑定的目标 Bot/);
  assert.match(pushed.at(-1), /OpsBot/);

  // Find OpsBot's index in discovered bots
  const bots = await bridge.listAllBots();
  const opsIdx = bots.findIndex((b) => b.name === "OpsBot") + 1;

  // Step 3: Pick OpsBot -> asks for emoji/image
  await bridge.handleInboundMessage(makeTextMsg(String(opsIdx)));
  assert.match(pushed.at(-1), /\[bot:OpsBot\]/);

  // Step 4: Send single emoji 🔧 -> bound!
  await bridge.handleInboundMessage(makeTextMsg("🔧"));
  assert.match(pushed.at(-1), /已绑定表情「🔧」到 \[bot:OpsBot\]/);
  assert.equal(getSettings().stickerBindings.length, 1);

  // Step 5: Tap 🔧 -> instant 1-icon switch to OpsBot!
  await bridge.handleInboundMessage(makeTextMsg("🔧"));
  assert.match(pushed.at(-1), /已切换至【OpsBot】/);

  // /unbind bot:OpsBot removes it cleanly
  await bridge.handleInboundMessage(makeTextMsg("/unbind bot:OpsBot"));
  assert.match(pushed.at(-1), /已解除 \[bot:OpsBot\]/);
  assert.equal(getSettings().stickerBindings.length, 0);
});

test("OrcaClient.uploadAttachment chunks buffer and commits remote path", async () => {
  const calls = [];
  const client = new OrcaClient({
    envName: "RemoteHost",
    isRemote: true,
    callFn: async (method, params) => {
      calls.push({ method, params });
      if (method === "agentSessionAttachment.uploadStart") return { uploadId: "u-1" };
      if (method === "agentSessionAttachment.uploadAppend") return { ok: true };
      if (method === "agentSessionAttachment.uploadCommit") return { path: "/remote/uploads/pic.jpg" };
      return null;
    },
  });
  const res = await client.uploadAttachment("sess-1", { name: "pic.jpg", buf: Buffer.from("hello-img") });
  assert.equal(res.path, "/remote/uploads/pic.jpg");
  assert.deepEqual(
    calls.map((c) => c.method),
    [
      "agentSessionAttachment.uploadStart",
      "agentSessionAttachment.uploadAppend",
      "agentSessionAttachment.uploadCommit",
    ],
  );
  assert.equal(calls[1].params.contentBase64, Buffer.from("hello-img").toString("base64"));
});

test("Quoting a Bot message temporarily routes to that Bot/session without changing global default Bot", async () => {
  const { bridge, localOrca, remoteOrca, pushed, state } = makeMultiBotBridge();

  // Default active bot is Alpha.
  // 1) Quote via message text badge (`> **🔧 OpsBot**\n\nK3s 节点内存偏高`) -> temp routes to OpsBot!
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 1,
        text_item: { text: "帮我查一下具体哪个 Pod" },
        ref_msg: {
          title: "引用消息",
          message_item: {
            type: 1,
            text_item: { text: "> **🔧 OpsBot**\n\nK3s 节点内存偏高" },
          },
        },
      },
    ],
  });

  // Sent to remote OpsBot with quoted context stripped of badge, NOT to local Alpha
  assert.equal(remoteOrca.sent.length, 1);
  assert.equal(remoteOrca.sent[0].sessionId, "sess-ops-home");
  assert.match(remoteOrca.sent[0].blocks[0].text, /\[引用消息\]\n> K3s 节点内存偏高\n\n帮我查一下具体哪个 Pod/);
  assert.equal(localOrca.sent.length, 0);
  // Global activeBotKey remains null (default Alpha)!
  assert.equal(state.activeBotKey, null);

  // OpsBot replies -> arrives with 🔧 OpsBot · 临时回复 badge
  remoteOrca.histories.set("sess-ops-home", {
    epoch: "ep-r1",
    working: false,
    items: [
      {
        itemId: "ops-q-1",
        sequence: 15,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "是 prometheus 占了 2.1G" }] },
      },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "completion", completion: { sessionId: "sess-ops-home" } },
    { envName: "RemoteHost" },
  );
  assert.equal(pushed.at(-1), "> **🔧 OpsBot** · `临时回复`\n\n是 prometheus 占了 2.1G");

  // Next unquoted message still routes to global default Alpha!
  await bridge.handleInboundMessage(makeTextMsg("继续写代码"));
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].sessionId, "sess-alpha-home");

  // 2) ID-only ref_msg (svr_id) matching a historical /new session on DocBot routes back to that exact /new session!
  state.sentWechatMsgs.push({
    msgIds: ["9876543210987654321"],
    botKey: "RemoteHost:bot-doc",
    botName: "DocBot",
    envName: "RemoteHost",
    sessionId: "sess-doc-new-42",
    isHome: false,
    promptShortIndex: null,
    preview: "> **📋 DocBot** · `新会话` 周报草稿已就绪",
    bodyPreview: "周报草稿已就绪",
    at: Date.now(),
  });
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 1,
        text_item: { text: "把第三点再精简下" },
        ref_msg: { svr_id: "9876543210987654321" },
      },
    ],
  });
  assert.equal(remoteOrca.sent.length, 2);
  assert.equal(remoteOrca.sent[1].sessionId, "sess-doc-new-42");
  assert.match(remoteOrca.sent[1].blocks[0].text, /\[引用消息\]\n> 周报草稿已就绪\n\n把第三点再精简下/);
  assert.equal(state.activeBotKey, null);

  // 3) Quoting an unattributed message (e.g. owner's own message) stays on active bot (Alpha) with quote context
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 1,
        text_item: { text: "顺便加个单测" },
        ref_msg: {
          message_item: { type: 1, text_item: { text: "帮我改一下路由逻辑" } },
        },
      },
    ],
  });
  assert.equal(localOrca.sent.length, 2);
  assert.match(localOrca.sent[1].blocks[0].text, /\[引用消息\]\n> 帮我改一下路由逻辑\n\n顺便加个单测/);
});

test("Quoting a specific approval card #1 resolves #1 even when #2 is newer", async () => {
  const { bridge, localOrca, remoteOrca, pushed } = makeMultiBotBridge();

  // Seed two pending approval prompts: #1 on OpsBot, #2 on Alpha (newer)
  bridge._pendingPrompts.set("item-ops-1", {
    kind: "approval",
    itemId: "item-ops-1",
    revision: 1,
    sessionId: "sess-ops-home",
    shortIndex: 1,
    botKey: "RemoteHost:bot-ops",
    botName: "OpsBot",
    isPrimaryBot: false,
    options: [
      { num: 1, id: "allow_once", label: "允许一次", kind: "allow" },
      { num: 2, id: "deny", label: "拒绝", kind: "deny" },
    ],
  });
  bridge._pendingPrompts.set("item-alpha-2", {
    kind: "approval",
    itemId: "item-alpha-2",
    revision: 1,
    sessionId: "sess-alpha-home",
    shortIndex: 2,
    botKey: "local:bot-alpha",
    botName: "Alpha",
    isPrimaryBot: true,
    options: [
      { num: 1, id: "allow_once", label: "允许一次", kind: "allow" },
      { num: 2, id: "deny", label: "拒绝", kind: "deny" },
    ],
  });

  // Owner quotes prompt card #1 and replies 👍 -> must resolve #1 (OpsBot), NOT #2 (Alpha)!
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 1,
        text_item: { text: "👍" },
        ref_msg: {
          message_item: {
            type: 1,
            text_item: { text: "### 🔔 需要审批确认 #1\n> 会话：`🔧 OpsBot · Home Chat`" },
          },
        },
      },
    ],
  });

  assert.equal(remoteOrca.approvals.length, 1);
  assert.equal(remoteOrca.approvals[0].itemId, "item-ops-1");
  assert.equal(localOrca.approvals.length, 0);
  assert.match(pushed.at(-1), /🔧 OpsBot.*已允许.*#1/);
});

test("ackTimer never fires after reply has already been pushed while working=true", async () => {
  const { bridge, localOrca, pushed } = makeMultiBotBridge();
  bridge.settings.ackThresholdMs = 30;

  await bridge.handleInboundMessage(makeTextMsg("hi"));
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: true,
    items: [
      {
        itemId: "a-fast-1",
        sequence: 2,
        revision: 1,
        body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "秒回正文" }] },
      },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.length, 1);
  assert.match(pushed[0], /秒回正文/);

  // Wait past ackThresholdMs — must NOT push a stale "收到，处理中…" after reply!
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pushed.length, 1);
});

test("Consecutive same-Bot replies omit repeated header, while speaker/session/gap changes re-show it", async () => {
  const { bridge, localOrca, remoteOrca, pushed, state } = makeMultiBotBridge();

  // 1st reply from Alpha -> shows header
  await bridge.handleInboundMessage(makeTextMsg("第一句"));
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a1", sequence: 2, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复一" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.at(-1), "> **⚡ Alpha**\n\n回复一");

  // 2nd consecutive reply from Alpha (within 10m, same Home session) -> NO repeated header!
  await bridge.handleInboundMessage(makeTextMsg("第二句"));
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a1", sequence: 2, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复一" }] } },
      { itemId: "a2", sequence: 4, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复二" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.at(-1), "回复二");

  // Simulate > 10m silence gap -> 3rd reply re-shows header once!
  state.lastPushedSpeaker.at = Date.now() - 11 * 60_000;
  await bridge.handleInboundMessage(makeTextMsg("第三句"));
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a1", sequence: 2, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复一" }] } },
      { itemId: "a2", sequence: 4, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复二" }] } },
      { itemId: "a3", sequence: 6, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复三" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.at(-1), "> **⚡ Alpha**\n\n回复三");

  // Another bot (OpsBot) speaks via temp quote -> shows OpsBot header; then Alpha speaks again -> re-shows Alpha header!
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 1,
        text_item: { text: "问OpsBot" },
        ref_msg: { message_item: { type: 1, text_item: { text: "> **🔧 OpsBot**\n\n告警" } } },
      },
    ],
  });
  remoteOrca.histories.set("sess-ops-home", {
    epoch: "ep-r1",
    working: false,
    items: [
      { itemId: "ops-1", sequence: 20, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "OpsBot已处理" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent(
    { type: "completion", completion: { sessionId: "sess-ops-home" } },
    { envName: "RemoteHost" },
  );
  assert.equal(pushed.at(-1), "> **🔧 OpsBot** · `临时回复`\n\nOpsBot已处理");

  await bridge.handleInboundMessage(makeTextMsg("第四句"));
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a4", sequence: 8, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "回复四" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.at(-1), "> **⚡ Alpha**\n\n回复四");
});

test("Native WeChat sendTyping starts on inbound turn and stops cleanly on reply without text ack bubble", async () => {
  const { bridge, localOrca, pushed } = makeMultiBotBridge();
  const typingCalls = [];
  let configCalls = 0;
  bridge.wc = {
    setToken() {},
    async getConfig() {
      configCalls += 1;
      return { ret: 0, typing_ticket: "ticket-abc" };
    },
    async sendTyping({ ilinkUserId, typingTicket, status }) {
      typingCalls.push({ ilinkUserId, typingTicket, status });
      return { ret: 0 };
    },
  };
  bridge.ensureWeixin = () => bridge.wc;

  await bridge.handleInboundMessage(makeTextMsg("帮我算下"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(configCalls, 1);
  assert.deepEqual(typingCalls[0], {
    ilinkUserId: "owner@im.wechat",
    typingTicket: "ticket-abc",
    status: 1,
  });

  // Deliver reply -> stops typing with status=2 (reusing cached ticket)
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a-t1", sequence: 2, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "算好了" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(configCalls, 1); // ticket cached!
  assert.equal(typingCalls.at(-1).status, 2);
  assert.equal(pushed.some((m) => m.includes("收到，处理中")), false);
  bridge._stopTyping();
});

test("Voice Plan B sends transcript + WAV path locally, uploads WAV to remote Bot, and keeps transcript on download error", async () => {
  const { bridge, localOrca, remoteOrca } = makeMultiBotBridge();
  bridge._saveInboundMedia = async () => ({
    path: "/tmp/mock-voice.wav",
    filename: "mock-voice.wav",
    bytes: 48044,
    kind: "voice",
    transcoded: true,
  });

  // 1. Local Bot receives both WeChat ASR transcript and WAV audio path
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 3,
        voice_item: { text: "看一下奥卡进程状态。", media: { full_url: "https://cdn/v.silk" }, playtime: 3 },
      },
    ],
  });
  assert.equal(localOrca.sent.length, 1);
  assert.match(localOrca.sent[0].blocks[0].text, /\[语音消息·微信转写\]/);
  assert.match(localOrca.sent[0].blocks[0].text, /看一下奥卡进程状态。/);
  assert.match(localOrca.sent[0].blocks[0].text, /\/tmp\/mock-voice\.wav/);

  // 2. If audio download fails while transcript exists, still forward transcript gracefully
  bridge._saveInboundMedia = async () => {
    throw new Error("cdn timeout");
  };
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_type: 1,
    item_list: [
      {
        type: 3,
        voice_item: { text: "只剩转写文本也要发出去", media: { full_url: "https://cdn/v2.silk" }, playtime: 2 },
      },
    ],
  });
  assert.equal(localOrca.sent.length, 2);
  assert.match(localOrca.sent[1].blocks[0].text, /\[语音消息·微信转写\]/);
  assert.match(localOrca.sent[1].blocks[0].text, /只剩转写文本也要发出去/);
  assert.equal(remoteOrca.sent.length, 0);
});

test("Concurrent in-flight WeChat turns on the same session push each assistant seq only once", async () => {
  const { bridge, localOrca, pushed } = makeMultiBotBridge();

  // Bootstrap cursor first
  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: false, items: [] });
  await bridge.syncAllTrackedSessions({ trigger: "poll" });

  // User sends 2 consecutive WeChat messages before Bot finishes replying -> 2 concurrent turns in _inFlightTurns
  await bridge.handleInboundMessage(makeTextMsg("先发一张图的说明"));
  await bridge.handleInboundMessage(makeTextMsg("再补一句语音说明"));
  assert.equal(bridge._inFlightTurns.size, 2);

  // Bot emits intermediate reply seq=902 while still working=true
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: true,
    items: [
      { itemId: "a-902", sequence: 902, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "第一段中间回复" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.length, 1);
  assert.match(pushed[0], /第一段中间回复/);
  // Still working=true, turns remain tracked for final reply
  assert.equal(bridge._inFlightTurns.size, 2);

  // Even a ws_reconnect replay carrying seq=902 must NOT push seq=902 again
  await bridge.syncSessionHistory("sess-alpha-home", {
    orca: localOrca,
    botKey: "local:bot-alpha",
    botName: "Alpha",
    isPrimaryBot: true,
    isActiveBot: true,
    isHome: true,
    trigger: "ws_reconnect",
  });
  assert.equal(pushed.length, 1);

  // Bot emits final reply seq=956 with working=false -> pushed ONCE, and BOTH turns finish cleanly
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a-902", sequence: 902, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "第一段中间回复" }] } },
      { itemId: "a-956", sequence: 956, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "最终完整回复" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1], "最终完整回复");
  assert.equal(bridge._inFlightTurns.size, 0);
});

test("Inbound debounce defaults are 5s window / 20s max cap and mergeCoalescedBlocks preserves order", () => {
  assert.equal(DEFAULTS.inboundCoalesceMs, 5000);
  assert.equal(DEFAULTS.inboundCoalesceMaxMs, 20000);

  const merged = mergeCoalescedBlocks([
    { blocks: [{ type: "image-ref", path: "/tmp/img1.jpg" }] },
    { blocks: [{ type: "text", text: "[语音消息·微信转写]\n帮我看下这张图" }] },
    { blocks: [{ type: "text", text: "顺便看看版本号" }] },
    { blocks: [{ type: "image-ref", path: "/tmp/img2.jpg" }] },
  ]);
  assert.deepEqual(merged, [
    { type: "image-ref", path: "/tmp/img1.jpg" },
    { type: "text", text: "[语音消息·微信转写]\n帮我看下这张图\n\n顺便看看版本号" },
    { type: "image-ref", path: "/tmp/img2.jpg" },
  ]);
});

test("Inbound 5s debounce coalesces image + voice + text burst into 1 Orca send and fires sendTyping immediately", async () => {
  const { bridge, localOrca, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.inboundCoalesceMs = 60;
  memSettings.inboundCoalesceMaxMs = 200;
  memSettings.typingKeepaliveMs = 5000;

  const typingCalls = [];
  bridge.wc = {
    setToken() {},
    async getConfig() {
      return { ret: 0, typing_ticket: "ticket-coalesce-1" };
    },
    async sendTyping(p) {
      typingCalls.push(p);
      return { ret: 0 };
    },
  };
  bridge._downloadImageBuffer = async () => ({ buf: Buffer.from("fake-png-bytes") });
  bridge._persistImageBuffer = () => ({ kind: "image", path: "/tmp/burst-img.png", bytes: 14 });
  bridge._saveInboundMedia = async () => ({ kind: "audio", path: "/tmp/burst-voice.wav", bytes: 4096 });

  // Msg 1: pure image
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "100001",
    item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "p-img" } } }],
  });
  // Not yet sent to Orca, but typing indicator already lit up!
  assert.equal(localOrca.sent.length, 0);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(typingCalls.some((c) => c.status === 1), "sendTyping(1) should fire immediately on first buffered message");

  // Msg 2: voice arrives 15ms later (within 60ms debounce window)
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "100002",
    item_list: [
      {
        type: 3,
        voice_item: {
          text: "帮我分析一下上面那张图",
          media: { encrypt_query_param: "p-voice", aes_key: "00112233445566778899aabbccddeeff" },
        },
      },
    ],
  });
  assert.equal(localOrca.sent.length, 0);

  // Msg 3: follow-up text arrives 15ms later
  await new Promise((r) => setTimeout(r, 15));
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "100003",
    item_list: [{ type: 1, text_item: { text: "重点看报错那一行" } }],
  });
  assert.equal(localOrca.sent.length, 0);

  // Wait for 60ms debounce window after Msg 3 to expire
  await new Promise((r) => setTimeout(r, 95));

  assert.equal(localOrca.sent.length, 1, "All 3 burst messages should coalesce into 1 Orca send");
  assert.equal(localOrca.sent[0].blocks.length, 2);
  assert.deepEqual(localOrca.sent[0].blocks[0], { type: "image-ref", path: "/tmp/burst-img.png" });
  assert.equal(localOrca.sent[0].blocks[1].type, "text");
  assert.match(localOrca.sent[0].blocks[1].text, /帮我分析一下上面那张图/);
  assert.match(localOrca.sent[0].blocks[1].text, /\/tmp\/burst-voice\.wav/);
  assert.match(localOrca.sent[0].blocks[1].text, /重点看报错那一行/);

  // Both text-carrying inbound IDs are cached for future quoting
  const cachedIds = (bridge.state.sentWechatMsgs || []).flatMap((m) => m.msgIds || []);
  assert.ok(cachedIds.includes("100001"));
  assert.ok(cachedIds.includes("100002"));
  assert.ok(cachedIds.includes("100003"));

  await bridge.stop();
});

test("Inbound debounce max cap forces flush under continuous messages", async () => {
  const { bridge, localOrca, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.inboundCoalesceMs = 60;
  memSettings.inboundCoalesceMaxMs = 110;

  await bridge.handleInboundMessage(makeTextMsg("第1条"));
  await new Promise((r) => setTimeout(r, 40));
  await bridge.handleInboundMessage(makeTextMsg("第2条"));
  await new Promise((r) => setTimeout(r, 40));
  await bridge.handleInboundMessage(makeTextMsg("第3条"));
  // Still buffered (<110ms total), but remaining cap is ~30ms (<60ms window)
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].blocks[0].text, "第1条\n\n第2条\n\n第3条");
  await bridge.stop();
});

test("Bot switch and quote temp-route flush buffered batch first to prevent cross-Bot misrouting", async () => {
  const { bridge, localOrca, remoteOrca, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.inboundCoalesceMs = 200;
  memSettings.inboundCoalesceMaxMs = 500;

  // Buffer a message meant for Alpha (local)
  await bridge.handleInboundMessage(makeTextMsg("这是发给Alpha的"));
  assert.equal(localOrca.sent.length, 0);

  // Immediately switch to OpsBot (🔧) -> MUST flush buffered message to Alpha first!
  await bridge.handleInboundMessage(makeTextMsg("🔧"));
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].blocks[0].text, "这是发给Alpha的");
  assert.equal(remoteOrca.sent.length, 0);

  // Now buffer a message meant for OpsBot (remote)
  await bridge.handleInboundMessage(makeTextMsg("这是发给OpsBot的"));
  assert.equal(remoteOrca.sent.length, 0);

  // Immediately quote an older message from Alpha -> MUST flush OpsBot's buffer first, then send quote immediately to Alpha!
  bridge._recordSentWechatMsg(
    "Alpha之前的回复",
    { botKey: "local:bot-alpha", botName: "Alpha", envName: "local", sessionId: "sess-alpha-home", isHome: true },
    ["999001"],
  );
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    item_list: [
      {
        type: 1,
        text_item: { text: "针对Alpha这句追问" },
        ref_msg: { message_id: "999001" },
      },
    ],
  });

  assert.equal(remoteOrca.sent.length, 1);
  assert.equal(remoteOrca.sent[0].blocks[0].text, "这是发给OpsBot的");
  assert.equal(localOrca.sent.length, 2);
  assert.match(localOrca.sent[1].blocks[0].text, /针对Alpha这句追问/);
  await bridge.stop();
});

test("Cancel command (🛑) cancels unsent buffered messages cleanly without sending to Orca", async () => {
  const { bridge, localOrca, pushed, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.inboundCoalesceMs = 200;
  memSettings.inboundCoalesceMaxMs = 500;

  const typingCalls = [];
  bridge.wc = {
    setToken() {},
    async getConfig() {
      return { ret: 0, typing_ticket: "ticket-cancel-1" };
    },
    async sendTyping(p) {
      typingCalls.push(p);
      return { ret: 0 };
    },
  };

  await bridge.handleInboundMessage(makeTextMsg("发错了一句"));
  await bridge.handleInboundMessage(makeTextMsg("还有一句"));
  assert.equal(localOrca.sent.length, 0);

  // User hits 🛑 during the 5s window
  await bridge.handleInboundMessage(makeTextMsg("🛑"));

  // Wait past debounce window to ensure nothing gets sent later
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(localOrca.sent.length, 0, "Cancelled buffered messages must never be sent to Orca");
  assert.equal(localOrca.cancelled.length, 0, "Idle session should not be sent an unnecessary cancelSession RPC");
  assert.ok(pushed.some((m) => /已取消 2 条尚未发出的缓冲\/排队消息/.test(m)));
  assert.ok(typingCalls.some((c) => c.status === 2), "sendTyping(2) should stop typing indicator on cancel");
  await bridge.stop();
});

test("Rush trigger defaults, functional emojis, slash commands, and /bind action #11", () => {
  assert.equal(DEFAULTS.queueWhenBusy, true);
  assert.ok(Array.isArray(DEFAULTS.rushIcons) && DEFAULTS.rushIcons.includes("⏩") && DEFAULTS.rushIcons.includes("❗"));
  assert.deepEqual(parseFunctionalEmoji("⏩"), { cmd: "rush", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("⏭️"), { cmd: "rush", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("❗"), { cmd: "rush", arg: "" });
  assert.deepEqual(parseFunctionalEmoji("‼️"), { cmd: "rush", arg: "" });
  assert.deepEqual(parseCommand("/rush"), { cmd: "rush", arg: "" });
  assert.deepEqual(parseCommand("/now"), { cmd: "rush", arg: "" });
  assert.equal(normalizeBindAction("11"), "rush");
  assert.equal(normalizeBindAction("now"), "rush");
  assert.equal(normalizeBindAction("rush"), "rush");
});

test("Busy session queues follow-up messages without interrupting and auto-drains on completion", async () => {
  const { bridge, localOrca, pushed, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.queueWhenBusy = true;
  memSettings.inboundCoalesceMs = 40;
  memSettings.inboundCoalesceMaxMs = 150;

  // Bootstrap cursor
  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: false, items: [] });
  await bridge.syncAllTrackedSessions({ trigger: "poll" });

  // Turn 1 starts and becomes busy (working=true)
  await bridge.handleInboundMessage(makeTextMsg("第一个长任务"));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(localOrca.sent.length, 1);
  assert.equal(bridge._inFlightTurns.size, 1);
  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: true, items: [] });

  // While busy, user sends 2 more messages -> coalesced then queued (NO cancelSession, NO 2nd sendMessage yet)
  await bridge.handleInboundMessage(makeTextMsg("补充需求A"));
  await bridge.handleInboundMessage(makeTextMsg("补充需求B"));
  await new Promise((r) => setTimeout(r, 70));

  assert.equal(localOrca.cancelled.length, 0, "Default behavior must NOT interrupt running task");
  assert.equal(localOrca.sent.length, 1, "Queued messages must wait until current turn finishes");
  assert.equal(pushed.length, 0, "Queueing should stay silent without noisy chat bubbles");

  // User sends a 3rd message while still busy -> merges into same queue silently
  await bridge.handleInboundMessage(makeTextMsg("补充需求C"));
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(localOrca.sent.length, 1);
  assert.equal(pushed.length, 0, "Queueing should stay silent on follow-up messages too");

  // Turn 1 finishes -> reply pushed FIRST, then queued messages auto-drain as ONE merged sendMessage!
  localOrca.histories.set("sess-alpha-home", {
    epoch: "ep-1",
    working: false,
    items: [
      { itemId: "a-200", sequence: 200, revision: 1, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "第一个任务完成" }] } },
    ],
  });
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "sess-alpha-home" } });

  assert.ok(pushed.some((m) => /第一个任务完成/.test(m)));
  assert.equal(localOrca.sent.length, 2, "Queued messages should auto-drain after turn 1 completes");
  assert.equal(localOrca.sent[1].blocks[0].text, "补充需求A\n\n补充需求B\n\n补充需求C");
  assert.equal(bridge._queuedMessages.size, 0);
  await bridge.stop();
});

test("Quoting a queued or buffered message with ⏩ interrupts busy session and sends immediately", async () => {
  const { bridge, localOrca, pushed, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.queueWhenBusy = true;
  memSettings.inboundCoalesceMs = 120;
  memSettings.inboundCoalesceMaxMs = 300;

  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: false, items: [] });
  await bridge.syncAllTrackedSessions({ trigger: "poll" });

  // Start Turn 1 and mark session working
  await bridge.handleInboundMessage(makeTextMsg("正在跑的慢任务"));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(localOrca.sent.length, 1);
  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: true, items: [] });

  // User sends an urgent message (still inside 120ms debounce window AND session is busy)
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "555001",
    item_list: [{ type: 1, text_item: { text: "紧急插队：停下来先改这个Bug" } }],
  });
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.cancelled.length, 0);

  // User quotes message 555001 and sends ⏩ -> immediately cancels running turn & sends!
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    item_list: [
      {
        type: 1,
        text_item: { text: "⏩" },
        ref_msg: { message_id: "555001" },
      },
    ],
  });

  assert.deepEqual(localOrca.cancelled, ["sess-alpha-home"], "Should cancel running session");
  assert.equal(localOrca.sent.length, 2, "Should send rushed message immediately");
  assert.equal(localOrca.sent[1].blocks[0].text, "紧急插队：停下来先改这个Bug");
  assert.ok(pushed.some((m) => /已打断.*立即发送 1 条消息/.test(m)));

  // Wait past original debounce window -> must NOT double-send
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(localOrca.sent.length, 2);
  await bridge.stop();
});

test("Quoting a buffered message with ❗ while idle skips 5s debounce without cancelSession, and quoting old history does not interrupt", async () => {
  const { bridge, localOrca, pushed, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.queueWhenBusy = true;
  memSettings.inboundCoalesceMs = 300;
  memSettings.inboundCoalesceMaxMs = 600;

  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: false, items: [] });
  await bridge.syncAllTrackedSessions({ trigger: "poll" });

  // 1. Idle session: quote buffered message + ❗ skips 300ms debounce immediately without cancelSession
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "555002",
    item_list: [{ type: 1, text_item: { text: "不用等5秒马上发" } }],
  });
  assert.equal(localOrca.sent.length, 0);

  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    item_list: [{ type: 1, text_item: { text: "❗" }, ref_msg: { message_id: "555002" } }],
  });
  assert.equal(localOrca.cancelled.length, 0, "Idle session should not be cancelled");
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].blocks[0].text, "不用等5秒马上发");

  // 2. Now session is busy; quoting an already-sent historical message + ⏩ must NOT interrupt
  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: true, items: [] });
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    item_list: [{ type: 1, text_item: { text: "⏩" }, ref_msg: { message_id: "555002" } }],
  });
  assert.equal(localOrca.cancelled.length, 0, "Quoting already-sent message must NOT interrupt running turn");
  assert.ok(pushed.some((m) => /不在待发\/排队队列中/.test(m)));
  await bridge.stop();
});

test("Custom emoji bound to rush (action #11) interrupts busy session and sends queued batch immediately", async () => {
  const { bridge, localOrca, getSettings } = makeMultiBotBridge();
  const memSettings = getSettings();
  memSettings.queueWhenBusy = true;
  memSettings.inboundCoalesceMs = 0;
  memSettings.stickerBindings = [{ kind: "emoji", token: "🔥", rawToken: "🔥", action: "rush" }];

  localOrca.histories.set("sess-alpha-home", { epoch: "ep-1", working: true, items: [] });
  await bridge.syncAllTrackedSessions({ trigger: "poll" });

  // Send message while busy -> gets queued
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    message_id: "777001",
    item_list: [{ type: 1, text_item: { text: "自定义图标插队测试" } }],
  });
  assert.equal(localOrca.sent.length, 0);
  assert.equal(bridge._queuedMessages.size, 1);

  // Quote queued message + custom bound emoji 🔥 -> cancels & sends immediately
  await bridge.handleInboundMessage({
    from_user_id: "owner@im.wechat",
    context_token: "ctx-1",
    item_list: [{ type: 1, text_item: { text: "🔥" }, ref_msg: { message_id: "777001" } }],
  });
  assert.deepEqual(localOrca.cancelled, ["sess-alpha-home"]);
  assert.equal(localOrca.sent.length, 1);
  assert.equal(localOrca.sent[0].blocks[0].text, "自定义图标插队测试");
  await bridge.stop();
});
