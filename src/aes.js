import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** Encrypt with AES-128-ECB + PKCS7 (Node default padding). */
export function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** Decrypt AES-128-ECB + PKCS7. */
export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Ciphertext size after PKCS7 pad to 16-byte boundary. */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function md5Hex(buf) {
  return createHash("md5").update(buf).digest("hex");
}

export function randomAesKey() {
  return randomBytes(16);
}

export function randomFilekey() {
  return randomBytes(16).toString("hex");
}

/**
 * Parse CDN aes_key encodings:
 *  - base64(raw 16 bytes)
 *  - base64(hex string of 16 bytes)  → decode hex
 *  - hex string of 16 bytes directly
 */
export function parseAesKey(aesKey) {
  if (!aesKey) throw new Error("missing aes key");
  if (/^[0-9a-fA-F]{32}$/.test(aesKey)) {
    return Buffer.from(aesKey, "hex");
  }
  const decoded = Buffer.from(aesKey, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  if (decoded.length === 16) return decoded;
  // try as utf8 hex
  const s = aesKey.trim();
  if (/^[0-9a-fA-F]{32}$/.test(s)) return Buffer.from(s, "hex");
  throw new Error(`invalid aes key length=${decoded.length}`);
}
