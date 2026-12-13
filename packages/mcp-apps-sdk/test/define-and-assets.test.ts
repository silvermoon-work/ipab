import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { IpabAppContext, VfsNode } from "@ipab/app-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createAppAssetReader,
  createMcpAppServer,
  DEFAULT_MCP_APP_ASSET_ROOT,
  defineMcpApp,
  hasMcpAppsUiCapability,
  IPAB_MCP_CHANNEL_NAME,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeAssetPath,
  normalizeAssetRoot,
  normalizeCsp,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMockContext(
  files: Readonly<Record<string, Uint8Array | "directory">>,
): {
  readonly ctx: IpabAppContext;
  readonly getMock: ReturnType<typeof vi.fn>;
} {
  const getMock = vi.fn((_target: string, path?: string): Promise<VfsNode> => {
    const entry = path !== undefined ? files[path] : undefined;
    if (entry === undefined) {
      return Promise.reject(new Error(`Not found: ${String(path)}`));
    }
    if (entry === "directory") {
      return Promise.resolve({
        type: "directory",
        cid: "bafydir",
        entries: [],
      });
    }
    return Promise.resolve({
      type: "file",
      cid: "bafyfile",
      size: entry.byteLength,
      content: streamFromBytes(entry),
    });
  });

  const ctx: IpabAppContext = {
    abiVersion: 1,
    appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    capabilities: new Set(["vfs", "output", "channels"]),
    get: getMock,
    put: vi.fn(),
    openChannel: vi.fn(),
  };

  return { ctx, getMock };
}

