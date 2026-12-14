import type { VfsNode } from "@ipab/app-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createHostStorage,
  createOpenSession,
  defineEditor,
  type OpenHostContext,
} from "../src/index.js";
import {
  createEditorMcpServer,
  createEmbeddedViewRegistry,
  createEmbeddedViewTool,
  DEFAULT_EMBEDDED_VIEW_TOOL_NAME,
  DEFAULT_MAX_EMBEDDED_VIEW_BYTES,
  EMBEDDED_VIEW_CHILD_CSP,
  EMBEDDED_VIEW_PROTOCOL,
  injectEmbeddedViewCsp,
  MAX_EMBEDDED_VIEW_BYTES_CAP,
  normalizeEmbeddedViewEntry,
  validateEmbeddedViewCid,
  wrapEmbeddedViewModule,
} from "../src/mcp-apps/index.js";
import {
  connectEmbeddedView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
  EMBEDDED_VIEW_PROTOCOL as VIEW_EMBEDDED_VIEW_PROTOCOL,
  type EmbeddedViewContainerLike,
  type EmbeddedViewDocumentLike,
  type EmbeddedViewIframeLike,
  type EmbeddedViewWindowLike,
  type McpAppMessageEventLike,
} from "../src/mcp-apps/view.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const VIEWER_CID =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

function fileStream(text: string): ReadableStream<Uint8Array> {
  return ReadableStream.from([Buffer.from(text, "utf8")]);
}

