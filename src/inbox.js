import fs from "node:fs";
import path from "node:path";
import { decode as decodeSilk, isSilk, isWav } from "silk-wasm";
import { PATHS } from "./config.js";
import { downloadAndDecrypt, downloadPlain } from "./cdn.js";
import { MessageItemType } from "./constants.js";
import { detectImageFormat, extForImageFormat } from "./image-hash.js";

/** Wrap raw 16-bit little-endian mono PCM into a standard 44-byte RIFF WAV buffer. */
export function pcm16MonoToWav(pcmData, sampleRate = 24000) {
  const pcm = Buffer.isBuffer(pcmData) ? pcmData : Buffer.from(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength);
  const header = Buffer.alloc(44);
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, 4, "ascii");
  header.write("fmt ", 12, 4, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM audio format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, 4, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Transcode WeChat SILK voice buffer into standard WAV (PCM 16-bit mono) so agents can play/inspect it directly.
 * Preserves WAV/MP3/OGG as-is; falls back to raw .silk if decoding fails.
 */
export async function transcodeVoiceBuffer(rawBuf, { sampleRate = 24000 } = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length >= 12 && isWav(buf)) {
    return { buf, ext: ".wav", transcoded: false, durationMs: null };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return { buf, ext: ".ogg", transcoded: false, durationMs: null };
  }
  if (buf.length >= 3 && (buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))) {
    return { buf, ext: ".mp3", transcoded: false, durationMs: null };
  }
  if (isSilk(buf)) {
    try {
      const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 24000;
      const decoded = await decodeSilk(buf, sr);
      if (decoded?.data?.length) {
        return {
          buf: pcm16MonoToWav(decoded.data, sr),
          ext: ".wav",
          transcoded: true,
          durationMs: Number(decoded.duration || 0) || null,
        };
      }
    } catch {
      /* fallback to raw silk below */
    }
  }
  return { buf, ext: ".silk", transcoded: false, durationMs: null };
}

/** Ensure inbox exists. */
export function ensureInbox() {
  fs.mkdirSync(PATHS.inbox, { recursive: true, mode: 0o700 });
  return PATHS.inbox;
}

/** Remove inbox files older than retentionDays. Returns removed count. */
export function cleanupInbox(retentionDays = 7, now = Date.now()) {
  const dir = ensureInbox();
  const cutoff = now - retentionDays * 86_400_000;
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.unlinkSync(p);
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}

function safeFilename(name, fallbackExt = ".bin") {
  const base = path.basename(String(name || "file")).replace(/[^\w.\-一-鿿]+/g, "_");
  if (!base || base === "." || base === "..") return `file${fallbackExt}`;
  return base.slice(0, 120);
}

function uniquePath(dir, name) {
  let candidate = path.join(dir, name);
  let i = 1;
  while (fs.existsSync(candidate)) {
    const ext = path.extname(name);
    const stem = path.basename(name, ext);
    candidate = path.join(dir, `${stem}_${i}${ext}`);
    i++;
  }
  return candidate;
}

/** Download and decrypt an inbound image item without writing to disk yet. */
export async function downloadInboundImageBuffer({ item, client }) {
  if (!item || item.type !== MessageItemType.IMAGE) return null;
  const img = item.image_item;
  if (!img) return null;
  const keyField = img.aeskey || img.media?.aes_key;
  if (!keyField && !img.media?.full_url && !img.media?.encrypt_query_param) return null;
  let buf;
  if (keyField) {
    buf = await downloadAndDecrypt({
      encryptQueryParam: img.media?.encrypt_query_param || "",
      aesKey: keyField,
      cdnBaseUrl: client.cdnBaseUrl,
      fullUrl: img.media?.full_url,
      label: "inbound-image",
    });
  } else {
    buf = await downloadPlain({
      encryptQueryParam: img.media?.encrypt_query_param || "",
      cdnBaseUrl: client.cdnBaseUrl,
      fullUrl: img.media?.full_url,
      label: "inbound-image-plain",
    });
  }
  return { buf, kind: "image" };
}

/** Write an image buffer into wechat-inbox with 0600 permissions. */
export function persistImageBuffer(buf, { retentionDays = 7 } = {}) {
  const dir = ensureInbox();
  cleanupInbox(retentionDays);
  const ext = extForImageFormat(detectImageFormat(buf));
  const name = safeFilename(`wechat-img-${Date.now()}${ext}`, ext);
  const dest = uniquePath(dir, name);
  fs.writeFileSync(dest, buf, { mode: 0o600 });
  return { path: dest, filename: path.basename(dest), bytes: buf.length, kind: "image" };
}

/**
 * Persist one inbound media MessageItem into wechat-inbox.
 * @returns {Promise<{path:string, filename:string, bytes:number, kind:'image'|'file'|'other'}|null>}
 */
