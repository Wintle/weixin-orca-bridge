import test from "node:test";
import assert from "node:assert/strict";
import {
  decidePush,
  touchPcActive,
  filterReplyText,
  segmentText,
  parseCommand,
  applyMute,
  unmute,
  isMuted,
  parseDurationMs,
  rememberWechatMsg,
  isKnownWechatMsg,
} from "../src/rules.js";

const WINDOW = 600; // seconds

test("Rule 1: WeChat-originated always pushes", () => {
  const state = { lastPcActiveAt: Date.now(), mutedUntil: Date.now() + 999999 };
  const d = decidePush({ origin: "wechat" }, state, { pcActiveWindowSec: WINDOW });
  assert.equal(d.push, true);
  assert.equal(d.rule, 1);
});

test("Rule 2: PC human active → silent for that turn", () => {
  const state = { lastPcActiveAt: 0, mutedUntil: 0 };
  const d = decidePush({ origin: "pc" }, state, { pcActiveWindowSec: WINDOW });
  assert.equal(d.push, false);
  assert.equal(d.rule, 2);
  assert.equal(d.reason, "pc_active");
});

test("Rule 2: touchPcActive updates timestamp", () => {
  const state = { lastPcActiveAt: 0 };
  const now = 1_700_000_000_000;
  touchPcActive(state, now);
  assert.equal(state.lastPcActiveAt, now);
});

test("Rule 3: background within 10m of PC activity → silent", () => {
  const now = 1_700_000_000_000;
  const state = { lastPcActiveAt: now - 5 * 60_000, mutedUntil: 0 };
  const d = decidePush({ origin: "background" }, state, { now, pcActiveWindowSec: WINDOW });
  assert.equal(d.push, false);
  assert.equal(d.rule, 3);
  assert.equal(d.reason, "pc_recent");
});

test("Rule 3: background >=10m after PC activity → push (owner away)", () => {
  const now = 1_700_000_000_000;
  const state = { lastPcActiveAt: now - 10 * 60_000, mutedUntil: 0 };
  const d = decidePush({ origin: "background" }, state, { now, pcActiveWindowSec: WINDOW });
  assert.equal(d.push, true);
  assert.equal(d.rule, 3);
  assert.equal(d.reason, "owner_away");
});

test("Rule 3: muted → silent even when away", () => {
  const now = 1_700_000_000_000;
  const state = { lastPcActiveAt: 0, mutedUntil: now + 60_000 };
  const d = decidePush({ origin: "background" }, state, { now, pcActiveWindowSec: WINDOW });
  assert.equal(d.push, false);
  assert.equal(d.reason, "muted");
});

test("boundary: exactly 10m is not silent (>= window pushes)", () => {
  const now = 1_700_000_000_000;
  const state = { lastPcActiveAt: now - 600 * 1000, mutedUntil: 0 };
  const d = decidePush({ origin: "background" }, state, { now, pcActiveWindowSec: WINDOW });
  // since === windowMs is NOT < windowMs → push
  assert.equal(d.push, true);
});

test("filterReplyText drops NO_REPLY markers", () => {
  assert.equal(filterReplyText("NO_REPLY"), "");
  assert.equal(filterReplyText("no_reply\n"), "");
  assert.equal(filterReplyText("NO_REPLY\n实际内容"), "实际内容");
  assert.equal(filterReplyText("正常回复"), "正常回复");
});

test("segmentText splits long text", () => {
  const long = "A".repeat(5000);
  const parts = segmentText(long, 1800);
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.length <= 1800));
  assert.equal(parts.join(""), long);

  const short = "hello";
  assert.deepEqual(segmentText(short, 1800), ["hello"]);
});

test("segmentText prefers paragraph boundaries", () => {
  const text = ("段落内容".repeat(100) + "\n\n").repeat(10);
  const parts = segmentText(text, 500);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 500);
});

test("parseCommand recognizes /new /home /mute /unmute", () => {
  assert.deepEqual(parseCommand("/new"), { cmd: "new", arg: "" });
  assert.deepEqual(parseCommand("/new 新话题"), { cmd: "new", arg: "新话题" });
  assert.deepEqual(parseCommand("/home"), { cmd: "home", arg: "" });
  assert.deepEqual(parseCommand("/mute 30m"), { cmd: "mute", arg: "30m" });
  assert.deepEqual(parseCommand("/mute 2h"), { cmd: "mute", arg: "2h" });
  assert.deepEqual(parseCommand("/mute"), { cmd: "mute", arg: "" });
  assert.deepEqual(parseCommand("/unmute"), { cmd: "unmute", arg: "" });
  assert.equal(parseCommand("hello /home"), null);
  assert.equal(parseCommand("/unknown"), null);
});

test("mute/unmute lifecycle", () => {
  const now = 1_700_000_000_000;
  const state = { mutedUntil: 0 };
  const r = applyMute(state, "30m", now);
  assert.equal(r.durationMs, 30 * 60_000);
  assert.equal(state.mutedUntil, now + 30 * 60_000);
  assert.equal(isMuted(state, now + 1000), true);
  assert.equal(isMuted(state, now + 31 * 60_000), false);
  unmute(state);
  assert.equal(isMuted(state, now), false);
});

test("parseDurationMs units", () => {
  assert.equal(parseDurationMs("30s"), 30_000);
  assert.equal(parseDurationMs("30m"), 1_800_000);
  assert.equal(parseDurationMs("2h"), 7_200_000);
  assert.equal(parseDurationMs("1d"), 86_400_000);
  assert.equal(parseDurationMs("0"), 0);
  assert.equal(parseDurationMs(null), null);
});

test("wechatMsgIds tracking", () => {
  const state = { wechatMsgIds: [] };
  rememberWechatMsg(state, "op-1");
  rememberWechatMsg(state, "op-2");
  assert.equal(isKnownWechatMsg(state, "op-1"), true);
  assert.equal(isKnownWechatMsg(state, "op-3"), false);
});
