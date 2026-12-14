import type { BundleType } from "@ipab/bundle/data";
import {
  defineViewer,
  type SchemaParser,
  type ViewerCodec,
  type ViewerQuery,
} from "@ipab/open-sdk/viewer";
import { z } from "zod";
import templateSchema from "../../schemas/template.json" with { type: "json" };
import {
  isTemplateBundleViewData,
  orderedParameterNames,
  type TemplateBundleViewData,
} from "../shared/model.js";
import { loadTemplateBundle } from "./load.js";

export { supportedTypes } from "@ipab/open-sdk/viewer";

export const VIEWER_RESOURCE_URI = "ui://ipab-template-viewer/viewer" as const;
export const MCP_VIEWER_ASSET_PATH = "resources/mcp/viewer.html" as const;

export const templateBundleType: BundleType = templateSchema;

export const templateViewDataModel: SchemaParser<TemplateBundleViewData> = {
  parse(value) {
    if (!isTemplateBundleViewData(value)) {
      throw new Error("Invalid template viewer payload.");
    }
    return value;
  },
};

const emptyInputSchema = z.object({}).strict();

export const templateCodec: ViewerCodec<TemplateBundleViewData> = {
  type: templateBundleType,
  load: (bundle, ctx) => loadTemplateBundle(bundle, ctx),
};

export function summarizeTemplate(
  data: TemplateBundleViewData,
  bundleCid: string,
  revision: number,
): {
  readonly text: string;
  readonly structuredContent: Record<string, unknown>;
} {
  const parameterNames = orderedParameterNames(data.definition);
  const liquidCount = data.files.filter((file) => file.isLiquid).length;
  const text = [
    `Template: ${data.title}`,
    `Bundle CID: ${bundleCid}`,
    `Mode: read-only (revision ${String(revision)})`,
    `Parameters (${String(parameterNames.length)}): ${parameterNames.join(", ")}`,
    `Files (${String(data.files.length)}, ${String(liquidCount)} Liquid): ${data.files.map((file) => file.outputPath).join(", ")}`,
  ].join("\n");

  const structuredContent: Record<string, unknown> = {
    title: data.title,
    bundleCid,
    revision,
    readOnly: true,
    parameterNames,
    fileCount: data.files.length,
    liquidCount,
    model: data,
  };
  return { text, structuredContent };
}

export const showTemplateQuery: ViewerQuery<
  TemplateBundleViewData,
  Record<string, never>
> = {
  description:
    "Render the read-only IPAB Project Template viewer and return a concise structured summary.",
  input: emptyInputSchema,
  viewUri: VIEWER_RESOURCE_URI,
  execute(model) {
    const { text, structuredContent } = summarizeTemplate(
      model,
      model.cid ?? "",
      0,
    );
    return {
      content: [{ type: "text", text }],
      structuredContent: { ...structuredContent, summary: text },
    };
  },
};

export const readTemplateQuery: ViewerQuery<
  TemplateBundleViewData,
  Record<string, never>
> = {
  description:
    "Read the validated Project Template definition and project files.",
  input: emptyInputSchema,
  execute: (model) => ({ content: [], structuredContent: { model } }),
};

export const templateViewer = defineViewer<TemplateBundleViewData>({
  name: "ipab-template-viewer",
  version: "0.0.0",
  model: templateViewDataModel,
  codecs: [templateCodec],
  queries: {
    show_template: showTemplateQuery,
    read_template: readTemplateQuery,
  },
  views: [
    {
      resourceUri: VIEWER_RESOURCE_URI,
      name: "viewer",
      description:
        "Read-only interactive IPAB Project Template viewer with live Liquid preview.",
      entry: MCP_VIEWER_ASSET_PATH,
    },
  ],
});
