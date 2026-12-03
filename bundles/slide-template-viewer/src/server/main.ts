import { runBundleViewer } from "@ipab/bundle-viewer";
import { slideTemplateType } from "@ipab/slides-spec";
import { viewer } from "../shared/viewer.js";
import { prepareTemplate } from "./prepare.js";

declare const ipab: Parameters<typeof runBundleViewer>[0]["context"];

void (async () => {
  const args = process.argv.slice(2).filter((value) => value !== "--no-open");
  const folder =
    args.length === 2 && args[0] === "--folder" ? args[1] : undefined;
  if (!folder && (args.length !== 1 || args[0] === "--folder")) {
    throw new Error(
      "Expected one slide-template Bundle CID or folder, or --folder PATH.",
    );
  }
  await runBundleViewer({
    context: ipab,
    ...(folder ? { folder } : { source: args[0]! }),
    schema: slideTemplateType,
    viewer,
    prepareData: prepareTemplate,
    frontendRoot: "resources/web",
  });
})().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
