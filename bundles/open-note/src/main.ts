import { runOpenApp } from "@ipab/open-sdk";
import { noteApp } from "./app.js";

declare const ipab: Parameters<typeof runOpenApp>[0]["context"];

void runOpenApp({
  context: ipab,
  app: noteApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Open Note failed");
    process.exitCode = 1;
  });
