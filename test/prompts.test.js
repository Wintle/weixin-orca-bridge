import test from "node:test";
import assert from "node:assert/strict";
import { encode as encodeSilk, isWav } from "silk-wasm";
import { OrcaClient } from "../src/orca-rpc.js";
import { transcodeVoiceBuffer, buildBlocksForMedia } from "../src/inbox.js";
import { parseCommand } from "../src/rules.js";
import {
  extractInboundItems,
  extractPendingPrompts,
  pickApprovalOption,
  buildQuestionResponsePayload,
  parsePromptShortcut,
  formatPromptWechatMessage,
  formatPromptRefusal,
} from "../src/prompts.js";
import { Bridge } from "../src/bridge.js";

test("parseCommand supports /allow /deny /answer alongside existing commands", () => {
  assert.deepEqual(parseCommand("/allow"), { cmd: "allow", arg: "" });
  assert.deepEqual(parseCommand("/allow 2"), { cmd: "allow", arg: "2" });
  assert.deepEqual(parseCommand("/deny #1 2"), { cmd: "deny", arg: "#1 2" });
  assert.deepEqual(parseCommand("/answer 你好\n第二行"), { cmd: "answer", arg: "你好\n第二行" });
  assert.deepEqual(parseCommand("/new 研究架构"), { cmd: "new", arg: "研究架构" });
});

test("OrcaClient builds exact respondToApproval and respondToQuestion envelopes & fingerprints", async () => {
  const calls = [];
  const client = new OrcaClient({
    transport: { unixPath: "/tmp/unused", authToken: "a", wsUrl: "ws://127.0.0.1:6800" },
  });
  client.call = async (method, params) => {
    calls.push({ method, params });
    return { ok: true, value: { revision: 3 } };
  };

  await client.respondToApproval({
    sessionId: "sess-1",
    itemId: "item-ap",
    expectedRevision: 2,
    optionId: "allow_once",
  });
  assert.equal(calls[0].method, "agentSession.respondToApproval");
  assert.equal(
    calls[0].params.envelope.payloadFingerprint,
    OrcaClient.fingerprint("agentSession.respondTo:approval", "sess-1", {
      itemId: "item-ap",
      expectedRevision: 2,
      optionId: "allow_once",
    }),
  );

  const answers = [{ questionId: "q1", optionIds: ["opt_a"] }];
  await client.respondToQuestion({
    sessionId: "sess-1",
    itemId: "item-q",
    expectedRevision: 4,
    answers,
  });
  assert.equal(calls[1].method, "agentSession.respondToQuestion");
  assert.equal(
    calls[1].params.envelope.payloadFingerprint,
    OrcaClient.fingerprint("agentSession.respondTo:question", "sess-1", {
      itemId: "item-q",
      expectedRevision: 4,
      answers,
    }),
  );

  await assert.rejects(
    () => client.respondToQuestion({ sessionId: "s", itemId: "i", expectedRevision: 1 }),
    /exactly one of optionId or answers/,
  );
  await assert.rejects(
    () => client.respondToQuestion({ sessionId: "s", itemId: "i", expectedRevision: 1, optionId: "x", answers }),
    /exactly one of optionId or answers/,
  );
});

