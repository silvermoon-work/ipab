import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { parseData } from "@ipab/bundle/data";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  readOpenFile,
  type OpenHostContext,
  type OpenSession,
  type OpenWebInterface,
} from "@ipab/open-sdk";
import {
  createAppAssetReader,
  createMcpAppServer,
  defineMcpApp,
  type ReadAppAsset,
} from "@ipab/open-sdk/mcp-apps";
import { testcaseType } from "@ipab/testlab/case";
import { defineWebAppMethod, type JsonValue } from "@ipab/web-app-sdk";
import { z } from "zod";
import {
  CASE_WEB_STATE_ID,
  CASE_WEB_VIEWER_PREFIX,
  type CaseViewData,
} from "../shared/model.js";
import { CaseViewer } from "../shared/viewer.js";
import { prepareCase } from "./prepare.js";

export { supportedTypes } from "@ipab/open-sdk";

export const VIEWER_RESOURCE_URI = "ui://ipab-testcase-viewer/viewer" as const;
export const MCP_VIEWER_ASSET_PATH = "resources/mcp/viewer.html" as const;
const WEB_TEMPLATE_ASSET_PATH = "resources/web/index.html" as const;
const VIEWER_MARKER = "<!--ipab:viewer-->";
const STATE_MARKER = "<!--ipab:state-->";
const MAX_ENTRY_BYTES = 1024 * 1024;

const retrySchema = z
  .object({
    timeout: z.number(),
    interval: z.number().optional(),
  })
  .strict();

const runStepSchema = z
  .object({
    id: z.string(),
    client: z.string(),
    run: z.string(),
    timeout: z.number().optional(),
    retry: retrySchema.optional(),
    expected: z.string(),
    assert: z.array(z.string()),
  })
  .strict();

const copyStepSchema = z
  .object({
    id: z.string(),
    copy: z.object({ from: z.string(), to: z.string() }).strict(),
    expected: z.string(),
    assert: z.array(z.string()),
  })
  .strict();

const topologySchema = z
  .object({
    clients: z.array(z.string()),
    networks: z.record(
      z.string(),
      z.object({ clients: z.array(z.string()) }).strict(),
    ),
  })
  .strict();

export const testcaseSchema = z
  .object({
    version: z.literal(1),
    title: z.string(),
    topology: topologySchema,
    assertions: z.string(),
    timeout: z.number().optional(),
    assertionTimeout: z.number().optional(),
    maxOutput: z.number().optional(),
    steps: z.array(z.union([runStepSchema, copyStepSchema])),
  })
  .strict();

export const caseViewDataSchema = z
  .object({
    testcase: testcaseSchema,
    assertionSource: z.string(),
  })
  .strict();

export const caseViewDataModel = defineModel<CaseViewData>({
  parse: (value) => caseViewDataSchema.parse(value) as CaseViewData,
});

const emptyInputSchema = z.object({}).strict();

export const testcaseFormat = defineFormat<CaseViewData>({
  type: testcaseType,
  model: caseViewDataModel,
  async load(bundle, { signal }) {
    const activeSignal = signal ?? new AbortController().signal;
    activeSignal.throwIfAborted();
    const readOptions = { signal: activeSignal };
    const entryStream = await bundle.readFile(
      bundle.manifest.entry,
      readOptions,
    );
    const entryBytes = await readOpenFile(
      entryStream,
      MAX_ENTRY_BYTES,
      activeSignal,
    );
    activeSignal.throwIfAborted();
    const raw = parseData(entryBytes, bundle.type.contentType);
    return caseViewDataModel.parse(
      await prepareCase(raw, {
        signal: activeSignal,
        readFile: (path) => bundle.readFile(path, readOptions),
      }),
    );
  },
});

export const readCase = defineAction({
  kind: "read",
  model: caseViewDataModel,
  input: emptyInputSchema,
  output: caseViewDataModel,
  run: ({ model }) => model,
});

