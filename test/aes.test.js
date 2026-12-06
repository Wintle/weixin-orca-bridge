import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  encryptAesEcb,
  decryptAesEcb,
  aesEcbPaddedSize,
  parseAesKey,
  md5Hex,
} from "../src/aes.js";
import { OrcaClient, stableStringify } from "../src/orca-rpc.js";

test("AES-128-ECB roundtrip", () => {
  const key = randomBytes(16);
  const plain = Buffer.from("你好 WeChat Bridge — AES roundtrip payload 0123456789", "utf8");
  const ct = encryptAesEcb(plain, key);
  assert.equal(ct.length % 16, 0);
  assert.equal(aesEcbPaddedSize(plain.length), ct.length);
  const pt = decryptAesEcb(ct, key);
  assert.deepEqual(pt, plain);
});

test("AES empty and block-aligned plaintext", () => {
  const key = randomBytes(16);
  for (const n of [0, 1, 15, 16, 17, 32]) {
    const plain = randomBytes(n);
    const ct = encryptAesEcb(plain, key);
    assert.equal(ct.length, aesEcbPaddedSize(n));
    assert.deepEqual(decryptAesEcb(ct, key), plain);
  }
});

test("parseAesKey hex and base64 forms", () => {
  const raw = randomBytes(16);
  assert.deepEqual(parseAesKey(raw.toString("hex")), raw);
  assert.deepEqual(parseAesKey(raw.toString("base64")), raw);
  // base64 of hex string (32 ascii chars)
  assert.deepEqual(parseAesKey(Buffer.from(raw.toString("hex")).toString("base64")), raw);
});

test("md5Hex stable", () => {
  assert.equal(md5Hex(Buffer.from("abc")), "900150983cd24fb0d6963f7d28e17f72");
});

test("stableStringify sorts keys and drops undefined", () => {
  const s = stableStringify({ b: 1, a: 2, c: undefined, d: { z: 1, y: 2 } });
  assert.equal(s, '{"a":2,"b":1,"d":{"y":2,"z":1}}');
});

test("OrcaClient.fingerprint matches orcad CFt formula", () => {
  const body = { kind: "message", role: "user", blocks: [{ type: "text", text: "hi" }] };
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const fp = OrcaClient.fingerprint("agentSession.send", sessionId, { body });
  const expectedInput = stableStringify({
    method: "agentSession.send",
    sessionId,
    fields: { body },
  });
  const expected = createHash("sha256").update(expectedInput, "utf8").digest("hex");
  assert.equal(fp, expected);
  assert.match(fp, /^[0-9a-f]{64}$/);
});

test("newOperationId format ts-hex32", () => {
  const id = OrcaClient.newOperationId(1796455749886);
  assert.match(id, /^\d{13}-[0-9a-f]{32}$/);
});
