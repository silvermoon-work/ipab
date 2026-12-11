import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { testcaseApp, testcaseMcpApp } from "./app.js";

void runMcpApp({
  app: testcaseApp,
  mcpApp: testcaseMcpApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
