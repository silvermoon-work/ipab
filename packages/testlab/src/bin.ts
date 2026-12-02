#!/usr/bin/env node
import { runCli } from "./cli.js";

process.exitCode = await runCli(process.argv.slice(2), {
  out: (text) => {
    process.stdout.write(text);
  },
  err: (text) => {
    process.stderr.write(text);
  },
  input: async () => {
    if (process.stdin.isTTY) return "";
    process.stdin.setEncoding("utf8");
    let result = "";
    for await (const chunk of process.stdin) {
      result += String(chunk);
      if (Buffer.byteLength(result) > 16 * 1024 * 1024)
        throw new Error("stdin exceeded 16 MiB.");
    }
    return result;
  },
});