describe(
  "TC-02: defineMcpApp zero-dual-track declarations and Layer 0 asset reader",
  { tags: ["unit"] },
  () => {
    it("declares clean Layer 1 package boundaries with zero Open/Web/Bundle dependencies", async () => {
      const raw = await readFile(resolve(packageRoot, "package.json"), "utf8");
      const manifest = JSON.parse(raw) as {
        name?: string;
        private?: boolean;
        engines?: { node?: string };
        dependencies?: Record<string, string>;
        exports?: Record<string, unknown>;
      };

      expect(manifest.name).toBe("@ipab/mcp-apps-sdk");
      expect(manifest.private).toBe(false);
      expect(manifest.engines?.node).toBe(">=22.20.0");
      expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
        "@ipab/app-sdk",
        "@modelcontextprotocol/sdk",
        "zod",
      ]);
      expect(manifest.exports).toEqual({
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
        "./view": {
          types: "./dist/view.d.ts",
          import: "./dist/view.js",
        },
        "./package.json": "./package.json",
      });

      expect(MCP_APPS_PROTOCOL_VERSION).toBe("2026-01-26");
      expect(MCP_APPS_EXTENSION_ID).toBe("io.modelcontextprotocol/ui");
      expect(MCP_APPS_MIME_TYPE).toBe("text/html;profile=mcp-app");
      expect(IPAB_MCP_CHANNEL_NAME).toBe("ipab.mcp");
      expect(MAX_MCP_APP_ASSET_BYTES).toBe(2 * 1024 * 1024);
    });

    it("normalizes and freezes CSP domains and checks UI capability", () => {
      const empty = normalizeCsp();
      expect(empty).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      });
      expect(Object.isFrozen(empty)).toBe(true);
      expect(Object.isFrozen(empty.connectDomains)).toBe(true);

      const deduped = normalizeCsp({
        connectDomains: ["https://a.example", "https://a.example"],
        resourceDomains: ["https://cdn.example"],
      });
      expect(deduped.connectDomains).toEqual(["https://a.example"]);
      expect(deduped.resourceDomains).toEqual(["https://cdn.example"]);

      expect(
        hasMcpAppsUiCapability({
          extensions: {
            "io.modelcontextprotocol/ui": {
              mimeTypes: ["text/html;profile=mcp-app"],
            },
          },
        }),
      ).toBe(true);
      expect(hasMcpAppsUiCapability(null)).toBe(false);
      expect(hasMcpAppsUiCapability({})).toBe(false);
      expect(hasMcpAppsUiCapability({ extensions: {} })).toBe(false);
      expect(
        hasMcpAppsUiCapability({
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [] } },
        }),
      ).toBe(false);
    });

    it("validates defineMcpApp declarations and allows any non-empty tool name", () => {
      const app = defineMcpApp({
        serverInfo: { name: "demo-app", version: "1.0.0" },
        views: [
          {
            resourceUri: "ui://demo/main",
            name: "Main",
            description: "Main dashboard",
            csp: {
              connectDomains: ["https://api.example", "https://api.example"],
            },
            prefersBorder: false,
            domain: "demo.local",
            permissions: { clipboardRead: {} },
            renderHtml: () => "<html>ok</html>",
          },
        ],
        tools: [
          {
            name: "default_vis",
            description: "Default visibility tool",
            inputSchema: z.object({}).strict(),
            viewUri: "ui://demo/main",
            handler: () => ({ content: [{ type: "text", text: "ok" }] }),
          },
          {
            name: "ipab_custom_model_only",
            description: "Model-only tool",
            inputSchema: z.object({}).strict(),
            visibility: ["model", "model"],
            annotations: { readOnlyHint: true },
            handler: () => ({ content: [{ type: "text", text: "model" }] }),
          },
          {
            name: "ipab/app_only",
            description: "App-only tool",
            inputSchema: z.object({}).strict(),
            visibility: ["app"],
            handler: () => ({ content: [{ type: "text", text: "app" }] }),
          },
        ],
      });

      expect(Object.isFrozen(app)).toBe(true);
      expect(app.tools[0]?.visibility).toEqual(["model", "app"]);
      expect(app.tools[1]?.visibility).toEqual(["model"]);
      expect(app.tools[2]?.visibility).toEqual(["app"]);
      expect(app.views[0]?.csp?.connectDomains).toEqual([
        "https://api.example",
      ]);

      const base = {
        serverInfo: { name: "demo", version: "1.0.0" },
        views: [
          {
            resourceUri: "ui://demo/main" as const,
            name: "Main",
            renderHtml: () => "<html></html>",
          },
        ],
        tools: [],
      };

      expect(() =>
        defineMcpApp({ ...base, serverInfo: { name: "  ", version: "1.0.0" } }),
      ).toThrow(/serverInfo\.name/);
      expect(() =>
        defineMcpApp({ ...base, serverInfo: { name: "demo", version: "" } }),
      ).toThrow(/serverInfo\.version/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            {
              resourceUri: "ui://demo/main",
              name: " ",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/view name/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            {
              resourceUri: "https://demo/main" as `ui://${string}`,
              name: "Bad",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/must start with "ui:\/\/"/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            {
              resourceUri: "ui://demo/has space",
              name: "Bad",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/whitespace/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            {
              resourceUri: "ui:///leading-slash",
              name: "Bad",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/non-empty host\/path/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            base.views[0]!,
            {
              resourceUri: "ui://demo/other",
              name: "Main",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/Duplicate MCP App view name/);
      expect(() =>
        defineMcpApp({
          ...base,
          views: [
            base.views[0]!,
            {
              resourceUri: "ui://demo/main",
              name: "Other",
              renderHtml: () => "",
            },
          ],
        }),
      ).toThrow(/Duplicate MCP App view resourceUri/);
      expect(() =>
        defineMcpApp({
          ...base,
          tools: [
            {
              name: "",
              description: "x",
              inputSchema: z.object({}),
              handler: () => ({ content: [] }),
            },
          ],
        }),
      ).toThrow(/tool name/);
      expect(() =>
        defineMcpApp({
          ...base,
          tools: [
            {
              name: "dup",
              description: "x",
              inputSchema: z.object({}),
              handler: () => ({ content: [] }),
            },
            {
              name: "dup",
              description: "y",
              inputSchema: z.object({}),
              handler: () => ({ content: [] }),
            },
          ],
        }),
      ).toThrow(/Duplicate MCP App tool name/);
      expect(() =>
        defineMcpApp({
          ...base,
          tools: [
            {
              name: "bad_ref",
              description: "x",
              inputSchema: z.object({}),
              viewUri: "ui://demo/missing",
              handler: () => ({ content: [] }),
            },
          ],
        }),
      ).toThrow(/undeclared viewUri/);
      expect(() =>
        defineMcpApp({
          ...base,
          tools: [
            {
              name: "empty_vis",
              description: "x",
              inputSchema: z.object({}),
              visibility: [],
              handler: () => ({ content: [] }),
            },
          ],
        }),
      ).toThrow(/non-empty subset/);
      expect(() =>
        defineMcpApp({
          ...base,
          tools: [
            {
              name: "bad_vis",
              description: "x",
              inputSchema: z.object({}),
              visibility: ["host" as "model"],
              handler: () => ({ content: [] }),
            },
          ],
        }),
      ).toThrow(/invalid visibility/);
    });

    it("reads app assets via Layer 0 context.get + readBoundedStream and rejects unsafe paths", async () => {
      const htmlBytes = new TextEncoder().encode("<html>view</html>");
      const { ctx, getMock } = createMockContext({
        "dist/view.html": htmlBytes,
        "dist/big.bin": new Uint8Array(64),
        assets: "directory",
      });

      expect(normalizeAssetPath("./dist//view.html")).toBe("dist/view.html");

      for (const badPath of [
        "",
        "   ",
        ".",
        "./",
        "/etc/passwd",
        "../secret",
        "dist/../../secret",
        "dist\\view.html",
        "dist/view\0.html",
        "dist/view\n.html",
      ]) {
        expect(() => normalizeAssetPath(badPath)).toThrow();
      }

      expect(() => createAppAssetReader(ctx, { maxBytes: -1 })).toThrow(
        /maxBytes/,
      );

      const reader = createAppAssetReader(ctx, { maxBytes: 32 });
      const loaded = await reader("dist/view.html");
      expect(new TextDecoder().decode(loaded)).toBe("<html>view</html>");
      expect(getMock).toHaveBeenCalledWith(
        ctx.appCid,
        "dist/view.html",
        undefined,
      );

      await expect(reader("assets")).rejects.toThrow(/directory/);
      await expect(reader("dist/big.bin")).rejects.toThrow(/exceeded/);

      const ac = new AbortController();
      ac.abort(new Error("user cancelled"));
      await expect(
        reader("dist/view.html", { signal: ac.signal }),
      ).rejects.toThrow(/user cancelled/);
    });

    it("registers views, tools, _meta, and custom resources on McpServer", async () => {
      const htmlBytes = new TextEncoder().encode("<html>from-asset</html>");
      const { ctx } = createMockContext({ "dist/view.html": htmlBytes });
      const readAppAsset = createAppAssetReader(ctx);
      let receivedSignal: AbortSignal | undefined;

      const app = defineMcpApp({
        serverInfo: { name: "demo-server", version: "0.2.0" },
        views: [
          {
            resourceUri: "ui://demo/main",
            name: "MainView",
            description: "Primary UI",
            csp: { resourceDomains: ["https://cdn.example"] },
            prefersBorder: true,
            domain: "demo.example",
            permissions: { clipboardWrite: {} },
            renderHtml: async ({ readAppAsset: reader }) => {
              const bytes = await reader?.("dist/view.html");
              return new TextDecoder().decode(bytes);
            },
          },
        ],
        tools: [
          {
            name: "get_metrics",
            description: "Get metrics",
            inputSchema: z.object({ fail: z.boolean().optional() }).strict(),
            viewUri: "ui://demo/main",
            handler: (input, { signal }) => {
              receivedSignal = signal;
              const typed = input as { fail?: boolean };
              return {
                content: [{ type: "text", text: "metrics" }],
                structuredContent: { cpu: 12 },
                isError: typed.fail ?? false,
                _meta: { traceId: "t-1" },
              };
            },
          },
        ],
        resources: (server) => {
          server.registerResource(
            "CustomData",
            "ui://demo/data",
            { mimeType: "application/json" },
            () => ({
              contents: [
                {
                  uri: "ui://demo/data",
                  mimeType: "application/json",
                  text: '{"ok":true}',
                },
              ],
            }),
          );
        },
      });

      const server = createMcpAppServer(app, { readAppAsset });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-client", version: "1.0.0" });

      await server.connect(serverTransport);
      await client.connect(clientTransport);

      try {
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(1);
        expect(tools.tools[0]?.name).toBe("get_metrics");
        expect(tools.tools[0]?._meta).toEqual({
          ui: {
            visibility: ["model", "app"],
            resourceUri: "ui://demo/main",
          },
          "ui/resourceUri": "ui://demo/main",
        });

        const resources = await client.listResources();
        expect(resources.resources.map((r) => r.uri)).toEqual([
          "ui://demo/main",
          "ui://demo/data",
        ]);

        const viewRead = await client.readResource({ uri: "ui://demo/main" });
        expect(viewRead.contents[0]).toEqual({
          uri: "ui://demo/main",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html>from-asset</html>",
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: ["https://cdn.example"],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: true,
              domain: "demo.example",
              permissions: { clipboardWrite: {} },
            },
          },
        });

        const dataRead = await client.readResource({ uri: "ui://demo/data" });
        expect(dataRead.contents[0]).toEqual({
          uri: "ui://demo/data",
          mimeType: "application/json",
          text: '{"ok":true}',
        });

        const callResult = await client.callTool({
          name: "get_metrics",
          arguments: { fail: true },
        });
        expect(receivedSignal).toBeDefined();
        expect(callResult.content).toEqual([{ type: "text", text: "metrics" }]);
        expect(callResult.structuredContent).toEqual({ cpu: 12 });
        expect(callResult.isError).toBe(true);
        expect(callResult._meta).toEqual({ traceId: "t-1" });
      } finally {
        await client.close();
        await server.close();
      }
    });
  },
);

describe(
  "TC-01: assetEntry declaration validation and _meta.ui.assetEntry output",
  { tags: ["unit"] },
  () => {
    it("normalizes valid assetEntry paths, rejects invalid ones, and exposes _meta.ui.assetEntry in resources/list and resources/read", async () => {
      const invalidEntries = [
        "",
        "   ",
        "/viewer.html",
        "../app.cjs",
        "sub\\viewer.html",
        "viewer\u0000.html",
      ];

      for (const badEntry of invalidEntries) {
        expect(
          () =>
            defineMcpApp({
              serverInfo: { name: "bad-asset-entry", version: "1.0.0" },
              views: [
                {
                  resourceUri: "ui://demo/bad",
                  name: "Bad",
                  assetEntry: badEntry,
                  renderHtml: () => "<html>bad</html>",
                },
              ],
              tools: [],
            }),
          `expected assetEntry ${JSON.stringify(badEntry)} to be rejected`,
        ).toThrow();
      }

      const app = defineMcpApp({
        serverInfo: { name: "asset-entry-demo", version: "1.0.0" },
        views: [
          {
            resourceUri: "ui://demo/viewer",
            name: "Viewer",
            assetEntry: "viewer.html",
            prefersBorder: true,
            renderHtml: () => "<html>viewer</html>",
          },
          {
            resourceUri: "ui://demo/nested",
            name: "Nested",
            assetEntry: "./sub/index.html",
            renderHtml: () => "<html>nested</html>",
          },
          {
            resourceUri: "ui://demo/legacy",
            name: "Legacy",
            prefersBorder: false,
            renderHtml: () => "<html>legacy</html>",
          },
        ],
        tools: [],
      });

      expect(app.views[0]?.assetEntry).toBe("viewer.html");
      expect(app.views[1]?.assetEntry).toBe("sub/index.html");
      expect(app.views[2]?.assetEntry).toBeUndefined();

      const server = createMcpAppServer(app);
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "tc01-client", version: "1.0.0" });

      await server.connect(serverTransport);
      await client.connect(clientTransport);

      try {
        const listed = await client.listResources();
        const byUri = new Map(listed.resources.map((r) => [r.uri, r]));

        expect(byUri.get("ui://demo/viewer")?._meta).toEqual({
          ui: { assetEntry: "viewer.html" },
        });
        expect(byUri.get("ui://demo/nested")?._meta).toEqual({
          ui: { assetEntry: "sub/index.html" },
        });
        expect(byUri.get("ui://demo/legacy")?._meta).toBeUndefined();

        const viewerRead = await client.readResource({
          uri: "ui://demo/viewer",
        });
        expect(viewerRead.contents[0]).toEqual({
          uri: "ui://demo/viewer",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html>viewer</html>",
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: true,
              assetEntry: "viewer.html",
            },
          },
        });

        const nestedRead = await client.readResource({
          uri: "ui://demo/nested",
        });
        expect(nestedRead.contents[0]).toEqual({
          uri: "ui://demo/nested",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html>nested</html>",
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              assetEntry: "sub/index.html",
            },
          },
        });

        const legacyRead = await client.readResource({
          uri: "ui://demo/legacy",
        });
        expect(legacyRead.contents[0]).toEqual({
          uri: "ui://demo/legacy",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html>legacy</html>",
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: false,
            },
          },
        });
      } finally {
        await client.close();
        await server.close();
      }
    });
  },
);

