import test from "node:test";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import {
  decodePairingUrl,
  generateE2eeKeyPair,
  encodePublicKeyB64,
  deriveSharedKey,
  sealLegacyText,
  openLegacyText,
  parseIncomingRpcFrame,
  ensurePairedDevice,
  OrcaWsClient,
} from "../src/orca-ws.js";

function encodeB64Url(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

test("decodePairingUrl parses orca://pair?code=... and validates key", () => {
  const hostKp = nacl.box.keyPair();
  const payload = {
    v: 1,
    endpoint: "ws://127.0.0.1:6800",
    deviceToken: "dev-tok-123",
    publicKeyB64: Buffer.from(hostKp.publicKey).toString("base64"),
    pairedDeviceId: "dev_abc",
    scope: "runtime",
  };
  const decoded = decodePairingUrl(`orca://pair?code=${encodeB64Url(payload)}`);
  assert.equal(decoded.deviceToken, "dev-tok-123");
  assert.equal(decoded.pairedDeviceId, "dev_abc");
  assert.equal(decoded.endpoint, "ws://127.0.0.1:6800");
  assert.equal(decoded.scope, "runtime");

  // also accept hash form
  const decodedHash = decodePairingUrl(`orca://pair#code=${encodeB64Url(payload)}`);
  assert.equal(decodedHash.deviceToken, "dev-tok-123");

  assert.throws(() => decodePairingUrl("orca://pair"), /missing code/);
  assert.throws(
    () => decodePairingUrl(`orca://pair?code=${encodeB64Url({ ...payload, publicKeyB64: "short" })}`),
    /expected 32 bytes/,
  );
});

test("legacy NaCl E2EE roundtrip and tamper rejection", () => {
  const hostKp = nacl.box.keyPair();
  const clientKp = generateE2eeKeyPair();
  const clientShared = deriveSharedKey(clientKp.secretKey, encodePublicKeyB64(hostKp.publicKey));
  const hostShared = nacl.box.before(clientKp.publicKey, hostKp.secretKey);

  const sealed = sealLegacyText('{"hello":"世界"}', clientShared);
  assert.equal(openLegacyText(sealed, hostShared), '{"hello":"世界"}');

  // Tamper ciphertext byte
  const buf = Buffer.from(sealed, "base64");
  buf[buf.length - 1] ^= 0xff;
  assert.equal(openLegacyText(buf.toString("base64"), hostShared), null);
  assert.equal(openLegacyText("AA==", hostShared), null);
});

test("parseIncomingRpcFrame distinguishes keepalive and response", () => {
  assert.deepEqual(parseIncomingRpcFrame('{"_keepalive":true}'), { type: "keepalive" });
  const r = parseIncomingRpcFrame('{"id":"sub-1","ok":true,"result":{"type":"end"}}');
  assert.equal(r.type, "response");
  assert.equal(r.response.id, "sub-1");
  assert.equal(parseIncomingRpcFrame("not-json").type, "invalid");
});

test("ensurePairedDevice pairs via Unix RPC once, caches, and rotates on forceRefresh", async () => {
  const hostKp = nacl.box.keyPair();
  let offers = 0;
  let stored = null;
  const fakeOrca = {
    transport: { wsUrl: "ws://127.0.0.1:6800" },
    async createPairingOffer({ rotate }) {
      offers++;
      return {
        available: true,
        deviceId: `dev_${offers}`,
        endpoint: "ws://127.0.0.1:6800",
        pairingUrl: `orca://pair?code=${encodeB64Url({
          v: 1,
          endpoint: "ws://127.0.0.1:6800",
          deviceToken: rotate ? `rot-tok-${offers}` : `tok-${offers}`,
          publicKeyB64: Buffer.from(hostKp.publicKey).toString("base64"),
          pairedDeviceId: `dev_${offers}`,
          scope: "runtime",
        })}`,
      };
    },
  };

  const d1 = await ensurePairedDevice(fakeOrca, {
    loadDevice: () => stored,
    saveDevice: (d) => {
      stored = d;
    },
  });
  assert.equal(d1.deviceToken, "tok-1");
  assert.equal(offers, 1);

  const d2 = await ensurePairedDevice(fakeOrca, {
    loadDevice: () => stored,
    saveDevice: (d) => {
      stored = d;
    },
  });
  assert.equal(d2.deviceToken, "tok-1");
  assert.equal(offers, 1); // reused cache

  const d3 = await ensurePairedDevice(fakeOrca, {
    forceRefresh: true,
    loadDevice: () => stored,
    saveDevice: (d) => {
      stored = d;
    },
  });
  assert.equal(d3.deviceToken, "rot-tok-2");
  assert.equal(offers, 2);
});

class MockWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
    MockWebSocket.instances.push(this);
  }
  addEventListener(ev, fn) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, []);
    this.listeners.get(ev).push(fn);
  }
  emit(ev, payload) {
    for (const fn of this.listeners.get(ev) || []) fn(payload);
  }
  send(data) {
    this.sent.push(data);
    this.onClientSend?.(data);
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code, reason });
  }
}