export function summarizeCase(
  data: CaseViewData,
  bundleCid: string,
  revision: number,
): {
  readonly text: string;
  readonly structuredContent: Record<string, unknown>;
} {
  const { testcase, assertionSource } = data;
  const clients = testcase.topology.clients;
  const networkNames = Object.keys(testcase.topology.networks);
  const assertionNames = [
    ...new Set(testcase.steps.flatMap((step) => step.assert)),
  ];
  const stepLines = testcase.steps.map((step, index) => {
    const target =
      "run" in step ? step.client : `${step.copy.from} -> ${step.copy.to}`;
    return `  ${String(index + 1)}. ${step.id} (${target}): ${step.expected}`;
  });
  const text = [
    `Test Case: ${testcase.title}`,
    `Bundle CID: ${bundleCid}`,
    `Mode: read-only (revision ${String(revision)})`,
    `Topology: ${String(clients.length)} clients [${clients.join(", ")}], ${String(networkNames.length)} networks [${networkNames.join(", ") || "none"}]`,
    `Steps (${String(testcase.steps.length)}):`,
    ...stepLines,
    `Assertions: ${testcase.assertions} (${assertionNames.join(", ")})`,
  ].join("\n");

  const structuredContent: Record<string, unknown> = {
    title: testcase.title,
    bundleCid,
    revision,
    readOnly: true,
    topology: testcase.topology,
    stepCount: testcase.steps.length,
    assertions: testcase.assertions,
    assertionNames,
    testcase,
    assertionSource,
  };
  return { text, structuredContent };
}

function fallbackMcpViewerHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    '<head><meta charset="UTF-8"><title>IPAB Test Case Viewer</title></head>',
    '<body><div id="ipab-mcp-viewer"></div></body>',
    "</html>",
  ].join("");
}

export const testcaseMcpApp = defineMcpApp<
  CaseViewData,
  { readonly read_case: typeof readCase }
>({
  serverInfo: { name: "ipab-testcase-viewer", version: "0.0.0" },
  views: [
    {
      resourceUri: VIEWER_RESOURCE_URI,
      name: "viewer",
      description:
        "Read-only interactive Testlab case viewer showing topology, steps, and inert assertion source.",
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
      name: "show_testcase",
      description:
        "Render the read-only Testlab test case viewer and return a concise structured summary.",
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
        const data = await session.invoke("read_case", {}, signal);
        const { text, structuredContent } = summarizeCase(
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
      name: "read_testcase",
      description:
        "Read the complete validated Testlab test case and inert assertion source without executing code.",
      inputSchema: emptyInputSchema,
      outputSchema: caseViewDataSchema,
      visibility: ["model", "app"],
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(_input, { session, signal }) {
        const data = await session.invoke("read_case", {}, signal);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: {
            testcase: data.testcase,
            assertionSource: data.assertionSource,
          },
        };
      },
    },
  ],
  lifecycleTools: {
    stateToolName: "session_state",
    exposeWriteLifecycle: false,
  },
});

export function escapeJsonForHtml(source: string): string {
  return source
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

export function renderCaseDocument(
  templateHtml: string,
  data: CaseViewData,
): string {
  if (
    templateHtml.split(VIEWER_MARKER).length !== 2 ||
    templateHtml.split(STATE_MARKER).length !== 2
  ) {
    throw new Error("Frontend requires exactly one viewer and state marker");
  }
  const markup = renderToString(createElement(CaseViewer, data), {
    identifierPrefix: CASE_WEB_VIEWER_PREFIX,
  });
  const stateTag = `<script id="${CASE_WEB_STATE_ID}" type="application/json">${escapeJsonForHtml(JSON.stringify(data))}</script>`;
  return templateHtml
    .replace(STATE_MARKER, () => stateTag)
    .replace(VIEWER_MARKER, () => markup);
}

export function testcaseWeb(
  session: OpenSession<CaseViewData, { readonly read_case: typeof readCase }>,
  options: { readonly readAppAsset: ReadAppAsset } | OpenHostContext,
): OpenWebInterface {
  const readAppAsset: ReadAppAsset =
    "readAppAsset" in options
      ? options.readAppAsset
      : createAppAssetReader(options);
  return {
    frontendRoot: "resources/web",
    handlers: {
      read_case: defineWebAppMethod({
        request: z.null(),
        response: {
          parse: (value) =>
            caseViewDataModel.parse(value) as unknown as JsonValue,
        },
        handle: async (_input, { signal }) =>
          (await session.invoke(
            "read_case",
            {},
            signal,
          )) as unknown as JsonValue,
      }),
    },
    async renderFrontend({ signal }) {
      const [templateBytes, data] = await Promise.all([
        readAppAsset(WEB_TEMPLATE_ASSET_PATH, { signal }),
        session.invoke("read_case", {}, signal),
      ]);
      signal.throwIfAborted();
      const template = new TextDecoder("utf-8", { fatal: true }).decode(
        templateBytes,
      );
      return renderCaseDocument(template, data);
    },
  };
}

export const testcaseEditor = defineEditor({
  id: "testcase",
  model: caseViewDataModel,
  formats: [testcaseFormat],
  actions: { read_case: readCase },
  mcp: (session) => createMcpAppServer(testcaseMcpApp, session),
});

export const testcaseApp = defineOpenApp({
  editors: [testcaseEditor],
});
