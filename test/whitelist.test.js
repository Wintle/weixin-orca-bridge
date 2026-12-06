import test from "node:test";
import assert from "node:assert/strict";

// Whitelist logic mirrors Bridge.isAllowed — unit test pure predicate
function isAllowed(senderId, settings) {
  const list = settings.allowedSenders || [];
  if (!list.length) {
    return settings.boundUserId ? senderId === settings.boundUserId : false;
  }
  return list.includes(senderId);
}

test("whitelist rejects outsiders", () => {
  const settings = { allowedSenders: ["owner-wx-id"], boundUserId: "owner-wx-id" };
  assert.equal(isAllowed("owner-wx-id", settings), true);
  assert.equal(isAllowed("stranger-123", settings), false);
  assert.equal(isAllowed("", settings), false);
});

test("empty whitelist with bound user only allows bound", () => {
  const settings = { allowedSenders: [], boundUserId: "bound-1" };
  assert.equal(isAllowed("bound-1", settings), true);
  assert.equal(isAllowed("other", settings), false);
});

test("empty whitelist without bound rejects all", () => {
  const settings = { allowedSenders: [], boundUserId: null };
  assert.equal(isAllowed("anyone", settings), false);
});

test("multiple allowed senders", () => {
  const settings = { allowedSenders: ["a", "b"] };
  assert.equal(isAllowed("a", settings), true);
  assert.equal(isAllowed("b", settings), true);
  assert.equal(isAllowed("c", settings), false);
});