test("extractPendingPrompts picks latest revision and filters resolved prompts", () => {
  const items = [
    {
      itemId: "ap1",
      revision: 1,
      sequence: 10,
      observedAt: 1000,
      body: {
        kind: "approval",
        title: "Run bash",
        detail: "rm -rf /tmp/test",
        options: [
          { id: "allow_once", label: "Allow once", intent: "allow_once" },
          { id: "reject_once", label: "Reject", intent: "reject_once" },
        ],
        resolution: { state: "pending" },
      },
    },
    {
      itemId: "ap_done",
      revision: 1,
      sequence: 11,
      body: { kind: "approval", title: "Old", detail: null, options: [], resolution: { state: "pending" } },
    },
    {
      itemId: "ap_done",
      revision: 2,
      sequence: 12,
      body: { kind: "approval", title: "Old", detail: null, options: [], resolution: { state: "resolved" } },
    },
    {
      itemId: "q_single",
      revision: 1,
      sequence: 13,
      body: {
        kind: "question",
        question: "选哪种方案?",
        options: [
          { id: "opt1", label: "方案A" },
          { id: "opt2", label: "方案B" },
        ],
        resolution: { state: "pending" },
      },
    },
  ];

  const { pending, resolvedItemIds } = extractPendingPrompts(items, {
    sessionId: "s1",
    sessionLabel: "Home Chat",
  });
  assert.equal(resolvedItemIds.has("ap_done"), true);
  assert.equal(pending.length, 2);
  assert.equal(pending[0].itemId, "ap1");
  assert.equal(pending[0].dedupeKey, "s1:ap1:1");
  assert.equal(pending[1].itemId, "q_single");
  assert.equal(pending[1].questions[0].id, "q1");

  assert.equal(pickApprovalOption(pending[0], "allow").id, "allow_once");
  assert.equal(pickApprovalOption(pending[0], "deny").id, "reject_once");
  assert.equal(pickApprovalOption(pending[0], "allow", "2").id, "reject_once");
  assert.equal(pickApprovalOption(pending[0], "allow", "99"), null);
});

test("buildQuestionResponsePayload handles single-select, multi-select, free-text, and multi-question", () => {
  const { pending } = extractPendingPrompts(
    [
      {
        itemId: "q1",
        revision: 1,
        sequence: 1,
        body: {
          kind: "question",
          question: "选择语言",
          options: [
            { id: "node", label: "Node.js" },
            { id: "py", label: "Python" },
          ],
          freeTextQuestionId: "ft_q1",
          resolution: { state: "pending" },
        },
      },
      {
        itemId: "q_multi",
        revision: 1,
        sequence: 2,
        body: {
          kind: "question",
          question: "Multi",
          options: [],
          questions: [
            { id: "qa", question: "Q1", multiSelect: false, options: [{ id: "a1", label: "Yes" }, { id: "a2", label: "No" }] },
            { id: "qb", question: "Q2", multiSelect: true, options: [{ id: "b1", label: "X" }, { id: "b2", label: "Y" }] },
          ],
          resolution: { state: "pending" },
        },
      },
    ],
    { sessionId: "s1" },
  );

  assert.deepEqual(buildQuestionResponsePayload(pending[0], "2").answers, [
    { questionId: "ft_q1", optionIds: ["py"] },
  ]);
  assert.deepEqual(buildQuestionResponsePayload(pending[0], "node.js").answers, [
    { questionId: "ft_q1", optionIds: ["node"] },
  ]);
  assert.deepEqual(buildQuestionResponsePayload(pending[0], "用 Go 实现").answers, [
    { questionId: "ft_q1", optionIds: [], other: "用 Go 实现" },
  ]);
  assert.deepEqual(buildQuestionResponsePayload(pending[1], "1, 2").answers, [
    { questionId: "qa", optionIds: ["a1"] },
    { questionId: "qb", optionIds: ["b2"] },
  ]);
  assert.deepEqual(buildQuestionResponsePayload(pending[1], "1; 1,2").answers, [
    { questionId: "qa", optionIds: ["a1"] },
    { questionId: "qb", optionIds: ["b1", "b2"] },
  ]);
});

