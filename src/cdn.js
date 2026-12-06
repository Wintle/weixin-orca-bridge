import fs from "node:fs/promises";
import path from "node:path";
import { encryptAesEcb, decryptAesEcb, aesEcbPaddedSize, md5Hex, randomAesKey, randomFilekey, parseAesKey } from "./aes.js";
import { UploadMediaType } from "./constants.js";

export { UploadMediaType };

export const DEFAULT_MAX_SEND_FILE_BYTES = 100 * 1024 * 1024;

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * Safely resolve maxSendFileBytes config.
 * Invalid / NaN / non-finite values fail-safe back to fallback (100 MB) instead of disabling the guard.
 * Explicit finite values <= 0 disable the limit.
 */
export function resolveMaxSendFileBytes(raw, fallback = DEFAULT_MAX_SEND_FILE_BYTES) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return n <= 0 ? 0 : Math.floor(n);
}

export function makeFileTooLargeError(fileSize, maxBytes) {
  const e = new Error(
    `文件过大 (${formatMB(fileSize)} MB)，超过外发上限 (${formatMB(maxBytes)} MB)；请拆分压缩包或改用客户端/网盘下载`,
  );
  e.code = "file_too_large";
  e.fileSize = fileSize;
  e.maxBytes = maxBytes;
  return e;
}

/**
 * Stat-check outbound file size BEFORE reading into RAM to prevent OOM on huge files.
 */
export async function assertSendFileSize(filePath, maxBytes = DEFAULT_MAX_SEND_FILE_BYTES) {
  const limit = resolveMaxSendFileBytes(maxBytes);
  const st = await fs.stat(filePath);
  if (limit > 0 && st.size > limit) {
    throw makeFileTooLargeError(st.size, limit);
  }
  return st.size;
}

/**
 * Bounded file read using a single opened file handle (no TOCTOU growth bypass).
 * Checks fstat first, then reads in chunks and aborts immediately if bytes exceed limit.
 */
export async function readFileBounded(filePath, maxBytes = DEFAULT_MAX_SEND_FILE_BYTES) {
  const limit = resolveMaxSendFileBytes(maxBytes);
  const fh = await fs.open(filePath, "r");
  try {
    const st = await fh.stat();
    if (limit > 0 && st.size > limit) {
      throw makeFileTooLargeError(st.size, limit);
    }
    if (limit <= 0) {
      return await fh.readFile();
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(1024 * 1024, Math.max(4096, limit + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const remaining = limit - total + 1;
      const toRead = Math.min(buf.length, remaining);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) {
        throw makeFileTooLargeError(total, limit);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    await fh.close();
  }
}

function buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl) {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

function buildCdnUploadUrl({ cdnBaseUrl, uploadParam, filekey }) {
  return `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

async function fetchCdnBytes(url, label) {
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${label} CDN download ${res.status}: ${body.slice(0, 200)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Download + AES-128-ECB decrypt CDN media. */
export async function downloadAndDecrypt({ encryptQueryParam, aesKey, cdnBaseUrl, fullUrl, label = "cdn" }) {
  const key = parseAesKey(aesKey);
  const url = fullUrl || buildCdnDownloadUrl(encryptQueryParam, cdnBaseUrl);
  const encrypted = await fetchCdnBytes(url, label);
  return decryptAesEcb(encrypted, key);
}

/** Download without decryption (when no aes key). */
export async function downloadPlain({ encryptQueryParam, cdnBaseUrl, fullUrl, label = "cdn-plain" }) {
  const url = fullUrl || buildCdnDownloadUrl(encryptQueryParam, cdnBaseUrl);
  return fetchCdnBytes(url, label);
}

async function uploadBuffer({ buf, uploadFullUrl, uploadParam, filekey, cdnBaseUrl, aeskey, label = "upload" }) {
  const ciphertext = encryptAesEcb(buf, aeskey);
  let cdnUrl;
  if (uploadFullUrl?.trim()) cdnUrl = uploadFullUrl.trim();
  else if (uploadParam) cdnUrl = buildCdnUploadUrl({ cdnBaseUrl, uploadParam, filekey });
  else throw new Error(`${label}: missing upload URL`);

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(cdnUrl, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(ciphertext),
      });
      if (res.status >= 400 && res.status < 500) {
        const errMsg = res.headers.get("x-error-message") || (await res.text());
        throw new Error(`${label} CDN client error ${res.status}: ${errMsg}`);
      }
      if (res.status !== 200) {
        lastErr = new Error(`${label} CDN server error ${res.status}`);
        continue;
      }
      const downloadParam = res.headers.get("x-encrypted-param");
      if (!downloadParam) {
        lastErr = new Error(`${label} missing x-encrypted-param`);
        continue;
      }
      return { downloadParam, ciphertextSize: ciphertext.length };
    } catch (err) {
      lastErr = err;
      if (String(err.message).includes("client error")) throw err;
    }
  }
  throw lastErr || new Error(`${label} upload failed`);
}

/**
 * Common upload pipeline → UploadedFileInfo
 */
export async function uploadMediaToCdn({
  filePath,
  toUserId,
  client,
  mediaType,
  label = "upload",
  maxBytes = DEFAULT_MAX_SEND_FILE_BYTES,
}) {
  const plaintext = await readFileBounded(filePath, maxBytes);
  const rawsize = plaintext.length;
  const rawfilemd5 = md5Hex(plaintext);
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = randomFilekey();
  const aeskey = randomAesKey();

  const uploadUrlResp = await client.getUploadUrl({
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    no_need_thumb: true,
    aeskey: aeskey.toString("hex"),
  });

  const uploadFullUrl = uploadUrlResp.upload_full_url?.trim();
  const uploadParam = uploadUrlResp.upload_param;
  if (!uploadFullUrl && !uploadParam) {
    throw new Error(`${label}: getUploadUrl returned no URL`);
  }

  const { downloadParam } = await uploadBuffer({
    buf: plaintext,
    uploadFullUrl,
    uploadParam,
    filekey,
    cdnBaseUrl: client.cdnBaseUrl,
    aeskey,
    label,
  });

  return {
    filekey,
    downloadEncryptedQueryParam: downloadParam,
    aeskey: aeskey.toString("hex"),
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
  };
}

export async function uploadFileToWeixin(params) {
  return uploadMediaToCdn({ ...params, mediaType: UploadMediaType.IMAGE, label: "uploadImage" });
}

export async function uploadFileAttachmentToWeixin(params) {
  return uploadMediaToCdn({ ...params, mediaType: UploadMediaType.FILE, label: "uploadFile" });
}

export async function uploadVideoToWeixin(params) {
  return uploadMediaToCdn({ ...params, mediaType: UploadMediaType.VIDEO, label: "uploadVideo" });
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

export function isImagePath(p) {
  return IMAGE_EXT.has(path.extname(p || "").toLowerCase());
}
