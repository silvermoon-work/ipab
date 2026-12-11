import { getAppContext } from "@ipab/app-sdk";
import { startSystemConsole } from "./app.js";
import type { SystemConsoleHostContext } from "./host.js";

void (async () => {
  const context = getAppContext({
    minAbiVersion: 1,
  }) as SystemConsoleHostContext;
  await startSystemConsole(context);
})().catch((cause: unknown) => {
  console.error(cause);
  process.exitCode = 1;
});
