import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { runWebApp } from "@ipab/web-app-sdk";
import { Explorer } from "../shared/Explorer.js";
import {
  explorerMethods,
  loadSnapshot,
  readText,
  type ExplorerContext,
} from "./explorer.js";

declare const ipab: ExplorerContext &
  Parameters<typeof runWebApp>[0]["context"];

void (async () => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--no-open");
  if (args.length !== 1) throw new Error("Expected one Swarm State Bundle CID");
  if (typeof ipab.inspectBundle !== "function")
    throw new Error(
      "Swarm Explorer requires host context.inspectBundle support",
    );
  const controller = new AbortController();
  try {
    const snapshot = await loadSnapshot(ipab, args[0]!, controller.signal);
    const template = await readText(
      await ipab.readFile(ipab.appCid, "resources/web/index.html", {
        signal: controller.signal,
      }),
      controller.signal,
      512 * 1024,
    );
    if (
      !template.includes("<!--ipab:explorer-->") ||
      !template.includes("<!--ipab:state-->")
    )
      throw new Error("Explorer frontend markers are missing");
    const serialized = JSON.stringify(snapshot)
      .replace(/</gu, "\\u003c")
      .replace(/\u2028/gu, "\\u2028")
      .replace(/\u2029/gu, "\\u2029");
    await runWebApp({
      context: ipab,
      frontendRoot: "resources/web",
      handlers: explorerMethods(ipab, snapshot),
      renderFrontend: () =>
        Promise.resolve(
          template
            .replace("<!--ipab:explorer-->", () =>
              renderToString(
                createElement(Explorer, { initialSnapshot: snapshot }),
              ),
            )
            .replace(
              "<!--ipab:state-->",
              () =>
                `<script id="explorer-state" type="application/json">${serialized}</script>`,
            ),
        ),
    });
  } finally {
    controller.abort();
  }
})().catch((cause: unknown) => {
  console.error(cause);
  process.exitCode = 1;
});
