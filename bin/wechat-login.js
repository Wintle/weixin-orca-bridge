#!/usr/bin/env node
import { runLoginCli } from "../src/login.js";

runLoginCli(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(JSON.stringify({ status: "error", error: String(err?.message || err) }));
    process.exit(1);
  });