test("parsePromptShortcut matches WeChat emojis, unicode emojis, short words, and respects active prompt only", () => {
  const approvalPrompt = {
    kind: "approval",
    itemId: "ap1",
    options: [
      { num: 1, id: "allow_once", label: "允许", intent: "allow_once" },
      { num: 2, id: "reject_once", label: "拒绝", intent: "reject_once" },
    ],
  };

  // Must return null when no prompt is active (normal chat passthrough)
  assert.equal(parsePromptShortcut("👍", null), null);
  assert.equal(parsePromptShortcut("ok", null), null);
  assert.equal(parsePromptShortcut("好", null), null);

  for (const okToken of [
    "[OK]",
    "[ok]",
    "[强]",
    "[鼓掌]",
    "[玫瑰]",
    "[耶]",
    "👍",
    "👍🏻",
    "👌",
    "✅",
    "✅️",
    "🙌",
    "🎉",
    "ok",
    " OK ",
    "y",
    "yes",
    "1",
    "同意",
    "允许",
    "通过",
    "批准",
    "确认",
    "行",
    "好",
  ]) {
    assert.deepEqual(parsePromptShortcut(okToken, approvalPrompt), { kind: "allow" }, `failed on ${okToken}`);
  }

  for (const noToken of [
    "[弱]",
    "[叉]",
    "[NO]",
    "👎",
    "❌",
    "🚫",
    "🙅",
    "🙅‍♀️",
    "n",
    "NO",
    "0",
    "拒绝",
    "不同意",
    "取消",
    "算了",
    "不",
  ]) {
    assert.deepEqual(parsePromptShortcut(noToken, approvalPrompt), { kind: "deny" }, `failed on ${noToken}`);
  }

  // Normal long chat sentences must NOT trigger approval shortcut
  assert.equal(parsePromptShortcut("好的，请顺便帮我看一下日志文件", approvalPrompt), null);
  assert.equal(parsePromptShortcut("no worries 帮我继续", approvalPrompt), null);

  // Single-select question WITH freeTextQuestionId (real Orca ask_question shape):
  // 👌/👍/[OK] must select Recommended/first optionIds (NOT other free text);
  // 👎/[弱]/拒绝 must select reject/cancel optionIds; normal text goes to `other`.
  const orcaAskQuestion = {
    kind: "question",
    isSingleQuestion: true,
    allowFreeText: true,
    sessionId: "s1",
    sessionLabel: "Home Chat",
    itemId: "item-q-real",
    revision: 1,
    questions: [
      {
        id: "q1",
        header: "确认下一步操作？",
        question: "确认下一步操作？",
        multiSelect: false,
        freeTextQuestionId: "q1",
        hasFreeText: true,
        options: [
          { num: 1, id: "o1", label: "(Recommended) 确认通过" },
          { num: 2, id: "o2", label: "拒绝 / 取消" },
        ],
      },
    ],
    options: [
      { num: 1, id: "o1", label: "(Recommended) 确认通过" },
      { num: 2, id: "o2", label: "拒绝 / 取消" },
    ],
  };

  for (const tok of ["👌", "👍", "[OK]", "ok", "同意"]) {
    const res = parsePromptShortcut(tok, orcaAskQuestion);
    assert.equal(res?.kind, "answer", `expected answer for ${tok}`);
    assert.deepEqual(res.payload.answers, [{ questionId: "q1", optionIds: ["o1"] }]);
  }
  for (const tok of ["👎", "[弱]", "拒绝", "取消"]) {
    const res = parsePromptShortcut(tok, orcaAskQuestion);
    assert.equal(res?.kind, "answer", `expected reject answer for ${tok}`);
    assert.deepEqual(res.payload.answers, [{ questionId: "q1", optionIds: ["o2"] }]);
  }
  const freeRes = parsePromptShortcut("改用方案C处理", orcaAskQuestion);
  assert.equal(freeRes?.kind, "answer");
  assert.deepEqual(freeRes.payload.answers, [{ questionId: "q1", optionIds: [], other: "改用方案C处理" }]);

  // formatPromptWechatMessage dedupes header when header === question
  const rendered = formatPromptWechatMessage(orcaAskQuestion, 1);
  assert.equal(rendered.includes("[确认下一步操作？]"), false);
  assert.equal(rendered.split("确认下一步操作？").length - 1, 1);

  // Strict choice question without freeText guides instead of guessing
  const strictQ = {
    kind: "question",
    isSingleQuestion: true,
    allowFreeText: false,
    questions: [
      {
        id: "q1",
        multiSelect: false,
        options: [
          { num: 1, id: "o1", label: "重启" },
          { num: 2, id: "o2", label: "跳过" },
        ],
        hasFreeText: false,
      },
    ],
    options: [
      { num: 1, id: "o1", label: "重启" },
      { num: 2, id: "o2", label: "跳过" },
    ],
  };
  assert.equal(parsePromptShortcut("2", strictQ)?.kind, "answer");
  assert.equal(parsePromptShortcut("重启", strictQ)?.kind, "answer");
  assert.equal(parsePromptShortcut("随便说点啥", strictQ)?.kind, "guide");
});

