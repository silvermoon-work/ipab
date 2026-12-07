import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import {
  createOpenSession,
  startOpenApp,
  type OpenBundleReader,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createMcpAppServer,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import { testcaseType, type TestCase } from "@ipab/testlab/case";
import { describe, expect, test, vi } from "vitest";
import {
  MCP_VIEWER_ASSET_PATH,
  renderCaseDocument,
  summarizeCase,
  testcaseApp,
  testcaseFormat,
  testcaseMcpApp,
  testcaseWeb,
  VIEWER_RESOURCE_URI,
} from "../src/server/app.js";
import { resolveViewerRoute } from "../src/server/main.js";
import { CASE_WEB_STATE_ID } from "../src/shared/model.js";
import { testcase } from "./prepare.test.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_SOURCE =
  'export function same(ctx) { return ctx.stdout === "one"; }\n// </script><script>alert(1)</script>';

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export async function mcpPost(
  url: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  const contentType = response.headers.get("content-type") ?? "";
  const body = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = body
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`Missing SSE data line: ${body}`);
    return JSON.parse(dataLine.slice("data:".length).trim()) as JsonRpcResponse;
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function createMemoryStorage(
  caseValue: TestCase = testcase(),
  assertionSource: string = SAMPLE_SOURCE,
): Promise<OpenStorage> {
  const typeCid = (await encodeSchema(testcaseType)).cid.toString();
  const files: Record<string, string> = {
    "testcase.json": JSON.stringify(caseValue),
    [caseValue.assertions]: assertionSource,
  };
  const bundle: OpenBundleReader = {
    cid: SAMPLE_CID,
    typeCid,
    type: structuredClone(testcaseType),
    manifest: {
      entry: "testcase.json",
      type: ".bundle-type.yaml",
      title: caseValue.title,
      description: "Testlab case fixture",
    },
    files: Object.keys(files),
    readFile(path) {
      const content = files[path];
      if (content === undefined) {
        return Promise.reject(new Error(`Missing fixture file: ${path}`));
      }
      return Promise.resolve(streamOf(content));
    },
  };
  return {
    open(cid) {
      if (cid !== SAMPLE_CID) {
        return Promise.reject(new Error(`Unexpected CID: ${cid}`));
      }
      return Promise.resolve(bundle);
    },
    save() {
      return Promise.reject(new Error("Read-only viewer must not save"));
    },
    checkpoint() {
      return Promise.reject(new Error("Read-only viewer must not checkpoint"));
    },
    submit() {
      return Promise.reject(new Error("Read-only viewer must not submit"));
    },
  };
}

describe(
  "TC-23: testcase-viewer read-only OpenSession & MCP Apps contract",
  {
    tags: ["unit"],
  },
  () => {
    test("exposes only read-only tools, ui:// viewer resource, and rejects writes", async () => {
      expect("save" in testcaseFormat).toBe(false);
      const storage = await createMemoryStorage();
      const session = await createOpenSession({
        app: testcaseApp,
        bundleCid: SAMPLE_CID,
        storage,
      });
      expect(session.readOnly).toBe(true);

      const readAppAsset = vi.fn((path: string) => {
        expect(path).toBe(MCP_VIEWER_ASSET_PATH);
        return Promise.resolve(
          new TextEncoder().encode(
            '<!doctype html><html><body><div id="ipab-mcp-viewer"></div></body></html>',
          ),
        );
      });

      const app = await startOpenApp({
        context: {
          appCid: SAMPLE_CID,
          readFile: () => Promise.reject(new Error("Unused")),
        },
        bundleCid: SAMPLE_CID,
        mcp: () =>
          createMcpAppServer(testcaseMcpApp, session, { readAppAsset }),
        onDescriptor: () => {},
      });
      const mcpUrl = app.descriptor.interfaces.mcp!.url;

      try {
        const toolsRpc = await mcpPost(mcpUrl, "tools/list", {});
        const tools = toolsRpc.result!["tools"] as Array<{
          name: string;
          _meta?: Record<string, unknown>;
        }>;
        const toolNames = tools.map((tool) => tool.name);
        expect(toolNames).toEqual([
          "show_testcase",
          "read_testcase",
          "session_state",
        ]);
        expect(toolNames).not.toContain("checkpoint");
        expect(toolNames).not.toContain("finish");
        expect(toolNames).not.toContain("cancel");

        const showTool = tools.find((tool) => tool.name === "show_testcase")!;
        expect(showTool._meta).toEqual({
          ui: {
            resourceUri: VIEWER_RESOURCE_URI,
            visibility: ["model", "app"],
          },
          "ui/resourceUri": VIEWER_RESOURCE_URI,
        });

        const stateTool = tools.find((tool) => tool.name === "session_state")!;
        expect(stateTool._meta).toEqual({
          ui: { visibility: ["app"] },
        });

        const resourcesRpc = await mcpPost(mcpUrl, "resources/list", {});
        expect(resourcesRpc.result!["resources"]).toEqual([
          expect.objectContaining({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
          }),
        ]);

        const shownRpc = await mcpPost(mcpUrl, "tools/call", {
          name: "show_testcase",
          arguments: {},
        });
        const shown = shownRpc.result!;
        expect(shown["isError"]).not.toBe(true);
        const shownText = (
          shown["content"] as Array<{ type: string; text: string }>
        )[0]!.text;
        expect(shownText).toContain("Native shell case");
        expect(shownText).toContain("3 clients [a, b, unused]");
        expect(shownText).toContain("Steps (2):");
        expect(shownText).toContain("assertions.mjs");
        expect(shown["structuredContent"]).toMatchObject({
          title: "Native shell case",
          bundleCid: SAMPLE_CID,
          revision: 0,
          readOnly: true,
          stepCount: 2,
        });

        const readRpc = await mcpPost(mcpUrl, "tools/call", {
          name: "read_testcase",
          arguments: {},
        });
        expect(readRpc.result!["isError"]).not.toBe(true);
        expect(readRpc.result!["structuredContent"]).toEqual({
          testcase: testcase(),
          assertionSource: SAMPLE_SOURCE,
        });

        const stateRpc = await mcpPost(mcpUrl, "tools/call", {
          name: "session_state",
          arguments: {},
        });
        expect(stateRpc.result!["isError"]).not.toBe(true);
        expect(stateRpc.result!["structuredContent"]).toMatchObject({
          readOnly: true,
          revision: 0,
          status: "open",
          bundle: { cid: SAMPLE_CID },
        });

        const resourceRpc = await mcpPost(mcpUrl, "resources/read", {
          uri: VIEWER_RESOURCE_URI,
        });
        expect(readAppAsset).toHaveBeenCalledTimes(1);
        expect(resourceRpc.result!["contents"]).toEqual([
          expect.objectContaining({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
            text: expect.stringContaining("ipab-mcp-viewer") as unknown,
            _meta: {
              ui: {
                csp: {
                  connectDomains: [],
                  resourceDomains: [],
                  frameDomains: [],
                  baseUriDomains: [],
                },
                prefersBorder: true,
              },
            },
          }),
        ]);

        const checkpointAttempt = await mcpPost(mcpUrl, "tools/call", {
          name: "checkpoint",
          arguments: {},
        });
        expect(
          checkpointAttempt.error !== undefined ||
            checkpointAttempt.result?.["isError"] === true,
        ).toBe(true);

        const finishAttempt = await mcpPost(mcpUrl, "tools/call", {
          name: "finish",
          arguments: {},
        });
        expect(
          finishAttempt.error !== undefined ||
            finishAttempt.result?.["isError"] === true,
        ).toBe(true);

        await expect(
          session.invoke("update_case" as never, {} as never),
        ).rejects.toThrow("Unknown action");
        await expect(session.checkpoint()).rejects.toThrow(
          "must not checkpoint",
        );
        await expect(session.finish()).rejects.toThrow("must not submit");
      } finally {
        await app.close();
        await session.close();
      }
    });

    test("renders fallback HTML when readAppAsset is omitted and summarizes empty networks", async () => {
      const emptyNetCase = testcase();
      emptyNetCase.topology.networks = {};
      const storage = await createMemoryStorage(emptyNetCase);
      const session = await createOpenSession({
        app: testcaseApp,
        bundleCid: SAMPLE_CID,
        storage,
      });
      const app = await startOpenApp({
        context: {
          appCid: SAMPLE_CID,
          readFile: () => Promise.reject(new Error("Unused")),
        },
        bundleCid: SAMPLE_CID,
        mcp: () => createMcpAppServer(testcaseMcpApp, session),
        onDescriptor: () => {},
      });
      try {
        const resourceRpc = await mcpPost(
          app.descriptor.interfaces.mcp!.url,
          "resources/read",
          { uri: VIEWER_RESOURCE_URI },
        );
        const contents = resourceRpc.result!["contents"] as Array<{
          text: string;
        }>;
        expect(contents[0]!.text).toContain('id="ipab-mcp-viewer"');
        const summary = summarizeCase(session.model, SAMPLE_CID, 0);
        expect(summary.text).toContain("0 networks [none]");
        // Verify editor.mcp factory works directly as well
        const directServer = testcaseApp.editors[0].mcp!(session);
        expect(directServer).toBeDefined();
        await directServer.close();
      } finally {
        await app.close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-25: routing, CID standalone Web SSR adapter, and prebuilt artifacts",
  {
    tags: ["unit"],
  },
  () => {
    test("routes --folder, local paths, CIDs, and rejects invalid arguments", () => {
      expect(resolveViewerRoute(["--folder", "./case", "--no-open"])).toEqual({
        mode: "folder",
        folder: "./case",
      });
      expect(resolveViewerRoute([SAMPLE_CID, "--no-open"])).toEqual({
        mode: "cid",
        bundleCid: SAMPLE_CID,
      });
      expect(resolveViewerRoute(["./local-case"])).toEqual({
        mode: "source",
        source: "./local-case",
      });
      expect(() => resolveViewerRoute([])).toThrow(
        "Expected one case Bundle CID or folder, or --folder PATH.",
      );
      expect(() => resolveViewerRoute(["--folder"])).toThrow(
        "Expected one case Bundle CID or folder, or --folder PATH.",
      );
      expect(() => resolveViewerRoute(["one", "two"])).toThrow(
        "Expected one case Bundle CID or folder, or --folder PATH.",
      );
    });

    test("renders SSR document with escaped initial state and validates template markers", async () => {
      const template =
        '<!doctype html><html><body><div id="ipab-viewer"><!--ipab:viewer--></div><!--ipab:state--></body></html>';
      const data = { testcase: testcase(), assertionSource: SAMPLE_SOURCE };
      const html = renderCaseDocument(template, data);
      expect(html).toContain("Native shell case");
      expect(html).toContain(`id="${CASE_WEB_STATE_ID}"`);
      expect(html).not.toContain("<!--ipab:viewer-->");
      expect(html).not.toContain("<!--ipab:state-->");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("\\u003c/script\\u003e");
      expect(() => renderCaseDocument("<html></html>", data)).toThrow(
        "Frontend requires exactly one viewer and state marker",
      );

      const storage = await createMemoryStorage();
      const session = await createOpenSession({
        app: testcaseApp,
        bundleCid: SAMPLE_CID,
        storage,
      });
      try {
        const web = testcaseWeb(session, {
          readAppAsset: () =>
            Promise.resolve(new TextEncoder().encode(template)),
        });
        const rendered = await web.renderFrontend!({
          signal: new AbortController().signal,
        });
        expect(rendered).toContain("Native shell case");
        expect(rendered).toContain(`id="${CASE_WEB_STATE_ID}"`);
        const readHandler = web.handlers.read_case!;
        const value = await readHandler.invoke(null, {
          signal: new AbortController().signal,
          emit: () => {},
        });
        expect(value).toEqual(data);

        // Also verify OpenHostContext overload of testcaseWeb
        const hostWeb = testcaseWeb(session, {
          appCid: SAMPLE_CID,
          readFile: () => Promise.resolve(streamOf(template)),
          beginOpenSession: () => Promise.resolve(),
          cancelOpenSession: () => Promise.resolve(),
          deriveBundle: () => Promise.reject(new Error("Read-only")),
          submitBundleResult: () => Promise.reject(new Error("Read-only")),
          inspectBundle: () => Promise.reject(new Error("Unused")),
        });
        const renderedFromHost = await hostWeb.renderFrontend!({
          signal: new AbortController().signal,
        });
        expect(renderedFromHost).toContain("Native shell case");
      } finally {
        await session.close();
      }
    });

    test("verifies prebuilt inline resources/mcp/viewer.html and ipab.yaml resources", async () => {
      const viewerHtmlPath = fileURLToPath(
        new URL(
          "../dist/prepared-app/resources/mcp/viewer.html",
          import.meta.url,
        ),
      );
      const ipabYamlPath = fileURLToPath(
        new URL("../ipab.yaml", import.meta.url),
      );
      const [info, html, yaml] = await Promise.all([
        stat(viewerHtmlPath),
        readFile(viewerHtmlPath, "utf8"),
        readFile(ipabYamlPath, "utf8"),
      ]);
      expect(info.size).toBeGreaterThan(0);
      expect(info.size).toBeLessThan(2 * 1024 * 1024);
      expect(html).toContain('id="ipab-mcp-viewer"');
      expect(html).not.toMatch(/<script\b[^>]*\bsrc=/i);
      expect(html).not.toMatch(/<link\b[^>]*\brel=["']stylesheet["']/i);
      expect(html.match(/<\/script>/gi)?.length).toBe(1);
      expect(safePath("resources/mcp/viewer.html")).toBe(
        "resources/mcp/viewer.html",
      );
      expect(yaml).toMatch(/- web/);
      expect(yaml).toMatch(/- mcp/);
    });
  },
);
