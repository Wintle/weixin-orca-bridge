#!/usr/bin/env node
import { Bridge } from "./bridge.js";
import { ensureDirs, PATHS } from "./config.js";

async function main() {
  ensureDirs();
  const bridge = new Bridge();

  const shutdown = async (sig) => {
    console.log(`signal ${sig}`);
    try {
      await bridge.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await bridge.start();
  console.log(`weixin-orca-bridge started pid=${process.pid} logs=${PATHS.logs}`);
}

main().catch((err) => {
  console.error("fatal", err);
  process.exit(1);
});