test("Bridge force-pushes prompts ignoring mute/PC activity, deduplicates, handles custom stickers safely, and tracks /new sessions", async () => {
  const sentToWechat = [];
  const logErrors = [];
  const approvalCalls = [];
  const questionCalls = [];
  const historyCalls = [];
  const sessions = {
    home_1: {
      epoch: "ep1",
      working: false,
      items: [],
    },
    new_2: {
      epoch: "ep2",
      working: false,
      items: [],
    },
  };

  let wsCallbacks = null;
  const fakeWs = {
    subscribed: true,
    start() {
      wsCallbacks?.onConnected?.({ reconnected: false, deviceId: "d1" });
    },
    stop() {
      this.subscribed = false;
    },
    status() {
      return { connected: true, subscribed: true, mode: "ws_realtime", deviceId: "d1" };
    },
  };

  const fakeOrca = {
    _homeCache: { botId: "b1", name: "Alpha", chatSessionId: "home_1" },
    async resolveHomeChat() {
      return this._homeCache;
    },
    async startBotSession() {
      return "new_2";
    },
    async sendText(sessionId, text) {
      return { ok: true, clientOperationId: `op-${sessionId}-${Date.now()}` };
    },
    async sendMessage(sessionId, blocks) {
      return { ok: true, clientOperationId: `op-${sessionId}-${Date.now()}` };
    },
    async historyTailFor(sessionId) {
      historyCalls.push({ kind: "tail", sessionId });
      return sessions[sessionId];
    },
    async historyAfterFor(sessionId, cursor) {
      historyCalls.push({ kind: "after", sessionId, cursor });
      return {
        epoch: sessions[sessionId].epoch,
        working: sessions[sessionId].working,
        items: sessions[sessionId].items.filter((i) => i.sequence > cursor.sequence),
      };
    },
    async respondToApproval(params) {
      approvalCalls.push(params);
      if (params.expectedRevision === 99) {
        return { ok: false, refusal: { code: "agent_session_item_revision_stale" } };
      }
      return { ok: true };
    },
    async respondToQuestion(params) {
      questionCalls.push(params);
      return { ok: true };
    },
  };

  const memState = {
    getUpdatesBuf: "",
    lastPcActiveAt: Date.now(), // PC active NOW
    mutedUntil: Date.now() + 3600_000, // AND muted!
    wechatMsgIds: [],
    contextTokens: { u1: "ct_1" },
    activeRouteSessionId: null,
    authStatus: "ok",
    sessionCursors: {
      home_1: { lastHistorySeq: 5, lastHistoryEpoch: "ep1", bootstrapped: true, lastBackgroundSeq: 5 },
    },
    notifiedPromptKeys: [],
  };

  const memSettings = {
    botName: "Alpha",
    botIcons: { Alpha: "⚡", OpsBot: "🔧" },
    boundUserId: "u1",
    allowedSenders: ["u1"],
    pcActiveSilenceSec: 600,
    ackThresholdMs: 0,
    maxSegmentChars: 1800,
    orcaFallbackPollIntervalMs: 60000,
    orcaDisconnectedPollIntervalMs: 5000,
  };

  const bridge = new Bridge({
    orca: fakeOrca,
    createOrcaWs: (cb) => {
      wsCallbacks = cb;
      return fakeWs;
    },
    state: memState,
    settings: memSettings,
    creds: { WEIXIN_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "bot1" },
    loadSettingsFn: () => memSettings,
    loadCredentialsFn: () => ({ WEIXIN_TOKEN: "tok", WEIXIN_ACCOUNT_ID: "bot1" }),
    saveStateFn: () => {},
    log: (line, lvl) => {
      if (lvl === "error") logErrors.push(line);
    },
  });
  bridge.pushToOwner = async (text) => {
    sentToWechat.push(text);
  };

  bridge._startOrcaWs();

  // 1. Prompt arrives on home_1 via WS event → MUST push even though muted + PC active!
  sessions.home_1.items.push({
    itemId: "ap_live",
    revision: 1,
    sequence: 6,
    observedAt: Date.now(),
    body: {
      kind: "approval",
      title: "Run deploy.sh",
      detail: "systemctl restart app",
      options: [
        { id: "allow_once", label: "允许本次", intent: "allow_once" },
        { id: "reject_once", label: "拒绝", intent: "reject_once" },
      ],
      resolution: { state: "pending" },
    },
  });

  await bridge.handleOrcaWsEvent({ type: "prompt", prompt: { sessionId: "home_1", promptId: "ap_live" } });
  assert.equal(sentToWechat.length, 1);
  assert.match(sentToWechat[0], /需要审批确认 #1/);
  assert.match(sentToWechat[0], /Run deploy\.sh/);

  // 2. Duplicate WS prompt event at same revision → MUST NOT re-push!
  await bridge.handleOrcaWsEvent({ type: "prompt", prompt: { sessionId: "home_1", promptId: "ap_live" } });
  assert.equal(sentToWechat.length, 1);

  // 3. Non-type=1 custom sticker/emoticon MUST NOT approve or forward blindly!
  const customSticker = {
    from_user_id: "u1",
    context_token: "ct_2",
    item_list: [{ type: 6, emoji_item: { md5: "abc" } }],
  };
  assert.equal(extractInboundItems(customSticker).otherItems.length, 1);
  await bridge.handleInboundMessage(customSticker);
  assert.equal(approvalCalls.length, 0);
  assert.match(sentToWechat[sentToWechat.length - 1], /自定义表情包/);

  // 4. Emoji 👍 approves active prompt!
  await bridge.handleInboundMessage({
    from_user_id: "u1",
    context_token: "ct_2",
    item_list: [{ type: 1, text_item: { text: "👍" } }],
  });
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].optionId, "allow_once");
  assert.match(sentToWechat[sentToWechat.length - 1], /已允许/);

  // 5. No active prompt anymore → 👍 passes through as normal chat message!
  let forwardedText = null;
  fakeOrca.sendMessage = async (sid, blocks) => {
    forwardedText = blocks[0].text;
    return { ok: true, clientOperationId: "op-normal-1" };
  };
  await bridge.handleInboundMessage({
    from_user_id: "u1",
    item_list: [{ type: 1, text_item: { text: "👍" } }],
  });
  assert.equal(forwardedText, "👍");

  // 6. Switch to /new session and verify WS completion pushes reply from new_2!
  await bridge.handleInboundMessage({
    from_user_id: "u1",
    item_list: [{ type: 1, text_item: { text: "/new 查架构" } }],
  });
  assert.equal(memState.activeRouteSessionId, "new_2");

  sessions.new_2.items.push(
    { itemId: "u_new", revision: 1, sequence: 1, body: { kind: "message", role: "user", blocks: [{ type: "text", text: "查架构" }] } },
    { itemId: "a_new", revision: 1, sequence: 2, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "新会话回复内容" }] } },
  );
  await bridge.handleOrcaWsEvent({ type: "completion", completion: { sessionId: "new_2", turnId: "t2" } });
  assert.ok(sentToWechat.some((m) => m.includes("⚡ Alpha") && m.includes("新会话") && m.includes("新会话回复内容")));

  // 7. WS reconnect triggers historyAfterFor compensation
  wsCallbacks.onConnected({ reconnected: true, deviceId: "d1" });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(historyCalls.some((c) => c.kind === "after" && c.sessionId === "home_1"));
  assert.ok(historyCalls.some((c) => c.kind === "after" && c.sessionId === "new_2"));

  // 8. Stale revision refusal gives human-readable Chinese message
  assert.match(formatPromptRefusal({ code: "agent_session_item_revision_stale" }), /桌面端提前处理/);

  // 9. Rule 2: PC human user message updates lastPcActiveAt cleanly via _saveState without error
  bridge._inFlightTurns.clear();
  memState.lastPcActiveAt = 1000;
  sessions.home_1.items.push(
    { itemId: "u_pc_1", revision: 1, sequence: 7, body: { kind: "message", role: "user", blocks: [{ type: "text", text: "PC 输入" }] } },
    { itemId: "a_pc_1", revision: 1, sequence: 8, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "PC 回复不推微信" }] } },
  );
  const wechatBeforePc = sentToWechat.length;
  await bridge.syncSessionHistory("home_1", { isHome: true, trigger: "ws_completion" });
  assert.ok(memState.lastPcActiveAt > 1000);
  assert.equal(sentToWechat.length, wechatBeforePc);
  assert.deepEqual(logErrors, []);
});

