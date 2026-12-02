import type { AppContext } from "../../../apps/cli/dist/context.js";
import { exportDocument, openDocument } from "./opener.js";

declare const ipab: AppContext;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0])
    throw new Error("Office Opener requires one exact content Bundle CID.");
  const file = await exportDocument(ipab, args[0]);
  console.log(file);
  console.error(
    "Opening a local copy. Edits are not saved to IPAB or published to the Swarm.",
  );
  await openDocument(file);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
