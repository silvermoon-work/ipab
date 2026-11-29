import { startOpenApp } from "@ipab/open-sdk";
import { defineWebAppMethod } from "@ipab/web-app";
import { z } from "zod";
import { loadNote, noteMcp, renderNote } from "./note.js";

declare const ipab: Parameters<typeof startOpenApp>[0]["context"];

void (async () => {
  const args = process.argv
    .slice(2)
    .filter((argument) => argument !== "--no-open");
  if (args.length !== 1)
    throw new Error(
      "Expected exactly one target Bundle CID, optionally --no-open",
    );
  const note = await loadNote(ipab, args[0]!);
  const app = await startOpenApp({
    context: ipab,
    bundleCid: note.bundleCid,
    web: {
      frontendRoot: "resources/web",
      handlers: {
        readEntry: defineWebAppMethod({
          request: z.null(),
          response: z.object({ title: z.string(), text: z.string() }).strict(),
          handle: () => note.note,
        }),
      },
      renderFrontend: () => Promise.resolve(renderNote(note)),
    },
    mcp: () => noteMcp(note),
  });
  await app.closed;
})().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Open Note failed");
  process.exitCode = 1;
});
