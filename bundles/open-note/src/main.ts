import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { noteApp } from "./app.js";
import { noteMcpApp } from "./note.js";

void runMcpApp({
  app: noteApp,
  mcpApp: noteMcpApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Open Note failed");
    process.exitCode = 1;
  });