describe("@ipab/open-sdk embedded view integration", { tags: ["unit"] }, () => {
  it("re-exports server and browser embedded view symbols", () => {
    expect(EMBEDDED_VIEW_PROTOCOL).toBe("ipab.embedded-view/v1");
    expect(VIEW_EMBEDDED_VIEW_PROTOCOL).toBe(EMBEDDED_VIEW_PROTOCOL);
    expect(DEFAULT_EMBEDDED_VIEW_TOOL_NAME).toBe("ipab_embedded_view_load");
    expect(DEFAULT_MAX_EMBEDDED_VIEW_BYTES).toBe(512 * 1024);
    expect(MAX_EMBEDDED_VIEW_BYTES_CAP).toBe(768 * 1024);
    expect(EMBEDDED_VIEW_CHILD_CSP).toContain("connect-src 'none'");
    expect(typeof createEmbeddedViewTool).toBe("function");
    expect(typeof injectEmbeddedViewCsp).toBe("function");
    expect(typeof wrapEmbeddedViewModule).toBe("function");
    expect(typeof validateEmbeddedViewCid).toBe("function");
    expect(typeof normalizeEmbeddedViewEntry).toBe("function");
    expect(typeof detectEmbeddedViewSupport).toBe("function");
    expect(typeof connectEmbeddedView).toBe("function");
  });

  it("wires embeddedViews into defineEditor + createEditorMcpServer, exposes _meta.ui.assetEntry, and isolates lifecycle", async () => {
    const modelSchema = z.object({ title: z.string() });
    const noteType = { contentType: "application/json" };

    const editor = defineEditor({
      name: "embedded-view-test",
      version: "1.0.0",
      model: modelSchema,
      codecs: [
        {
          type: noteType,
          async load(bundle) {
            const stream = await bundle.readFile("entry.json");
            const chunks: Uint8Array[] = [];
            for await (const chunk of stream) chunks.push(chunk);
            return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              title: string;
            };
          },
          save: (value) => ({
            "entry.json": Buffer.from(JSON.stringify(value)),
          }),
        },
      ],
      queries: {
        read: {
          description: "Read current model",
          input: z.object({}).strict(),
          execute: (model) => ({
            content: [],
            structuredContent: { ...model },
          }),
        },
      },
      views: [
        {
          resourceUri: "ui://embedded-view-test/main",
          name: "main",
          entry: "resources/mcp/main.html",
        },
      ],
    });

    const hostContext: OpenHostContext = {
      abiVersion: 1,
      appCid: BUNDLE_CID,
      capabilities: new Set(["channels", "open-session"]),
      get: vi.fn((cid: string, path?: string): Promise<VfsNode> => {
        if (path === undefined) {
          return Promise.resolve({
            type: "directory",
            cid,
            entries: [
              { name: ".bundle.yaml", type: "file", cid },
              { name: "type.json", type: "file", cid },
              { name: "entry.json", type: "file", cid },
            ],
          });
        }
        if (cid === BUNDLE_CID && path === ".bundle.yaml") {
          return Promise.resolve({
            type: "file",
            cid,
            content: fileStream(
              "title: Demo\ndescription: Test\nentry: entry.json\ntype: type.json\n",
            ),
          });
        }
        if (cid === BUNDLE_CID && path === "type.json") {
          return Promise.resolve({
            type: "file",
            cid,
            content: fileStream(JSON.stringify(noteType)),
          });
        }
        if (cid === BUNDLE_CID && path === "entry.json") {
          return Promise.resolve({
            type: "file",
            cid,
            content: fileStream(JSON.stringify({ title: "Demo" })),
          });
        }
        if (cid === VIEWER_CID && path === "viewer.mjs") {
          const src =
            "ipabEmbeddedView.connect(({ container, payload }) => { container.textContent = String(payload); });";
          return Promise.resolve({
            type: "file",
            cid,
            content: fileStream(src),
          });
        }
        return Promise.reject(new Error(`Not found: ${cid}/${path}`));
      }),
      put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
      openChannel: vi.fn(),
      beginOpenSession: vi.fn(async () => {}),
      cancelOpenSession: vi.fn(async () => {}),
      deriveBundle: vi.fn(() => Promise.resolve(BUNDLE_CID)),
      submitBundleResult: vi.fn(async () => {}),
    };

    const storage = createHostStorage(hostContext);
    const session = await createOpenSession({
      editor,
      storage,
      bundleCid: BUNDLE_CID,
    });

    const closeSpy = vi.spyOn(session, "close");
    const abortSpy = vi.spyOn(session, "abort");

    const registry = createEmbeddedViewRegistry([
      { cid: VIEWER_CID, entry: "viewer.mjs" },
    ]);

    const server = createEditorMcpServer(editor, session, {
      readAppAsset: () =>
        Promise.resolve(
          new TextEncoder().encode("<html><body>container</body></html>"),
        ),
      embeddedViews: {
        context: hostContext,
        registry,
      },
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    await mcpClient.connect(clientTransport);

    // Verify view.entry is propagated to resource _meta.ui.assetEntry
    const listedResources = await mcpClient.listResources();
    const mainResource = listedResources.resources.find(
      (r) => r.uri === "ui://embedded-view-test/main",
    );
    expect(mainResource).toBeDefined();
    expect(
      (mainResource?._meta as { ui?: { assetEntry?: string } } | undefined)?.ui
        ?.assetEntry,
    ).toBe("resources/mcp/main.html");

    const loaded = await mcpClient.callTool({
      name: DEFAULT_EMBEDDED_VIEW_TOOL_NAME,
      arguments: { cid: VIEWER_CID, entry: "viewer.mjs" },
    });
    expect(loaded.isError).not.toBe(true);
    const sc = loaded.structuredContent as Record<string, unknown>;
    expect(sc["protocol"]).toBe(EMBEDDED_VIEW_PROTOCOL);
    expect(sc["html"]).toContain('<script type="module">');

    // Now exercise createEmbeddedViewHost error + unmount + dispose and ensure session close/abort are NEVER called
    const listeners = new Set<(e: McpAppMessageEventLike) => void>();
    const win: EmbeddedViewWindowLike = {
      addEventListener(_t, l) {
        listeners.add(l);
      },
      removeEventListener(_t, l) {
        listeners.delete(l);
      },
    };
    const doc: EmbeddedViewDocumentLike = {
      createElement(): EmbeddedViewIframeLike {
        return {
          contentWindow: { postMessage: vi.fn() },
          style: { width: "", height: "", border: "", display: "" },
          srcdoc: "",
          setAttribute: vi.fn(),
          remove: vi.fn(),
        };
      },
    };
    const container: EmbeddedViewContainerLike = {
      appendChild: vi.fn(),
    };

    const viewHost = createEmbeddedViewHost({
      client: {
        hostCapabilities: { embeddedViews: { srcdoc: true } },
        callTool: async (name, args) => {
          const res = await mcpClient.callTool({ name, arguments: args });
          return CallToolResultSchema.parse(res);
        },
      },
      container,
      window: win,
      document: doc,
    });

    // Authorized mount
    await viewHost.mount({ cid: VIEWER_CID, entry: "viewer.mjs" });
    expect(viewHost.state.status).toBe("mounting");

    // Unauthorized mount -> local error only
    await viewHost.mount({ cid: BUNDLE_CID, entry: "entry.json" });
    expect(viewHost.state.status).toBe("error");

    viewHost.unmount();
    viewHost.dispose();

    expect(closeSpy).not.toHaveBeenCalled();
    expect(abortSpy).not.toHaveBeenCalled();
    expect(session.status).toBe("open");

    // Passing embeddedViews without context must throw
    expect(() =>
      createEditorMcpServer(editor, session, {
        embeddedViews: registry,
      }),
    ).toThrow("embeddedViews.context is required");

    // Custom toolName & maxBytes are forwarded cleanly
    const customServer = createEditorMcpServer(editor, session, {
      embeddedViews: {
        context: hostContext,
        registry,
        toolName: "custom_embedded_load",
        maxBytes: 64 * 1024,
      },
    });
    const [customClientT, customServerT] = InMemoryTransport.createLinkedPair();
    await customServer.connect(customServerT);
    const customClient = new Client({ name: "custom-ev", version: "1.0.0" });
    await customClient.connect(customClientT);
    const customTools = await customClient.listTools();
    expect(customTools.tools.map((t) => t.name)).toContain(
      "custom_embedded_load",
    );
    await customClient.close();
    await customServer.close();

    await mcpClient.close();
    await server.close();
  });
});
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
