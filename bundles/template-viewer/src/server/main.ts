import { runBundleViewer } from "@ipab/bundle-viewer-sdk";
import schema from "../../schemas/template.json" with { type: "json" };
import { viewer } from "../shared/viewer.js";
import {
  createTemplatePreparer,
  resolveTemplateSource,
  type TemplateViewerContext,
} from "./load.js";

declare const ipab: TemplateViewerContext &
  Parameters<typeof runBundleViewer>[0]["context"];

void (async () => {
  const source = await resolveTemplateSource(process.argv.slice(2));
  await runBundleViewer({
    context: ipab,
    ...source,
    schema,
    viewer,
    prepareData: createTemplatePreparer(source, ipab),
    frontendRoot: "resources/web",
  });
})().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
