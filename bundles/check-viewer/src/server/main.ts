import { runCli } from "./cli.js";
import type { CheckAppHostContext } from "./source.js";

function hostContext(): CheckAppHostContext | undefined {
  const value: unknown = Reflect.get(globalThis, "ipab");
  return value && typeof value === "object"
    ? (value as CheckAppHostContext)
    : undefined;
}

void runCli(process.argv.slice(2), {
  ...(hostContext() ? { context: hostContext()! } : {}),
}).catch((error: unknown) => {
  console.error(error);
  if (!process.exitCode) process.exitCode = 1;
});