describe(
  "Configurable assetRoot and optional renderHtml default",
  { tags: ["unit"] },
  () => {
    it("normalizes valid assetRoot subdirectories under resources/ and rejects unsafe or non-subdirectory roots", () => {
      expect(DEFAULT_MCP_APP_ASSET_ROOT).toBe("resources/mcp");
      expect(normalizeAssetRoot("resources/mcp")).toBe("resources/mcp");
      expect(normalizeAssetRoot("resources/ui")).toBe("resources/ui");
      expect(normalizeAssetRoot("./resources/web/app/")).toBe(
        "resources/web/app",
      );
      expect(normalizeAssetRoot("resources/./ui")).toBe("resources/ui");

      for (const badRoot of [
        "",
        "   ",
        ".",
        "./",
        "resources",
        "resources/",
        "resources/.",
        "web",
        "web/ui",
        "/resources/mcp",
        "resources/.hidden",
        "resources/ui/.secret",
        "resources/../app.cjs",
        "resources\\mcp",
        "resources/mcp\0",
        "resources/mcp\n",
      ]) {
        expect(
          () => normalizeAssetRoot(badRoot),
          `expected assetRoot ${JSON.stringify(badRoot)} to be rejected`,
        ).toThrow();
      }
    });

    it("normalizes app-level and view-level assetRoot, enforces precedence and entry confinement, and emits _meta.ui.assetRoot only when set", async () => {
      // Mismatched bundle-relative assetEntry outside effective assetRoot -> rejected in both defineMcpApp and createMcpAppServer
      const mismatchedDef = {
        serverInfo: { name: "mismatch-app", version: "1.0.0" },
        assetRoot: "resources/ui",
        views: [
          {
            resourceUri: "ui://demo/bad" as const,
            name: "Bad",
            assetEntry: "resources/mcp/index.html",
            renderHtml: () => "<html>bad</html>",
          },
        ],
        tools: [],
      };
      expect(() => defineMcpApp(mismatchedDef)).toThrow(/must be inside/);
      expect(() => createMcpAppServer(mismatchedDef)).toThrow(/must be inside/);

      // View-level assetRoot overrides app-level assetRoot
      const app = defineMcpApp({
        serverInfo: { name: "asset-root-demo", version: "1.0.0" },
        assetRoot: "./resources/ui/",
        views: [
          {
            resourceUri: "ui://demo/inherited",
            name: "Inherited",
            assetEntry: "resources/ui/main.html",
            renderHtml: () => "<html>inherited</html>",
          },
          {
            resourceUri: "ui://demo/override",
            name: "Override",
            assetRoot: "resources/admin/panel",
            assetEntry: "index.html",
            renderHtml: () => "<html>override</html>",
          },
        ],
        tools: [],
      });

      expect(app.assetRoot).toBe("resources/ui");
      expect(app.views[0]?.assetRoot).toBeUndefined();
      expect(app.views[1]?.assetRoot).toBe("resources/admin/panel");

      const server = createMcpAppServer(app);
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "root-client", version: "1.0.0" });

      await server.connect(serverTransport);
      await client.connect(clientTransport);

      try {
        const listed = await client.listResources();
        const byUri = new Map(listed.resources.map((r) => [r.uri, r]));
        expect(byUri.get("ui://demo/inherited")?._meta).toEqual({
          ui: {
            assetRoot: "resources/ui",
            assetEntry: "resources/ui/main.html",
          },
        });
        expect(byUri.get("ui://demo/override")?._meta).toEqual({
          ui: {
            assetRoot: "resources/admin/panel",
            assetEntry: "index.html",
          },
        });

        const inheritedRead = await client.readResource({
          uri: "ui://demo/inherited",
        });
        expect(inheritedRead.contents[0]?._meta).toEqual({
          ui: {
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
            assetRoot: "resources/ui",
            assetEntry: "resources/ui/main.html",
          },
        });

        const overrideRead = await client.readResource({
          uri: "ui://demo/override",
        });
        expect(overrideRead.contents[0]?._meta).toEqual({
          ui: {
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
            assetRoot: "resources/admin/panel",
            assetEntry: "index.html",
          },
        });
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("provides default renderHtml reading assetEntry, requires renderHtml or assetEntry, and allows custom renderHtml override", async () => {
      // Neither renderHtml nor assetEntry -> rejected with view name
      const emptyViewDef = {
        serverInfo: { name: "empty-view", version: "1.0.0" },
        views: [
          {
            resourceUri: "ui://demo/empty" as const,
            name: "EmptyView",
          },
        ],
        tools: [],
      };
      expect(() => defineMcpApp(emptyViewDef)).toThrow(/EmptyView/);
      expect(() => createMcpAppServer(emptyViewDef)).toThrow(/EmptyView/);

      const enc = new TextEncoder();
      const { ctx, getMock } = createMockContext({
        "resources/mcp/default-rel.html": enc.encode(
          "<html>default-rel</html>",
        ),
        "resources/ui/custom-rel.html": enc.encode("<html>custom-rel</html>"),
        "resources/ui/bundle-rel.html": enc.encode("<html>bundle-rel</html>"),
      });
      const readAppAsset = createAppAssetReader(ctx);

      const app = defineMcpApp({
        serverInfo: { name: "default-render", version: "1.0.0" },
        views: [
          {
            resourceUri: "ui://demo/default-rel",
            name: "DefaultRel",
            assetEntry: "default-rel.html",
          },
          {
            resourceUri: "ui://demo/custom-rel",
            name: "CustomRel",
            assetRoot: "resources/ui",
            assetEntry: "custom-rel.html",
          },
          {
            resourceUri: "ui://demo/bundle-rel",
            name: "BundleRel",
            assetRoot: "resources/ui",
            assetEntry: "resources/ui/bundle-rel.html",
          },
          {
            resourceUri: "ui://demo/custom-fn",
            name: "CustomFn",
            assetEntry: "default-rel.html",
            renderHtml: () => "<html>custom-override</html>",
          },
        ],
        tools: [],
      });

      const server = createMcpAppServer(app, { readAppAsset });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "render-client", version: "1.0.0" });
      await server.connect(st);
      await client.connect(ct);

      try {
        const r1 = await client.readResource({ uri: "ui://demo/default-rel" });
        expect(r1.contents[0]).toMatchObject({
          text: "<html>default-rel</html>",
        });

        const r2 = await client.readResource({ uri: "ui://demo/custom-rel" });
        expect(r2.contents[0]).toMatchObject({
          text: "<html>custom-rel</html>",
        });

        const r3 = await client.readResource({ uri: "ui://demo/bundle-rel" });
        expect(r3.contents[0]).toMatchObject({
          text: "<html>bundle-rel</html>",
        });

        const r4 = await client.readResource({ uri: "ui://demo/custom-fn" });
        expect(r4.contents[0]).toMatchObject({
          text: "<html>custom-override</html>",
        });

        expect(getMock).toHaveBeenCalledTimes(3);
        const calledPaths = getMock.mock.calls.map(
          (call: readonly unknown[]) => call[1],
        );
        expect(calledPaths).toEqual([
          "resources/mcp/default-rel.html",
          "resources/ui/custom-rel.html",
          "resources/ui/bundle-rel.html",
        ]);
        for (const call of getMock.mock
          .calls as readonly (readonly unknown[])[]) {
          expect(call[0]).toBe(ctx.appCid);
          expect(
            (call[2] as { signal?: unknown } | undefined)?.signal,
          ).toBeInstanceOf(AbortSignal);
        }
      } finally {
        await client.close();
        await server.close();
      }

      // Missing readAppAsset throws clear error on readResource
      const serverNoReader = createMcpAppServer(app);
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      const client2 = new Client({ name: "no-reader", version: "1.0.0" });
      await serverNoReader.connect(st2);
      await client2.connect(ct2);
      try {
        await expect(
          client2.readResource({ uri: "ui://demo/default-rel" }),
        ).rejects.toThrow(/App asset reader is required/);
      } finally {
        await client2.close();
        await serverNoReader.close();
      }
    });
  },
);
