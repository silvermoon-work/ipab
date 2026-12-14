import { parseData } from "@ipab/bundle/data";
import {
  defineViewer,
  readOpenFile,
  type SchemaParser,
  type ViewerCodec,
  type ViewerQuery,
} from "@ipab/open-sdk/viewer";
import { testcaseType } from "@ipab/testlab/case";
import { z } from "zod";
import type { CaseViewData } from "../shared/model.js";
import { prepareCase } from "./prepare.js";

export { supportedTypes } from "@ipab/open-sdk/viewer";

export const VIEWER_RESOURCE_URI = "ui://ipab-testcase-viewer/viewer" as const;
export const MCP_VIEWER_ASSET_PATH = "resources/mcp/viewer.html" as const;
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

export const caseViewDataModel: SchemaParser<CaseViewData> = {
  parse: (value) => caseViewDataSchema.parse(value) as CaseViewData,
};

const emptyInputSchema = z.object({}).strict();

export const testcaseCodec: ViewerCodec<CaseViewData> = {
  type: testcaseType,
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
};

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

export const showTestcaseQuery: ViewerQuery<
  CaseViewData,
  Record<string, never>
> = {
  description:
    "Render the read-only Testlab test case viewer and return a concise structured summary.",
  input: emptyInputSchema,
  viewUri: VIEWER_RESOURCE_URI,
  execute(model) {
    const { text, structuredContent } = summarizeCase(model, "", 0);
    return {
      content: [{ type: "text", text }],
      structuredContent: { ...structuredContent, summary: text },
    };
  },
};

export const readTestcaseQuery: ViewerQuery<
  CaseViewData,
  Record<string, never>
> = {
  description:
    "Read the complete validated Testlab test case and inert assertion source without executing code.",
  input: emptyInputSchema,
  execute: (model) => ({
    content: [],
    structuredContent: {
      testcase: model.testcase,
      assertionSource: model.assertionSource,
    },
  }),
};

export const testcaseViewer = defineViewer<CaseViewData>({
  name: "ipab-testcase-viewer",
  version: "0.0.0",
  model: caseViewDataModel,
  codecs: [testcaseCodec],
  queries: {
    show_testcase: showTestcaseQuery,
    read_testcase: readTestcaseQuery,
  },
  views: [
    {
      resourceUri: VIEWER_RESOURCE_URI,
      name: "viewer",
      description:
        "Read-only interactive Testlab case viewer showing topology, steps, and inert assertion source.",
      entry: MCP_VIEWER_ASSET_PATH,
    },
  ],
});
