#!/usr/bin/env node
/**
 * wechat-send — push text/file to owner WeChat via local bridge HTTP API.
 *
 * Usage:
 *   wechat-send "hello"
 *   wechat-send "caption" --file /abs/path
 *   wechat-send --file /abs/path
 *   wechat-send --json "hello"     # machine-readable output
 */
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const args = { text: [], file: null, json: false, url: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file" || a === "-f") {
      args.file = argv[++i];
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--url") {
      args.url = argv[++i];
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      args.text.push(a);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: wechat-send "内容" [--file /abs/path] [--json]');
    process.exit(0);
  }

  const text = args.text.join(" ").trim();
  const file = args.file ? path.resolve(args.file) : null;

  if (!text && !file) {
    const out = { ok: false, error: "empty", message: '需要内容: wechat-send "hello" 或 --file /path' };
    console.log(args.json ? JSON.stringify(out) : out.message);
    process.exit(2);
  }
  if (file && !fs.existsSync(file)) {
    const out = { ok: false, error: "file_not_found", message: `文件不存在: ${file}` };
    console.log(args.json ? JSON.stringify(out) : out.message);
    process.exit(2);
  }

  const base = process.env.WEIXIN_BRIDGE_URL || "http://127.0.0.1:18790";
  const url = `${base.replace(/\/$/, "")}/send`;

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, file }),
    });
  } catch (err) {
    const out = { ok: false, error: "bridge_unreachable", message: `无法连接 bridge: ${err.message}`, url };
    console.log(args.json ? JSON.stringify(out, null, 2) : out.message);
    process.exit(3);
  }

  let body;
  try {
    body = await res.json();
  } catch {
    body = { ok: false, error: "bad_response", message: `HTTP ${res.status}` };
  }

  if (args.json) {
    console.log(JSON.stringify({ httpStatus: res.status, ...body }, null, 2));
  } else if (body.ok) {
    console.log("已发送");
  } else {
    console.error(`发送失败 [${res.status}] ${body.error || ""}: ${body.message || ""}`);
  }
  process.exit(body.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
