import fs from "node:fs";
import path from "node:path";
import { PATHS, loadCredentials, saveCredentials, loadSettings, saveSettings, ensureDirs } from "./config.js";
import { WeixinClient } from "./wechat-api.js";

/**
 * QR login for iLink Bot API.
 *  - --qr-only / --json : non-blocking, request one real QR and exit
 *  - default            : interactive terminal QR + status poll
 */

async function showTerminalQr(url) {
  try {
    const qr = await import("qrcode-terminal");
    qr.default.generate(url, { small: true });
    return true;
  } catch {
    return false;
  }
}

export async function requestQr({ botType, localTokenList = [] } = {}) {
  ensureDirs();
  const settings = loadSettings();
  const client = new WeixinClient({ baseUrl: settings.baseUrl, cdnBaseUrl: settings.cdnBaseUrl });
  const resp = await client.fetchQrCode({ botType: botType || settings.botType, localTokenList });
  if (!resp?.qrcode || !resp?.qrcode_img_content) {
    throw new Error(`QR request failed: ${JSON.stringify(resp).slice(0, 300)}`);
  }
  const qrPath = path.join(PATHS.qrExport, `qr-${Date.now()}.txt`);
  fs.writeFileSync(qrPath, resp.qrcode_img_content + "\n", { mode: 0o600 });
  return {
    qrcode: resp.qrcode,
    qrcodeUrl: resp.qrcode_img_content,
    qrPath,
    exportedAt: new Date().toISOString(),
  };
}

