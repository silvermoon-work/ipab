import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { runWebApp } from "@ipab/web-app";
import { Reader } from "../shared/Reader.js";
import { targetFromReference } from "../shared/model.js";
import {
  loadPage,
  readerMethods,
  readText,
  serializePage,
  type ReaderContext,
} from "./reader.js";

declare const ipab: ReaderContext & Parameters<typeof runWebApp>[0]["context"];

void (async () => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--no-open");
  if (args.length !== 1)
    throw new Error(
      "Expected one CID, packaged builtin, Swarm IPAB or IPFS Bundle reference",
    );
  if (typeof ipab.inspectBundle !== "function")
    throw new Error(
      "This reader requires a CLI with App context.inspectBundle support; rebuild the current CLI",
    );
  const controller = new AbortController();
  const initialPage = await loadPage(
    ipab,
    targetFromReference(args[0]!),
    controller.signal,
  );
  const template = await readText(
    await ipab.readFile(ipab.appCid, "resources/web/index.html", {
      signal: controller.signal,
    }),
    controller.signal,
  );
  if (
    !template.includes("<!--ipab:reader-->") ||
    !template.includes("<!--ipab:state-->")
  )
    throw new Error("Reader frontend markers are missing");
  const serialized = serializePage(initialPage)
    .replace(/</gu, "\\u003c")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
  try {
    await runWebApp({
      context: ipab,
      frontendRoot: "resources/web",
      handlers: readerMethods(ipab, console.error),
      renderFrontend: () =>
        Promise.resolve(
          template
            .replace("<!--ipab:reader-->", () =>
              renderToString(createElement(Reader, { initialPage })),
            )
            .replace(
              "<!--ipab:state-->",
              () =>
                `<script id="reader-state" type="application/json">${serialized}</script>`,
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