test("extractInboundItems extracts voice_item.text + voiceItems for Plan B, transcodes SILK->WAV, and strips voice punctuation on shortcuts", async () => {
  const withTextAndMedia = extractInboundItems({
    item_list: [
      {
        type: 3,
        voice_item: { text: "帮我查一下磁盘空间", playtime: 3, media: { full_url: "https://example.com/v.silk" } },
      },
    ],
  });
  assert.equal(withTextAndMedia.text, "帮我查一下磁盘空间");
  assert.equal(withTextAndMedia.hasVoiceText, true);
  assert.equal(withTextAndMedia.mediaItems.length, 0);
  assert.equal(withTextAndMedia.voiceItems.length, 1);

  const mediaOnly = extractInboundItems({
    item_list: [{ type: 3, voice_item: { media: { full_url: "https://example.com/a.silk" }, playtime: 2 } }],
  });
  assert.equal(mediaOnly.text, "");
  assert.equal(mediaOnly.hasVoiceText, false);
  assert.equal(mediaOnly.voiceItems.length, 1);

  // Real SILK -> WAV transcode roundtrip
  const pcm = new Uint8Array(24000 * 2);
  const silk = await encodeSilk(pcm, 24000);
  const wav = await transcodeVoiceBuffer(silk.data, { sampleRate: 24000 });
  assert.equal(wav.ext, ".wav");
  assert.equal(wav.transcoded, true);
  assert.equal(isWav(wav.buf), true);

  // Plan B block formatting (transcript + audio path, and transcript-only fallback)
  const bothBlocks = buildBlocksForMedia({
    text: "查一下奥卡状态",
    mediaPath: "/tmp/wechat-voice-1.wav",
    kind: "voice",
    bytes: 48044,
    isVoice: true,
  });
  assert.match(bothBlocks[0].text, /\[语音消息·微信转写\]/);
  assert.match(bothBlocks[0].text, /查一下奥卡状态/);
  assert.match(bothBlocks[0].text, /\/tmp\/wechat-voice-1\.wav/);

  const textOnlyBlocks = buildBlocksForMedia({ text: "查一下状态", mediaPath: null, kind: "voice", isVoice: true });
  assert.match(textOnlyBlocks[0].text, /\[语音消息·微信转写\]/);
  assert.match(textOnlyBlocks[0].text, /查一下状态/);

  // Trailing punctuation from WeChat voice ASR ("同意。", "拒绝！") matches approval shortcuts
  const fakeApproval = {
    kind: "approval",
    options: [
      { num: 1, id: "allow", label: "允许" },
      { num: 2, id: "deny", label: "拒绝" },
    ],
  };
  assert.deepEqual(parsePromptShortcut("同意。", fakeApproval), { kind: "allow" });
  assert.deepEqual(parsePromptShortcut("拒绝！", fakeApproval), { kind: "deny" });
});
