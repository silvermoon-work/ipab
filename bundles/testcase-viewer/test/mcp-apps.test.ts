import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import {
  createOpenSession,
  type OpenBundleReader,
  type OpenSession,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createViewerMcpServer,
  MCP_APPS_MIME_TYPE,
  type CreateMcpAppServerOptions,
} from "@ipab/open-sdk/mcp-apps";
import { testcaseType, type TestCase } from "@ipab/testlab/case";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test, vi } from "vitest";
import {
  MCP_VIEWER_ASSET_PATH,
  summarizeCase,
  supportedTypes,
  testcaseCodec,
  testcaseViewer,
  VIEWER_RESOURCE_URI,
} from "../src/server/app.js";
import type { CaseViewData } from "../src/shared/model.js";
import { testcase } from "./prepare.test.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_SOURCE =
  'export function same(ctx) { return ctx.stdout === "one"; }\n// </script><script>alert(1)</script>';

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
    submit() {
      return Promise.resolve();
    },
  };
}

async function connectMcp(
  session: OpenSession<CaseViewData>,
  options?: CreateMcpAppServerOptions,
) {
  const server = createViewerMcpServer(testcaseViewer, session, options);
  const client = new Client({
    name: "testcase-viewer-mcp-test",
    version: "1.0.0",
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  return {
    server,
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe(
  "TC-23: testcase-viewer read-only OpenSession & MCP Apps contract",
  {
    tags: ["unit"],
  },
  () => {
    test("exposes only read-only viewer tools, ui:// viewer resource, and rejects writes", async () => {
      expect("save" in testcaseCodec).toBe(false);
      const declaredTypes = await supportedTypes(testcaseViewer);
      expect(declaredTypes).toHaveLength(1);
      const storage = await createMemoryStorage();
      const session = await createOpenSession({
        editor: testcaseViewer,
        bundleCid: SAMPLE_CID,
        storage,
        readOnly: true,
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

      const mcp = await connectMcp(session, { readAppAsset });

      try {
        const { tools } = await mcp.client.listTools();
        const toolNames = tools.map((tool) => tool.name);
        expect(toolNames).toEqual([
          "show_testcase",
          "read_testcase",
          "session_state",
          "close",
        ]);
        expect(toolNames).not.toContain("save");
        expect(toolNames).not.toContain("session_suspend");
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

        const { resources } = await mcp.client.listResources();
        expect(resources).toEqual([
          expect.objectContaining({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
          }),
        ]);

        const shown = await mcp.client.callTool({
          name: "show_testcase",
          arguments: {},
        });
        expect(shown.isError).not.toBe(true);
        const shownText = (
          shown.content as Array<{ type: string; text: string }>
        )[0]!.text;
        expect(shownText).toContain("Native shell case");
        expect(shownText).toContain("3 clients [a, b, unused]");
        expect(shownText).toContain("Steps (2):");
        expect(shownText).toContain("assertions.mjs");
        expect(shown.structuredContent).toMatchObject({
          title: "Native shell case",
          revision: 0,
          readOnly: true,
          stepCount: 2,
        });

        const read = await mcp.client.callTool({
          name: "read_testcase",
          arguments: {},
        });
        expect(read.isError).not.toBe(true);
        expect(read.structuredContent).toEqual({
          testcase: testcase(),
          assertionSource: SAMPLE_SOURCE,
        });

        const state = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(state.isError).not.toBe(true);
        expect(state.structuredContent).toMatchObject({
          meta: {
            status: "open",
            bundle: {
              cid: SAMPLE_CID,
            },
          },
        });
        const meta = (
          state.structuredContent as { meta: Record<string, unknown> }
        ).meta;
        expect("dirty" in meta).toBe(false);
        expect("confirmedCid" in meta).toBe(false);
        expect("pendingDraft" in meta).toBe(false);

        const resource = await mcp.client.readResource({
          uri: VIEWER_RESOURCE_URI,
        });
        expect(readAppAsset).toHaveBeenCalledTimes(1);
        expect(resource.contents).toEqual([
          expect.objectContaining({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
            text: expect.stringContaining("ipab-mcp-viewer") as unknown,
            _meta: {
              ui: {
                assetEntry: "resources/mcp/viewer.html",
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

        const saveAttempt = await mcp.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(saveAttempt.isError).toBe(true);

        const checkpointAttempt = await mcp.client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(checkpointAttempt.isError).toBe(true);

        await expect(session.apply("update_case", {})).rejects.toThrow();
        await expect(session.save()).rejects.toThrow();
      } finally {
        await mcp.close();
        await session.close();
      }
    });

    test("requires readAppAsset to render view and summarizes empty networks", async () => {
      const emptyNetCase = testcase();
      emptyNetCase.topology.networks = {};
      const storage = await createMemoryStorage(emptyNetCase);
      const session = await createOpenSession({
        editor: testcaseViewer,
        bundleCid: SAMPLE_CID,
        storage,
        readOnly: true,
      });
      const mcp = await connectMcp(session);
      try {
        await expect(
          mcp.client.readResource({
            uri: VIEWER_RESOURCE_URI,
          }),
        ).rejects.toThrow(/App asset reader is required/);
        const summary = summarizeCase(session.model, SAMPLE_CID, 0);
        expect(summary.text).toContain("0 networks [none]");
      } finally {
        await mcp.close();
        await session.close();
      }
    });

    test("verifies prebuilt inline resources/mcp/viewer.html and single-track ipab.yaml", async () => {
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
      expect(yaml).toMatch(/- mcp/);
      expect(yaml).not.toMatch(/- web/);
    });
  },
);
