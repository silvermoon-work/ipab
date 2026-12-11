import type { BundleType } from "@ipab/bundle/data";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
} from "@ipab/open-sdk";
import { createMcpAppServer, defineMcpApp } from "@ipab/open-sdk/mcp-apps";
import { z } from "zod";
import templateSchema from "../../schemas/template.json" with { type: "json" };
import {
  isTemplateBundleViewData,
  orderedParameterNames,
  type TemplateBundleViewData,
} from "../shared/model.js";
import { loadTemplateBundle } from "./load.js";

export { supportedTypes } from "@ipab/open-sdk";

export const VIEWER_RESOURCE_URI = "ui://ipab-template-viewer/viewer" as const;
export const MCP_VIEWER_ASSET_PATH = "resources/mcp/viewer.html" as const;

export const templateBundleType: BundleType = templateSchema;

export const templateViewDataModel = defineModel<TemplateBundleViewData>({
  parse(value) {
    if (!isTemplateBundleViewData(value)) {
      throw new Error("Invalid template viewer payload.");
    }
    return value;
  },
});

const emptyInputSchema = z.object({}).strict();

export const templateFormat = defineFormat<TemplateBundleViewData>({
  type: templateBundleType,
  model: templateViewDataModel,
  load: (bundle, options) => loadTemplateBundle(bundle, options),
});

export const readTemplate = defineAction({
  kind: "read",
  model: templateViewDataModel,
  input: emptyInputSchema,
  output: templateViewDataModel,
  run: ({ model }) => model,
});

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

function fallbackMcpViewerHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    '<head><meta charset="UTF-8"><title>IPAB Template Viewer</title></head>',
    '<body><div id="ipab-mcp-viewer"></div></body>',
    "</html>",
  ].join("");
}

export const templateMcpApp = defineMcpApp<
  TemplateBundleViewData,
  { readonly read_template: typeof readTemplate }
>({
  serverInfo: { name: "ipab-template-viewer", version: "0.0.0" },
  views: [
    {
      resourceUri: VIEWER_RESOURCE_URI,
      name: "viewer",
      description:
        "Read-only interactive IPAB Project Template viewer with live Liquid preview.",
      prefersBorder: true,
      async renderHtml(_session, context) {
        if (!context.readAppAsset) {
          return fallbackMcpViewerHtml();
        }
        const bytes = await context.readAppAsset(
          MCP_VIEWER_ASSET_PATH,
          context.signal ? { signal: context.signal } : undefined,
        );
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "show_template",
      description:
        "Render the read-only IPAB Project Template viewer and return a concise structured summary.",
      inputSchema: emptyInputSchema,
      visibility: ["model", "app"],
      viewUri: VIEWER_RESOURCE_URI,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(_input, { session, signal }) {
        const data = await session.invoke("read_template", {}, signal);
        const { text, structuredContent } = summarizeTemplate(
          data,
          session.bundle.cid,
          session.revision,
        );
        return {
          content: [{ type: "text", text }],
          structuredContent,
        };
      },
    },
    {
      name: "read_template",
      description:
        "Read the validated Project Template definition and project files.",
      inputSchema: emptyInputSchema,
      visibility: ["model", "app"],
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(_input, { session, signal }) {
        const data = await session.invoke("read_template", {}, signal);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: { model: data },
        };
      },
    },
  ],
  lifecycleTools: {
    stateToolName: "session_state",
    exposeWriteLifecycle: false,
  },
});

export const templateEditor = defineEditor({
  id: "template",
  model: templateViewDataModel,
  formats: [templateFormat],
  actions: { read_template: readTemplate },
  mcp: (session) => createMcpAppServer(templateMcpApp, session),
});

export const templateApp = defineOpenApp({
  editors: [templateEditor],
});
