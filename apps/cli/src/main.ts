#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--version") {
  let printed = false;
  try {
    const { readFile } = await import("node:fs/promises");
    const raw: unknown = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    const version =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).version
        : undefined;
    if (typeof version === "string" && version.trim()) {
      process.stdout.write(`${version}\n`);
      process.exitCode = 0;
      printed = true;
    }
  } catch {
    /* Fall back to full CLI error handling. */
  }
  if (!printed) {
    const { runCli } = await import("./cli.js");
    process.exitCode = await runCli(argv);
  }
} else {
  const { runCli } = await import("./cli.js");
  process.exitCode = await runCli(argv);
}
