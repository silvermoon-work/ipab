import { runOpenApp } from "@ipab/open-sdk";
import { bugApp } from "./app.js";

declare const ipab: Parameters<typeof runOpenApp>[0]["context"];

void runOpenApp({ context: ipab, app: bugApp })
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Bug App failed.");
    process.exitCode = 1;
  });
