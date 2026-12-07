import { runBundleViewer } from "@ipab/bundle-viewer-sdk";
import { parseOpenInput, type OpenHostContext } from "@ipab/open-sdk";
import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { testcaseType } from "@ipab/testlab/case";
import { viewer } from "../shared/viewer.js";
import { testcaseApp, testcaseMcpApp, testcaseWeb } from "./app.js";
import { prepareCase } from "./prepare.js";

declare const ipab: OpenHostContext;

export type ViewerRoute =
  | { readonly mode: "folder"; readonly folder: string }
  | { readonly mode: "cid"; readonly bundleCid: string }
  | { readonly mode: "source"; readonly source: string };

export function resolveViewerRoute(argv: readonly string[]): ViewerRoute {
  const args = argv.filter((value) => value !== "--no-open");
  const folder =
    args.length === 2 && args[0] === "--folder" ? args[1] : undefined;
  if (folder !== undefined) {
    return { mode: "folder", folder };
  }
  if (args.length !== 1 || args[0] === "--folder") {
    throw new Error(
      "Expected one case Bundle CID or folder, or --folder PATH.",
    );
  }
  const source = args[0]!;
  try {
    const parsed = parseOpenInput([source]);
    return { mode: "cid", bundleCid: parsed.bundleCid };
  } catch {
    return { mode: "source", source };
  }
}

void (async () => {
  const rawArgs = process.argv.slice(2);
  const route = resolveViewerRoute(rawArgs);
  if (route.mode === "cid") {
    const app = await runMcpApp({
      context: ipab,
      app: testcaseApp,
      mcpApp: testcaseMcpApp,
      web: (session) => testcaseWeb(session, ipab),
      argv: rawArgs,
    });
    await app.closed;
    return;
  }
  await runBundleViewer({
    context: ipab,
    ...(route.mode === "folder"
      ? { folder: route.folder }
      : { source: route.source }),
    schema: testcaseType,
    viewer,
    prepareData: prepareCase,
    frontendRoot: "resources/web",
  });
})().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
