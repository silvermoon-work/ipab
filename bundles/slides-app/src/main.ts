import { runOpenApp } from "@ipab/open-sdk";
import { slidesApp } from "./app.js";

declare const ipab: Parameters<typeof runOpenApp>[0]["context"];

void runOpenApp({
  context: ipab,
  app: slidesApp,
})
  .then((app) => app.closed)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Slides App failed");
    process.exitCode = 1;
  });
