import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as rootSdk from "../src/index.js";
import {
  createHostStorage,
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  type OpenHostContext,
} from "../src/index.js";
import {
  IPAB_MCP_CHANNEL_NAME,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  createAppAssetReader,
  createMcpAppServer,
  defineMcpApp,
  hasMcpAppsUiCapability,
  normalizeCsp,
  runMcpApp,
} from "../src/mcp-apps/index.js";
import * as viewSdk from "../src/mcp-apps/view.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DERIVED_CID =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";
const APP_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const noteModel = z.object({ text: z.string() });
const noteType = { contentType: "application/json" };

function createTestApp(options: { readonly readOnly?: boolean } = {}) {
  const format = defineFormat({
    model: noteModel,
    type: noteType,
    async load(bundle, { signal }) {
      const stream = await bundle.readFile("entry.json", {
        ...(signal ? { signal } : {}),
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        text: string;
      };
    },
    ...(options.readOnly
      ? {}
      : {
          save: (value: { text: string }) => ({
            "entry.json": Buffer.from(JSON.stringify(value)),
          }),
        }),
  });

  const actions = {
    read: defineAction({
      kind: "read",
      model: noteModel,
      input: z.object({}).strict(),
      output: noteModel,
      run: ({ model }) => model,
    }),
    update: defineAction({
      kind: "write",
      model: noteModel,
      input: z.object({ text: z.string() }).strict(),
      output: noteModel,
      run: ({ model, input }) => {
        model.text = input.text;
        return model;
      },
    }),
  };

  return defineOpenApp({
    editors: [
      defineEditor({
        id: "note",
        model: noteModel,
        formats: [format],
        actions,
      }),
    ],
  });
}

function createChannelPair(): {
  serverChannel: IpabChannel;
  clientChannel: IpabChannel;
} {
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverClose = new Set<(r?: string) => void>();
  const clientClose = new Set<(r?: string) => void>();
  let isClosed = false;

  const closeBoth = (reason?: string): Promise<void> => {
    if (isClosed) return Promise.resolve();
    isClosed = true;
    for (const l of [...serverClose]) l(reason);
    for (const l of [...clientClose]) l(reason);
    return Promise.resolve();
  };

  return {
    serverChannel: {
      channelId: "ch-mcp-test",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Closed"));
        for (const l of [...clientListeners]) l(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        serverListeners.add(listener);
        return () => serverListeners.delete(listener);
      },
      onClose(listener) {
        serverClose.add(listener);
        return () => serverClose.delete(listener);
      },
      close: closeBoth,
    },
    clientChannel: {
      channelId: "ch-mcp-test",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Closed"));
        for (const l of [...serverListeners]) l(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
      onClose(listener) {
        clientClose.add(listener);
        return () => clientClose.delete(listener);
      },
      close: closeBoth,
    },
  };
}

function createMockHostContext(initialText = "hello") {
  const { serverChannel, clientChannel } = createChannelPair();
  const entries = new Map<string, string>([
    [BUNDLE_CID, JSON.stringify({ text: initialText })],
  ]);

  const deriveBundle = vi.fn(
    (_baseCid: string, replacements: Readonly<Record<string, Uint8Array>>) => {
      const raw = replacements["entry.json"];
      if (raw) {
        entries.set(DERIVED_CID, Buffer.from(raw).toString("utf8"));
      }
      return Promise.resolve(DERIVED_CID);
    },
  );
  const host: OpenHostContext = {
    abiVersion: 1,
    appCid: APP_CID,
    capabilities: new Set(["channels", "open-session"]),
    get: vi.fn((rootCid: string, path?: string): Promise<VfsNode> => {
      if (path === undefined) {
        return Promise.resolve({
          type: "directory",
          cid: rootCid,
          entries: [
            { name: ".bundle.yaml", type: "file", cid: rootCid },
            { name: "type.json", type: "file", cid: rootCid },
            { name: "entry.json", type: "file", cid: rootCid },
          ],
        });
      }
      let content: string;
      if (path === ".bundle.yaml") {
        content =
          "title: Demo Note\ndescription: A test note\nentry: entry.json\ntype: type.json\n";
      } else if (path === "type.json") {
        content = JSON.stringify(noteType);
      } else if (path === "entry.json") {
        content = entries.get(rootCid) ?? JSON.stringify({ text: initialText });
      } else {
        content = "<html><body>asset</body></html>";
      }
      return Promise.resolve({
        type: "file",
        cid: rootCid,
        content: ReadableStream.from([Buffer.from(content)]),
      });
    }),
    put: vi.fn(() => Promise.resolve(DERIVED_CID)),
    openChannel: vi.fn(() => Promise.resolve(serverChannel)),
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession: vi.fn(async () => {}),
    deriveBundle,
    submitBundleResult: vi.fn(async () => {}),
  };
  return { host, deriveBundle, clientChannel };
}

async function connectInMemory(
  server: ReturnType<typeof createMcpAppServer>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

afterEach(() => {
  delete (globalThis as { ipab?: unknown }).ipab;
  vi.restoreAllMocks();
});

describe(
  "TC-01: defineMcpApp validation and freezing",
  { tags: ["unit"] },
  () => {
    const baseView = {
      name: "main",
      resourceUri: "ui://test-app/main" as const,
      renderHtml: () => "<html></html>",
    };
    const baseTool = {
      name: "show_item",
      description: "Show item",
      inputSchema: z.object({}).strict(),
      viewUri: "ui://test-app/main" as const,
      visibility: ["model", "app"] as const,
      handler: () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    };

    it("exports exact MCP Apps 2026-01-26 protocol constants", () => {
      expect(MCP_APPS_PROTOCOL_VERSION).toBe("2026-01-26");
      expect(MCP_APPS_EXTENSION_ID).toBe("io.modelcontextprotocol/ui");
      expect(MCP_APPS_MIME_TYPE).toBe("text/html;profile=mcp-app");
      expect(IPAB_MCP_CHANNEL_NAME).toBe("ipab.mcp");
      expect(MAX_MCP_APP_ASSET_BYTES).toBe(2 * 1024 * 1024);
    });

    it("rejects invalid resourceUri, empty names, duplicate views/tools, and undeclared viewUri", () => {
      for (const badUri of [
        "http://example.com/view",
        "ui://",
        "ui:///leading-slash",
        "ui://bad host/view",
      ]) {
        expect(() =>
          defineMcpApp({
            serverInfo: { name: "app", version: "1.0.0" },
            views: [
              {
                ...baseView,
                resourceUri: badUri as `ui://${string}`,
              },
            ],
            tools: [],
          }),
        ).toThrow(/resourceUri/i);
      }

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "  ", version: "1.0.0" },
          views: [baseView],
          tools: [],
        }),
      ).toThrow(/serverInfo\.name/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "" },
          views: [baseView],
          tools: [],
        }),
      ).toThrow(/serverInfo\.version/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [{ ...baseView, name: " " }],
          tools: [],
        }),
      ).toThrow(/view name/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [
            baseView,
            { ...baseView, resourceUri: "ui://test-app/other" },
          ],
          tools: [],
        }),
      ).toThrow(/Duplicate MCP App view name/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [baseView, { ...baseView, name: "other" }],
          tools: [],
        }),
      ).toThrow(/Duplicate MCP App view resourceUri/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [baseView],
          tools: [{ ...baseTool, name: "" }],
        }),
      ).toThrow(/tool name/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [baseView],
          tools: [baseTool, baseTool],
        }),
      ).toThrow(/Duplicate MCP App tool name/);

      expect(() =>
        defineMcpApp({
          serverInfo: { name: "app", version: "1.0.0" },
          views: [baseView],
          tools: [{ ...baseTool, viewUri: "ui://unknown/view" }],
        }),
      ).toThrow(/undeclared viewUri/);
    });

    it("returns deeply frozen definition objects including domain and permissions", () => {
      const def = defineMcpApp({
        serverInfo: { name: "test-app", version: "1.0.0" },
        views: [
          {
            ...baseView,
            csp: { connectDomains: ["https://a.test"] },
            domain: "example.local",
            permissions: { clipboardRead: {} },
          },
        ],
        tools: [{ ...baseTool, annotations: { readOnlyHint: true } }],
        lifecycleTools: { stateToolName: "session_state" },
      });

      expect(Object.isFrozen(def)).toBe(true);
      expect(Object.isFrozen(def.serverInfo)).toBe(true);
      expect(Object.isFrozen(def.views)).toBe(true);
      expect(Object.isFrozen(def.views[0]?.permissions)).toBe(true);
      expect(Object.isFrozen(def.tools)).toBe(true);
      expect(Object.isFrozen(def.lifecycleTools)).toBe(true);
    });
  },
);