export async function waitForScan({
  qrcode,
  startBaseUrl,
  timeoutMs = 480000,
  verifyCode,
  onStatus,
  log = console,
} = {}) {
  const settings = loadSettings();
  const client = new WeixinClient({ baseUrl: startBaseUrl || settings.baseUrl });
  let currentBase = startBaseUrl || settings.baseUrl;
  let pendingVerify = verifyCode;
  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  let scannedPrinted = false;

  while (Date.now() < deadline) {
    const status = await client.pollQrStatus(qrcode, {
      verifyCode: pendingVerify,
      timeoutMs: 35000,
      baseUrl: currentBase,
    });
    onStatus?.(status);
    switch (status.status) {
      case "wait":
        break;
      case "scaned":
        if (pendingVerify) pendingVerify = undefined;
        if (!scannedPrinted) {
          log.log?.("已扫描，等待确认…");
          scannedPrinted = true;
        }
        break;
      case "need_verifycode":
        return {
          connected: false,
          message: "need_verifycode: 请使用 --verify-code <数字> 重试",
          needVerifyCode: true,
        };
      case "expired":
        return { connected: false, message: "二维码已过期，请重新运行 wechat-login", expired: true };
      case "verify_code_blocked":
        return { connected: false, message: "验证码多次错误，请稍后再试", blocked: true };
      case "binded_redirect":
        return { connected: false, alreadyConnected: true, message: "已连接过，无需重复登录" };
      case "scaned_but_redirect":
        if (status.redirect_host) {
          currentBase = `https://${status.redirect_host}`;
          log.log?.(`IDC 重定向 → ${currentBase}`);
        }
        break;
      case "confirmed":
        if (!status.ilink_bot_id) {
          return { connected: false, message: "登录确认但缺少 ilink_bot_id" };
        }
        return {
          connected: true,
          botToken: status.bot_token,
          accountId: status.ilink_bot_id,
          baseUrl: status.baseurl || currentBase,
          userId: status.ilink_user_id,
          message: "微信登录成功",
        };
      default:
        break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { connected: false, message: "登录轮询超时" };
}

/** Persist credentials (0600). Never logs token. */
export function persistLogin({ connected, botToken, accountId, baseUrl, userId, cdnBaseUrl }) {
  if (!connected || !botToken || !accountId) return null;
  ensureDirs();
  const settings = loadSettings();
  const creds = {
    WEIXIN_TOKEN: botToken,
    WEIXIN_ACCOUNT_ID: accountId,
    baseUrl: baseUrl || settings.baseUrl,
    cdnBaseUrl: cdnBaseUrl || settings.cdnBaseUrl,
    ilinkUserId: userId || null,
    loggedInAt: new Date().toISOString(),
  };
  saveCredentials(creds);
  return creds;
}

/** Bind scanner into whitelist when empty (default lock-to-scanner). */
export function bindScanner(userId) {
  if (!userId) return loadSettings();
  const settings = loadSettings();
  if (!Array.isArray(settings.allowedSenders)) settings.allowedSenders = [];
  if (settings.lockToScanner !== false && settings.allowedSenders.length === 0) {
    settings.allowedSenders = [userId];
  }
  if (!settings.allowedSenders.includes(userId) && settings.lockToScanner === true) {
    settings.allowedSenders.push(userId);
  }
  settings.boundUserId = userId;
  saveSettings(settings);
  return settings;
}

export async function runLoginCli(argv = process.argv.slice(2)) {
  const qrOnly = argv.includes("--qr-only");
  const asJson = argv.includes("--json");
  const force = argv.includes("--force") || argv.includes("--relogin");
  const verifyIdx = argv.indexOf("--verify-code");
  const verifyCode = verifyIdx >= 0 ? argv[verifyIdx + 1] : undefined;
  const timeoutIdx = argv.indexOf("--timeout");
  const timeoutMs = timeoutIdx >= 0 ? Number(argv[timeoutIdx + 1]) : 480000;

  const existing = loadCredentials();
  if (existing?.WEIXIN_TOKEN && !force && !qrOnly) {
    const out = {
      status: "already_logged_in",
      accountId: existing.WEIXIN_ACCOUNT_ID,
      loggedInAt: existing.loggedInAt,
      message: "已有凭据；使用 --force 或 --relogin 重新扫码",
    };
    if (asJson) console.log(JSON.stringify(out));
    else console.log(out.message);
    return 0;
  }

  let qr;
  try {
    qr = await requestQr();
  } catch (err) {
    const out = { status: "qr_request_failed", error: String(err?.message || err) };
    if (asJson || qrOnly) console.log(JSON.stringify(out));
    else console.error("二维码请求失败:", out.error);
    return 2;
  }

  if (qrOnly) {
    console.log(
      JSON.stringify(
        {
          status: "qr_ready",
          qrcodeUrl: qr.qrcodeUrl,
          qrPath: qr.qrPath,
          qrcode: qr.qrcode,
          message: "真实二维码已请求并导出；扫码后运行 wechat-login 完成交互确认",
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log("请用手机微信扫码登录：");
  const shown = await showTerminalQr(qr.qrcodeUrl);
  if (!shown) console.log("若终端无法显示二维码，请打开链接：");
  console.log(qr.qrcodeUrl);
  console.log(`二维码链接已导出: ${qr.qrPath}`);

  const result = await waitForScan({
    qrcode: qr.qrcode,
    startBaseUrl: loadSettings().baseUrl,
    timeoutMs,
    verifyCode,
    onStatus: (s) => {
      if (s.status && s.status !== "wait" && s.status !== "scaned") {
        console.log(`状态: ${s.status}`);
      }
    },
  });

  if (!result.connected) {
    const out = { status: result.alreadyConnected ? "already_connected" : "login_failed", ...result };
    console.log(JSON.stringify(out, null, 2));
    return result.alreadyConnected ? 0 : 1;
  }

  persistLogin(result);
  if (result.userId) bindScanner(result.userId);

  const out = {
    status: "ok",
    accountId: result.accountId,
    baseUrl: result.baseUrl,
    ilinkUserId: result.userId,
    allowedSenders: loadSettings().allowedSenders,
    credentialsPath: PATHS.credentials,
  };
  // never print token
  console.log(JSON.stringify(out, null, 2));
  return 0;
}