test("OrcaWsClient performs E2EE handshake, keeps subscription open across frames, and reconnects", async () => {
  MockWebSocket.instances = [];
  const hostKp = nacl.box.keyPair();
  const token = "secret-dev-token";
  let offerCount = 0;

  const fakeOrca = {
    transport: { wsUrl: "ws://127.0.0.1:6800" },
    async createPairingOffer() {
      offerCount++;
      return {
        available: true,
        deviceId: "dev_ws_1",
        endpoint: "ws://127.0.0.1:6800",
        pairingUrl: `orca://pair?code=${encodeB64Url({
          v: 1,
          endpoint: "ws://127.0.0.1:6800",
          deviceToken: `${token}-${offerCount}`,
          publicKeyB64: Buffer.from(hostKp.publicKey).toString("base64"),
          pairedDeviceId: "dev_ws_1",
          scope: "runtime",
        })}`,
      };
    },
  };

  let savedDevice = null;
  const events = [];
  const connections = [];

  const client = new OrcaWsClient({
    orcaClient: fakeOrca,
    WebSocketImpl: MockWebSocket,
    loadDevice: () => savedDevice,
    saveDevice: (d) => {
      savedDevice = d;
    },
    keepaliveIntervalMs: 0,
    initialBackoffMs: 20,
    maxBackoffMs: 50,
    onConnected: (info) => connections.push(info),
    onEvent: (ev) => events.push(ev),
  });

  client.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(MockWebSocket.instances.length, 1);

  const ws1 = MockWebSocket.instances[0];
  let shared1 = null;
  let subId1 = null;

  ws1.onClientSend = (raw) => {
    if (!shared1) {
      const hello = JSON.parse(raw);
      assert.equal(hello.type, "e2ee_hello");
      shared1 = nacl.box.before(Uint8Array.from(Buffer.from(hello.publicKeyB64, "base64")), hostKp.secretKey);
      ws1.emit("message", { data: JSON.stringify({ type: "e2ee_ready" }) });
      return;
    }
    const plain = openLegacyText(raw, shared1);
    const frame = JSON.parse(plain);
    if (frame.type === "e2ee_auth") {
      assert.equal(frame.deviceToken, "secret-dev-token-1");
      assert.ok(Array.isArray(frame.clientCapabilities));
      assert.ok(frame.clientCapabilities.includes("agent-session.structured.v1"));
      assert.ok(frame.clientCapabilities.includes("agent-session.structured.registered-agents.v1"));
      ws1.emit("message", { data: sealLegacyText(JSON.stringify({ type: "e2ee_authenticated" }), shared1) });
      return;
    }
    if (frame.method === "agentSession.subscribeTurnCompletions") {
      subId1 = frame.id;
      assert.deepEqual(frame.params, { includePrompts: true });
      // Emit keepalive + completion + prompt sharing the SAME request id
      ws1.emit("message", { data: sealLegacyText(JSON.stringify({ _keepalive: true }), shared1) });
      ws1.emit("message", {
        data: sealLegacyText(
          JSON.stringify({
            id: subId1,
            ok: true,
            streaming: true,
            result: { type: "completion", completion: { sessionId: "s1", turnId: "t1" } },
          }),
          shared1,
        ),
      });
      ws1.emit("message", {
        data: sealLegacyText(
          JSON.stringify({
            id: subId1,
            ok: true,
            streaming: true,
            result: { type: "prompt", prompt: { sessionId: "s1", promptId: "p1" } },
          }),
          shared1,
        ),
      });
    }
  };

  ws1.emit("open", {});
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(connections.length, 1);
  assert.equal(connections[0].reconnected, false);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "completion");
  assert.equal(events[1].type, "prompt");
  assert.equal(client.status().subscribed, true);
  assert.equal(client.status().mode, "ws_realtime");
  // Ensure status() never leaks deviceToken
  assert.equal(JSON.stringify(client.status()).includes("secret-dev-token"), false);

  // Close with 4001 -> triggers re-pair + reconnect
  ws1.close(4001, "auth invalidated");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(MockWebSocket.instances.length, 2);
  assert.equal(offerCount, 2);

  const ws2 = MockWebSocket.instances[1];
  let shared2 = null;
  ws2.onClientSend = (raw) => {
    if (!shared2) {
      const hello = JSON.parse(raw);
      shared2 = nacl.box.before(Uint8Array.from(Buffer.from(hello.publicKeyB64, "base64")), hostKp.secretKey);
      ws2.emit("message", { data: JSON.stringify({ type: "e2ee_ready" }) });
      return;
    }
    const frame = JSON.parse(openLegacyText(raw, shared2));
    if (frame.type === "e2ee_auth") {
      assert.equal(frame.deviceToken, "secret-dev-token-2");
      ws2.emit("message", { data: sealLegacyText(JSON.stringify({ type: "e2ee_authenticated" }), shared2) });
    }
  };
  ws2.emit("open", {});
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(connections.length, 2);
  assert.equal(connections[1].reconnected, true);
  assert.equal(client.status().reconnectCount, 1);

  client.stop();
  assert.equal(client.status().connected, false);
});
