import { runOpenApp } from "@ipab/open-sdk";
import { draftApp } from "./app.js";

declare const ipab: Parameters<typeof runOpenApp>[0]["context"];
void runOpenApp({ context: ipab, app: draftApp })
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "Weekly Draft Editor failed",
    );
    process.exitCode = 1;
  });