describe(
  "TC-02: single-track dependencies, subpath exports, and pure view re-export",
  { tags: ["unit"] },
  () => {
    it("declares Layer 0/1 dependencies and removes @ipab/web-app-sdk", () => {
      const pkgPath = resolve(import.meta.dirname, "../package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        exports: Record<string, unknown>;
        dependencies: Record<string, string>;
      };

      expect(pkg.exports).toEqual({
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
        "./mcp-apps": {
          types: "./dist/mcp-apps/index.d.ts",
          import: "./dist/mcp-apps/index.js",
        },
        "./mcp-apps/view": {
          types: "./dist/mcp-apps/view.d.ts",
          import: "./dist/mcp-apps/view.js",
        },
        "./package.json": "./package.json",
      });
      expect(pkg.dependencies).toHaveProperty("@ipab/app-sdk");
      expect(pkg.dependencies).toHaveProperty("@ipab/mcp-apps-sdk");
      expect(pkg.dependencies).not.toHaveProperty("@ipab/web-app-sdk");
      expect(pkg.dependencies).not.toHaveProperty(
        "@modelcontextprotocol/ext-apps",
      );
    });

    it("removes startOpenApp from root and deprecated toolMap helpers from view", () => {
      for (const symbol of [
        "runOpenApp",
        "parseOpenInput",
        "defineEditor",
        "defineFormat",
        "defineAction",
        "defineOpenApp",
        "createOpenSession",
        "createHostStorage",
        "readOpenFile",
        "supportedTypes",
      ] as const) {
        expect(rootSdk[symbol]).toBeTypeOf("function");
      }
      expect("startOpenApp" in rootSdk).toBe(false);

      expect(viewSdk.connectMcpAppView).toBeTypeOf("function");
      expect("readToolMapFromDocument" in viewSdk).toBe(false);
      expect("MCP_APP_CONFIG_ELEMENT_ID" in viewSdk).toBe(false);

      const viewSource = readFileSync(
        resolve(import.meta.dirname, "../src/mcp-apps/view.ts"),
        "utf8",
      );
      expect(viewSource).not.toMatch(/["']node:/);
      expect(viewSource).not.toMatch(/@modelcontextprotocol\/sdk/);
      expect(viewSource).toContain("@ipab/mcp-apps-sdk/view");
    });
  },
);

describe(
  "TC-03: tool _meta.ui dual-key compatibility via Layer 1 delegation",
  { tags: ["unit"] },
  () => {
    it("serializes _meta.ui and legacy ui/resourceUri per Layer 1 contract", async () => {
      const { host } = createMockHostContext();
      const session = await createOpenSession({
        app: createTestApp(),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "meta-test", version: "1.0.0" },
        views: [
          {
            name: "main",
            resourceUri: "ui://test-app/main",
            renderHtml: () => "<html><body>main</body></html>",
          },
        ],
        tools: [
          {
            name: "show_item",
            description: "Show item with view and visibility",
            inputSchema: z.object({}).strict(),
            viewUri: "ui://test-app/main",
            visibility: ["model", "app"],
            handler: () => ({ content: [{ type: "text", text: "shown" }] }),
          },
          {
            name: "preview_item",
            description: "Preview item with view only",
            inputSchema: z.object({}).strict(),
            viewUri: "ui://test-app/main",
            handler: () => ({ content: [{ type: "text", text: "preview" }] }),
          },
          {
            name: "internal_poll",
            description: "App-only tool without view",
            inputSchema: z.object({}).strict(),
            visibility: ["app"],
            handler: () => ({ content: [{ type: "text", text: "poll" }] }),
          },
        ],
      });

      const server = createMcpAppServer(appDef, session);
      const { client, close } = await connectInMemory(server);
      try {
        const { tools } = await client.listTools();
        const byName = new Map(tools.map((tool) => [tool.name, tool]));

        expect(byName.get("show_item")?._meta).toEqual({
          ui: {
            resourceUri: "ui://test-app/main",
            visibility: ["model", "app"],
          },
          "ui/resourceUri": "ui://test-app/main",
        });

        expect(byName.get("preview_item")?._meta).toEqual({
          ui: {
            resourceUri: "ui://test-app/main",
            visibility: ["model", "app"],
          },
          "ui/resourceUri": "ui://test-app/main",
        });

        expect(byName.get("internal_poll")?._meta).toEqual({
          ui: {
            visibility: ["app"],
          },
        });

        expect(byName.get("session_state")?._meta).toEqual({
          ui: {
            visibility: ["app"],
          },
        });
        expect(byName.get("session_state")?.annotations?.readOnlyHint).toBe(
          true,
        );
      } finally {
        await close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-04: ui:// resource registration, MIME type, CSP, domain and permissions",
  { tags: ["unit"] },
  () => {
    it("registers ui:// resources with default offline CSP and forwards domain/permissions", async () => {
      const { host } = createMockHostContext();
      const session = await createOpenSession({
        app: createTestApp(),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "csp-test", version: "1.0.0" },
        views: [
          {
            name: "default-view",
            resourceUri: "ui://test-app/default",
            description: "Default offline view",
            renderHtml: () => "<html><body>default</body></html>",
          },
          {
            name: "custom-view",
            resourceUri: "ui://test-app/custom",
            csp: {
              connectDomains: [
                "https://api.example.com",
                "https://api.example.com",
              ],
              resourceDomains: ["https://cdn.example.com"],
            },
            prefersBorder: false,
            domain: "custom.example.local",
            permissions: { clipboardWrite: {} },
            renderHtml: () => "<html><body>custom</body></html>",
          },
        ],
        tools: [],
      });

      const server = createMcpAppServer(appDef, session);
      const { client, close } = await connectInMemory(server);
      try {
        const { resources } = await client.listResources();
        expect(
          resources.map((resource) => ({
            uri: resource.uri,
            mimeType: resource.mimeType,
          })),
        ).toEqual([
          { uri: "ui://test-app/default", mimeType: MCP_APPS_MIME_TYPE },
          { uri: "ui://test-app/custom", mimeType: MCP_APPS_MIME_TYPE },
        ]);

        const defaultRead = await client.readResource({
          uri: "ui://test-app/default",
        });
        expect(defaultRead.contents[0]).toEqual({
          uri: "ui://test-app/default",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html><body>default</body></html>",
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
        });

        const customRead = await client.readResource({
          uri: "ui://test-app/custom",
        });
        expect(customRead.contents[0]).toEqual({
          uri: "ui://test-app/custom",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html><body>custom</body></html>",
          _meta: {
            ui: {
              csp: {
                connectDomains: ["https://api.example.com"],
                resourceDomains: ["https://cdn.example.com"],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: false,
              domain: "custom.example.local",
              permissions: { clipboardWrite: {} },
            },
          },
        });

        expect(normalizeCsp()).toEqual({
          connectDomains: [],
          resourceDomains: [],
          frameDomains: [],
          baseUriDomains: [],
        });
      } finally {
        await close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-05: capability helper and createAppAssetReader via Layer 0 context.get",
  { tags: ["unit"] },
  () => {
    it("detects MCP Apps UI capability strictly via extensions[io.modelcontextprotocol/ui].mimeTypes", () => {
      expect(hasMcpAppsUiCapability(undefined)).toBe(false);
      expect(hasMcpAppsUiCapability({})).toBe(false);
      expect(
        hasMcpAppsUiCapability({
          extensions: { [MCP_APPS_EXTENSION_ID]: {} },
        }),
      ).toBe(false);
      expect(
        hasMcpAppsUiCapability({
          extensions: {
            [MCP_APPS_EXTENSION_ID]: { mimeTypes: ["text/plain"] },
          },
        }),
      ).toBe(false);
      expect(
        hasMcpAppsUiCapability({
          extensions: {
            [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
          },
        }),
      ).toBe(true);
    });

    it("accepts Pick<IpabAppContext, 'appCid' | 'get'> and enforces path, type, size, and abort guards", async () => {
      const get = vi.fn(
        (
          _rootCid: string,
          path?: string,
          options?: { readonly signal?: AbortSignal },
        ): Promise<VfsNode> => {
          if (path === "resources/mcp/editor.html") {
            return Promise.resolve({
              type: "file",
              cid: "bafyasset1",
              content: ReadableStream.from([
                Buffer.from("<html><body>from-asset</body></html>"),
              ]),
            });
          }
          if (path === "resources/mcp") {
            return Promise.resolve({
              type: "directory",
              cid: "bafydir1",
              entries: [],
            });
          }
          if (path === "resources/mcp/too-large.html") {
            return Promise.resolve({
              type: "file",
              cid: "bafyasset2",
              content: ReadableStream.from([
                new Uint8Array(MAX_MCP_APP_ASSET_BYTES + 1),
              ]),
            });
          }
          if (path === "resources/mcp/slow.html") {
            return Promise.resolve({
              type: "file",
              cid: "bafyasset3",
              content: new ReadableStream<Uint8Array>({
                start(controller) {
                  options?.signal?.addEventListener(
                    "abort",
                    () => {
                      controller.error(
                        new DOMException("Aborted", "AbortError"),
                      );
                    },
                    { once: true },
                  );
                },
              }),
            });
          }
          return Promise.reject(new Error(`Unexpected path: ${String(path)}`));
        },
      );

      const readAppAsset = createAppAssetReader({
        appCid: "bafyapp001",
        get,
      });

      const bytes = await readAppAsset("resources/mcp/editor.html");
      expect(new TextDecoder().decode(bytes)).toBe(
        "<html><body>from-asset</body></html>",
      );
      expect(get).toHaveBeenCalledWith(
        "bafyapp001",
        "resources/mcp/editor.html",
        undefined,
      );

      get.mockClear();
      for (const badPath of [
        "../secret.txt",
        "/etc/passwd",
        "resources\\mcp\\a.html",
        "",
      ]) {
        await expect(readAppAsset(badPath)).rejects.toThrow();
      }
      expect(get).not.toHaveBeenCalled();

      await expect(readAppAsset("resources/mcp")).rejects.toThrow(
        /expected a file/i,
      );
      await expect(
        readAppAsset("resources/mcp/too-large.html"),
      ).rejects.toThrow(/exceeded/i);

      const preAborted = new AbortController();
      preAborted.abort(new DOMException("Cancelled", "AbortError"));
      await expect(
        readAppAsset("resources/mcp/editor.html", {
          signal: preAborted.signal,
        }),
      ).rejects.toThrow();

      const inFlightAbort = new AbortController();
      const pending = readAppAsset("resources/mcp/slow.html", {
        signal: inFlightAbort.signal,
      });
      inFlightAbort.abort(new DOMException("Stopped", "AbortError"));
      await expect(pending).rejects.toThrow();
    });
  },
);

describe(
  "TC-06: read-write vs read-only lifecycle tools and zero-port runMcpApp",
  { tags: ["mock"] },
  () => {
    it("exposes session_state, checkpoint, finish, cancel on read-write sessions and supports retry after save error", async () => {
      const { host, deriveBundle } = createMockHostContext("initial");
      const session = await createOpenSession({
        app: createTestApp({ readOnly: false }),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "rw-app", version: "1.0.0" },
        views: [
          {
            name: "editor",
            resourceUri: "ui://rw-app/editor",
            renderHtml: () => "<html><body>editor</body></html>",
          },
        ],
        tools: [
          {
            name: "update_note",
            description: "Update note text",
            inputSchema: z.object({ text: z.string() }).strict(),
            visibility: ["model", "app"],
            handler: async (input, { session: current, signal }) => {
              const parsed = z.object({ text: z.string() }).parse(input);
              const updated = noteModel.parse(
                await current.invoke("update", parsed, signal),
              );
              return {
                content: [{ type: "text", text: `Updated: ${updated.text}` }],
                structuredContent: {
                  model: updated,
                  revision: current.revision,
                },
              };
            },
          },
        ],
        resources(server) {
          server.registerResource(
            "meta",
            "ipab://bundle/meta",
            { mimeType: "application/json" },
            () => ({
              contents: [{ uri: "ipab://bundle/meta", text: "{}" }],
            }),
          );
        },
      });

      const server = createMcpAppServer(appDef, session);
      const { client, close } = await connectInMemory(server);
      try {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "update_note",
            "session_state",
            "checkpoint",
            "finish",
            "cancel",
          ]),
        );

        const stateRes = await client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateRes.structuredContent).toEqual({
          model: { text: "initial" },
          revision: 0,
          readOnly: false,
          status: "open",
          target: null,
          bundle: {
            cid: BUNDLE_CID,
            typeCid: session.bundle.typeCid,
            title: "Demo Note",
            description: "A test note",
            entry: "entry.json",
          },
        });

        await client.callTool({
          name: "update_note",
          arguments: { text: "edited" },
        });

        // Inject first deriveBundle conflict error, then verify retry succeeds
        deriveBundle.mockRejectedValueOnce(
          new Error("optimistic lock conflict"),
        );
        const failedCp = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(failedCp.isError).toBe(true);
        expect(session.status).toBe("open");

        const checkpointRes = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(checkpointRes.isError).not.toBe(true);
        expect(checkpointRes.structuredContent).toEqual({
          bundleCid: DERIVED_CID,
          revision: 1,
          status: "open",
        });

        const finishRes = await client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(finishRes.isError).not.toBe(true);
        expect(finishRes.structuredContent).toEqual({
          status: "finished",
          bundleCid: DERIVED_CID,
          revision: 1,
        });
        expect(session.status).toBe("finished");

        const lateCheckpoint = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(lateCheckpoint.isError).toBe(true);
      } finally {
        await close();
      }
    });

    it("never exposes write lifecycle tools on read-only sessions", async () => {
      const { host } = createMockHostContext("readonly");
      const session = await createOpenSession({
        app: createTestApp({ readOnly: true }),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "ro-app", version: "1.0.0" },
        views: [
          {
            name: "viewer",
            resourceUri: "ui://ro-app/viewer",
            renderHtml: () => "<html><body>viewer</body></html>",
          },
        ],
        tools: [],
        lifecycleTools: { exposeWriteLifecycle: true },
      });

      const server = createMcpAppServer(appDef, session);
      const { client, close } = await connectInMemory(server);
      try {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("session_state");
        expect(names).not.toContain("checkpoint");
        expect(names).not.toContain("finish");
        expect(names).not.toContain("cancel");
      } finally {
        await close();
        await session.close();
      }
    });

    it("runs over zero-port ipab.mcp channel and defaults context to getAppContext()", async () => {
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const appDef = defineMcpApp({
        serverInfo: { name: "run-mcp-app", version: "1.0.0" },
        views: [
          {
            name: "editor",
            resourceUri: "ui://run-mcp-app/editor",
            renderHtml: async (_session, ctx) => {
              const bytes = await ctx.readAppAsset!("resources/mcp/view.html");
              return new TextDecoder().decode(bytes);
            },
          },
        ],
        tools: [],
      });

      const { host, clientChannel } = createMockHostContext("channel-mode");
      (globalThis as { ipab?: unknown }).ipab = host;

      const running = await runMcpApp({
        app: createTestApp(),
        bundleCid: BUNDLE_CID,
        mcpApp: () => appDef,
        onDiagnostic: () => {},
      });
      expect(stdoutSpy).not.toHaveBeenCalled();

      const client = new Client({ name: "check", version: "1.0.0" });
      try {
        await client.connect(createIpabChannelTransport(clientChannel));
        const viewRes = await client.readResource({
          uri: "ui://run-mcp-app/editor",
        });
        expect(viewRes.contents[0]).toMatchObject({
          text: "<html><body>asset</body></html>",
        });
      } finally {
        await client.close();
        await running.close();
      }
    });
  },
);
