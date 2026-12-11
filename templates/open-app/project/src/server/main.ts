import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { openApp, openMcpApp } from "./app.js";

void runMcpApp({
  app: openApp,
  mcpApp: openMcpApp,
})
  .then((running) => running.closed)
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
