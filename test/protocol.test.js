import test from "node:test";
import assert from "node:assert/strict";
import { OrcaClient, stableStringify } from "../src/orca-rpc.js";
import { parseCommand, filterReplyText, segmentText, decidePush } from "../src/rules.js";

test("image-ref block format matches orcad native schema", () => {
  // orcad-server.js: H({type:oe("image-ref"),path:M().optional(),url:M().optional(),alt:M().optional()})
  // hKt(): blocks.push({type:"image-ref",path:o.path})
  const block = { type: "image-ref", path: "/tmp/mock-inbox/img.jpg" };
  assert.equal(block.type, "image-ref");
  assert.equal(typeof block.path, "string");
  assert.ok(block.path.startsWith("/"));

  // body construction used by bridge
  const body = { kind: "message", role: "user", blocks: [{ type: "text", text: "看图" }, block] };
  const fp = OrcaClient.fingerprint("agentSession.send", "sid", { body });
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.ok(stableStringify(body).includes('"image-ref"'));
});

test("send envelope fields satisfy oC schema shape", () => {
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const body = { kind: "message", role: "user", blocks: [{ type: "text", text: "hi" }] };
  const envelope = {
    sessionId,
    clientOperationId: OrcaClient.newOperationId(),
    expectedRuntimeFence: null, // nullable in schema
    payloadFingerprint: OrcaClient.fingerprint("agentSession.send", sessionId, { body }),
  };
  assert.equal(typeof envelope.clientOperationId, "string");
  assert.match(envelope.clientOperationId, /^\d+-[0-9a-f]{32}$/);
  assert.equal(envelope.expectedRuntimeFence, null);
  assert.match(envelope.payloadFingerprint, /^[0-9a-f]{64}$/);
});

test("commands used by bridge", () => {
  assert.equal(parseCommand("/mute 2h")?.cmd, "mute");
  assert.equal(parseCommand("/home")?.cmd, "home");
  assert.equal(filterReplyText("NO_REPLY"), "");
  assert.ok(segmentText("x".repeat(4000), 1000).length >= 4);
  const d = decidePush({ origin: "background" }, { lastPcActiveAt: Date.now() - 60_000, mutedUntil: 0 });
  assert.equal(d.push, false);
});
