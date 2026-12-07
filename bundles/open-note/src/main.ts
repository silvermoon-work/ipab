import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { noteApp } from "./app.js";
import { noteMcpApp } from "./note.js";

declare const ipab: Parameters<typeof runMcpApp>[0]["context"];

void runMcpApp({
  context: ipab,
  app: noteApp,
  mcpApp: noteMcpApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Open Note failed");
    process.exitCode = 1;
  });
