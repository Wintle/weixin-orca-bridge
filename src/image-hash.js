import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import omggif from "omggif";

const { GifReader } = omggif;
const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** Detect image container format from magic bytes. */
export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "unknown";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "gif";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return "unknown";
}

export function extForImageFormat(format) {
  if (format === "png") return ".png";
  if (format === "gif") return ".gif";
  if (format === "webp") return ".webp";
  return ".jpg";
}

function tryDecodeWebpToRgba(buf) {
  // Optional graceful fallback on hosts that have python3 + Pillow or ffmpeg; never required.
  try {
    const out = execFileSync(
      "python3",
      [
        "-c",
        "import sys,io; from PIL import Image; im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('RGBA'); bg=Image.new('RGBA',im.size,(255,255,255,255)); out=Image.alpha_composite(bg,im).resize((9,8),Image.Resampling.BILINEAR); sys.stdout.buffer.write(out.tobytes())",
      ],
      { input: buf, timeout: 2000, maxBuffer: 64 * 1024, stdio: ["pipe", "pipe", "ignore"] },
    );
    if (out.length === 9 * 8 * 4) {
      return { data: new Uint8Array(out), width: 9, height: 8 };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Decode PNG / JPEG / GIF (and optionally WebP) bytes into `{ data, width, height }` RGBA pixels.
 * Returns null if decoding fails or format is unsupported.
 */
export function decodeImageToRgba(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const fmt = detectImageFormat(buf);
  try {
    if (fmt === "png") {
      const parsed = PNG.sync.read(buf);
      if (parsed?.width > 0 && parsed?.height > 0 && parsed?.data?.length >= parsed.width * parsed.height * 4) {
        return { data: parsed.data, width: parsed.width, height: parsed.height };
      }
      return null;
    }
    if (fmt === "jpeg") {
      const parsed = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
      if (parsed?.width > 0 && parsed?.height > 0 && parsed?.data?.length >= parsed.width * parsed.height * 4) {
        return { data: parsed.data, width: parsed.width, height: parsed.height };
      }
      return null;
    }
    if (fmt === "gif") {
      const reader = new GifReader(buf);
      if (reader.width > 0 && reader.height > 0 && reader.numFrames() > 0) {
        const rgba = new Uint8Array(reader.width * reader.height * 4);
        reader.decodeAndBlitFrameRGBA(0, rgba);
        return { data: rgba, width: reader.width, height: reader.height };
      }
      return null;
    }
    if (fmt === "webp") {
      return tryDecodeWebpToRgba(buf);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Compute 64-bit difference hash (16-char lowercase hex) from RGBA pixel buffer.
 * Composites transparent pixels onto white so transparent PNG stickers match white-bg JPEG recompressions.
 */
export function computeDHashFromRgba(rgba, width, height) {
  if (!rgba || width <= 0 || height <= 0 || rgba.length < width * height * 4) return null;
  const W = 9;
  const H = 8;
  const gray = new Float64Array(W * H);

  for (let gy = 0; gy < H; gy++) {
    const y0 = Math.floor((gy * height) / H);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor(((gy + 1) * height) / H)));
    for (let gx = 0; gx < W; gx++) {
      const x0 = Math.floor((gx * width) / W);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor(((gx + 1) * width) / W)));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = (y * width + x) * 4;
          const a = rgba[idx + 3] / 255;
          const r = rgba[idx] * a + 255 * (1 - a);
          const g = rgba[idx + 1] * a + 255 * (1 - a);
          const b = rgba[idx + 2] * a + 255 * (1 - a);
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          count++;
        }
      }
      gray[gy * W + gx] = count > 0 ? sum / count : 0;
    }
  }

  let hex = "";
  let nibble = 0;
  let bitInNibble = 0;
  let ones = 0;
  for (let gy = 0; gy < H; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      const bit = gray[gy * W + gx] < gray[gy * W + gx + 1] ? 1 : 0;
      ones += bit;
      nibble = (nibble << 1) | bit;
      bitInNibble++;
      if (bitInNibble === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bitInNibble = 0;
      }
    }
  }
  // Reject degenerate flat/monochrome hashes to avoid false-positive dHash collisions on blank screenshots
  if (ones <= 2 || ones >= 62) return null;
  return hex;
}

const MAX_DHASH_DECODE_BYTES = 8 * 1024 * 1024;

/** Compute `{ sha256, dhash, format, bytes }` fingerprint for raw image bytes. */
export function computeImageFingerprint(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError("buf must be a Buffer");
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const format = detectImageFormat(buf);
  const decoded = buf.length <= MAX_DHASH_DECODE_BYTES ? decodeImageToRgba(buf) : null;
  const dhash = decoded ? computeDHashFromRgba(decoded.data, decoded.width, decoded.height) : null;
  return {
    sha256,
    dhash,
    format,
    bytes: buf.length,
  };
}

/** Hamming distance between two equal-length hex strings (returns Infinity if invalid). */
export function hammingDistanceHex(hexA, hexB) {
  if (typeof hexA !== "string" || typeof hexB !== "string" || !hexA.length || hexA.length !== hexB.length) {
    return Infinity;
  }
  if (!/^[0-9a-f]+$/i.test(hexA) || !/^[0-9a-f]+$/i.test(hexB)) {
    return Infinity;
  }
  let dist = 0;
  for (let i = 0; i < hexA.length; i++) {
    const x = parseInt(hexA[i], 16) ^ parseInt(hexB[i], 16);
    dist += NIBBLE_POPCOUNT[x];
  }
  return dist;
}

/**
 * Match fingerprint against saved sticker bindings.
 * Exact SHA-256 wins first; otherwise picks lowest dHash Hamming distance <= maxDistance.
 */
export function matchStickerBinding(bindings, fingerprint, { maxDistance = 8 } = {}) {
  if (!Array.isArray(bindings) || !bindings.length || !fingerprint) return null;

  for (const b of bindings) {
    if (b?.sha256 && fingerprint.sha256 && b.sha256 === fingerprint.sha256) {
      return { binding: b, matchType: "sha256", distance: 0 };
    }
  }

  if (fingerprint.dhash) {
    let best = null;
    let bestDist = Infinity;
    for (const b of bindings) {
      if (!b?.dhash) continue;
      const d = hammingDistanceHex(b.dhash, fingerprint.dhash);
      if (d <= maxDistance && d < bestDist) {
        best = b;
        bestDist = d;
      }
    }
    if (best) {
      return { binding: best, matchType: "dhash", distance: bestDist };
    }
  }

  return null;
}
