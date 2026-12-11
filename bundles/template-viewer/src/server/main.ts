import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { templateApp, templateMcpApp } from "./app.js";

void runMcpApp({
  app: templateApp,
  mcpApp: templateMcpApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
