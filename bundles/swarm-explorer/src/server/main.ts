import { getAppContext, type IpabAppContext } from "@ipab/app-sdk";
import { startExplorer } from "./app.js";
import type { ExplorerHostContext } from "./host.js";

void (async () => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--no-open");
  if (args.length !== 1) throw new Error("Expected one Swarm State Bundle CID");
  const context = getAppContext({ minAbiVersion: 1 }) as IpabAppContext &
    ExplorerHostContext;
  if (typeof context.explorerRead !== "function")
    throw new Error(
      "Swarm Explorer requires host context.explorerRead support",
    );
  await startExplorer(context, args[0]!);
})().catch((cause: unknown) => {
  console.error(cause);
  process.exitCode = 1;
});