export async function saveInboundMedia({ item, client, retentionDays = 7 }) {
  const dir = ensureInbox();
  cleanupInbox(retentionDays);

  if (!item || item.type == null) return null;

  if (item.type === MessageItemType.IMAGE) {
    const dl = await downloadInboundImageBuffer({ item, client });
    if (!dl?.buf) return null;
    return persistImageBuffer(dl.buf, { retentionDays });
  }

  if (item.type === MessageItemType.FILE) {
    const f = item.file_item;
    if (!f) return null;
    const keyField = f.media?.aes_key;
    let buf;
    if (keyField) {
      buf = await downloadAndDecrypt({
        encryptQueryParam: f.media?.encrypt_query_param || "",
        aesKey: keyField,
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: f.media?.full_url,
        label: "inbound-file",
      });
    } else if (f.media?.encrypt_query_param || f.media?.full_url) {
      buf = await downloadPlain({
        encryptQueryParam: f.media?.encrypt_query_param || "",
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: f.media?.full_url,
        label: "inbound-file-plain",
      });
    } else {
      return null;
    }
    const name = safeFilename(f.file_name || `wechat-file-${Date.now()}`);
    const dest = uniquePath(dir, name);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    return { path: dest, filename: path.basename(dest), bytes: buf.length, kind: "file" };
  }

  if (item.type === MessageItemType.VIDEO) {
    const v = item.video_item;
    if (!v?.media) return null;
    const keyField = v.media.aes_key;
    let buf;
    if (keyField) {
      buf = await downloadAndDecrypt({
        encryptQueryParam: v.media.encrypt_query_param || "",
        aesKey: keyField,
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: v.media.full_url,
        label: "inbound-video",
      });
    } else {
      buf = await downloadPlain({
        encryptQueryParam: v.media.encrypt_query_param || "",
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: v.media.full_url,
        label: "inbound-video-plain",
      });
    }
    const name = safeFilename(`wechat-video-${Date.now()}.mp4`);
    const dest = uniquePath(dir, name);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    return { path: dest, filename: path.basename(dest), bytes: buf.length, kind: "file" };
  }

  if (item.type === MessageItemType.VOICE) {
    const v = item.voice_item;
    if (!v?.media) return null;
    const keyField = v.aeskey || v.media.aes_key;
    let rawBuf;
    if (keyField) {
      rawBuf = await downloadAndDecrypt({
        encryptQueryParam: v.media.encrypt_query_param || "",
        aesKey: keyField,
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: v.media.full_url,
        label: "inbound-voice",
      });
    } else if (v.media.encrypt_query_param || v.media.full_url) {
      rawBuf = await downloadPlain({
        encryptQueryParam: v.media.encrypt_query_param || "",
        cdnBaseUrl: client.cdnBaseUrl,
        fullUrl: v.media.full_url,
        label: "inbound-voice-plain",
      });
    } else {
      return null;
    }
    const sampleRate = Number(v.sample_rate) || 24000;
    const out = await transcodeVoiceBuffer(rawBuf, { sampleRate });
    const name = safeFilename(`wechat-voice-${Date.now()}${out.ext}`, out.ext);
    const dest = uniquePath(dir, name);
    fs.writeFileSync(dest, out.buf, { mode: 0o600 });
    return {
      path: dest,
      filename: path.basename(dest),
      bytes: out.buf.length,
      kind: "voice",
      transcoded: out.transcoded,
      durationMs: out.durationMs,
      playtimeSec: Number(v.playtime) || null,
    };
  }

  return null;
}

/** Build Orca blocks for a saved media file + optional caption/voice transcript text. */
export function buildBlocksForMedia({ text, mediaPath, kind, bytes = null, isVoice = false }) {
  const blocks = [];
  const trimmed = text && text.trim() ? text.trim() : "";

  if (kind === "voice" || isVoice) {
    const lines = [];
    if (trimmed) {
      lines.push("[语音消息·微信转写]");
      lines.push(trimmed);
    } else {
      lines.push("[语音消息·无自动转写，请直接读取音频文件处理]");
    }
    if (mediaPath) {
      let size = bytes;
      if (size == null) {
        try {
          size = fs.existsSync(mediaPath) ? fs.statSync(mediaPath).size : 0;
        } catch {
          size = 0;
        }
      }
      const name = path.basename(mediaPath);
      lines.push("");
      lines.push(`[原始音频] ${name}${size ? ` (${size} bytes)` : ""}`);
      lines.push(`音频文件路径: ${mediaPath}`);
      if (trimmed) {
        lines.push("（以上文本为微信语音自动转写，若疑似同音错字或专业术语偏差，可直接读取该音频核对。）");
      }
    } else if (trimmed) {
      lines.push("（以上文本为微信语音自动转写，若疑似同音错字请结合上下文理解。）");
    }
    blocks.push({ type: "text", text: lines.join("\n") });
    return blocks;
  }

  if (trimmed) blocks.push({ type: "text", text: trimmed });
  if (mediaPath) {
    if (kind === "image") {
      blocks.push({ type: "image-ref", path: mediaPath });
    } else {
      const size = bytes != null ? bytes : fs.existsSync(mediaPath) ? fs.statSync(mediaPath).size : 0;
      const name = path.basename(mediaPath);
      const caption = `[文件] ${name} (${size} bytes)\n本地绝对路径: ${mediaPath}`;
      blocks.push({ type: "text", text: caption });
    }
  }
  return blocks;
}
