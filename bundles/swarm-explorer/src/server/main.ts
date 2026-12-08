import { startExplorer } from "./app.js";
import type { OpenHostContext } from "@ipab/open-sdk";
import type { ExplorerHostContext } from "./host.js";

declare const ipab: ExplorerHostContext & OpenHostContext;

void (async () => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--no-open");
  if (args.length !== 1) throw new Error("Expected one Swarm State Bundle CID");
  if (typeof ipab.inspectBundle !== "function")
    throw new Error(
      "Swarm Explorer requires host context.inspectBundle support",
    );
  await startExplorer(ipab, args[0]!, !process.argv.includes("--no-open"));
})().catch((cause: unknown) => {
  console.error(cause);
  process.exitCode = 1;
});
