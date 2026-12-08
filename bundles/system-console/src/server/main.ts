import { startSystemConsole } from "./app.js";
import type { SystemConsoleHostContext } from "./host.js";

declare const ipab: SystemConsoleHostContext;

void (async () => {
  await startSystemConsole(ipab, {
    openBrowser: !process.argv.includes("--no-open"),
  });
})().catch((cause: unknown) => {
  console.error(cause);
  process.exitCode = 1;
});
