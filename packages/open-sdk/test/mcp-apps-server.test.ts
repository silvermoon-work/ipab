import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema } from "@ipab/bundle/data";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as rootSdk from "../src/index.js";
import {
  createHostStorage,
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  startOpenApp,
  type OpenHostContext,
} from "../src/index.js";
import {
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

async function createMockHostContext(
  initialText = "hello",
): Promise<OpenHostContext> {
  const schemaCid = (await encodeSchema(noteType)).cid.toString();
  const entries = new Map<string, string>([
    [BUNDLE_CID, JSON.stringify({ text: initialText })],
  ]);

  return {
    appCid: APP_CID,
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession: vi.fn(async () => {}),
    deriveBundle: vi.fn(
      (_baseCid: string, replacements: Record<string, Uint8Array>) => {
        const raw = replacements["entry.json"];
        if (raw) {
          entries.set(DERIVED_CID, Buffer.from(raw).toString("utf8"));
        }
        return Promise.resolve(DERIVED_CID);
      },
    ),
    submitBundleResult: vi.fn(async () => {}),
    inspectBundle: vi.fn((cid: string) =>
      Promise.resolve({
        cid,
        schemaCid,
        files: [".bundle.yaml", "type.json", "entry.json"],
      }),
    ),
    readFile: vi.fn((rootCid: string, path: string) => {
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
      return Promise.resolve(ReadableStream.from([Buffer.from(content)]));
    }),
  };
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

    it("returns deeply frozen definition objects", () => {
      const def = defineMcpApp({
        serverInfo: { name: "test-app", version: "1.0.0" },
        views: [{ ...baseView, csp: { connectDomains: ["https://a.test"] } }],
        tools: [{ ...baseTool, annotations: { readOnlyHint: true } }],
        lifecycleTools: { stateToolName: "session_state" },
      });

      expect(Object.isFrozen(def)).toBe(true);
      expect(Object.isFrozen(def.serverInfo)).toBe(true);
      expect(Object.isFrozen(def.views)).toBe(true);
      expect(Object.isFrozen(def.tools)).toBe(true);
      expect(Object.isFrozen(def.lifecycleTools)).toBe(true);
      expect(() => {
        (def as unknown as { serverInfo: unknown }).serverInfo = null;
      }).toThrow(TypeError);
      expect(() => {
        (def.views as unknown as unknown[]).push(baseView);
      }).toThrow(TypeError);
      expect(() => {
        (def.tools as unknown as unknown[]).push(baseTool);
      }).toThrow(TypeError);
    });
  },
);

describe(
  "TC-02: subpath exports, zero node:* in view, and root compatibility",
  { tags: ["unit"] },
  () => {
    it("declares exact package exports without adding @modelcontextprotocol/ext-apps", () => {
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
      expect(pkg.dependencies).not.toHaveProperty(
        "@modelcontextprotocol/ext-apps",
      );
    });

    it("preserves all legacy root exports and keeps view entry browser-pure", () => {
      for (const symbol of [
        "runOpenApp",
        "startOpenApp",
        "defineEditor",
        "defineFormat",
        "defineAction",
        "defineOpenApp",
        "createOpenSession",
        "createHostStorage",
        "supportedTypes",
      ] as const) {
        expect(rootSdk[symbol]).toBeTypeOf("function");
      }

      expect(viewSdk.connectMcpAppView).toBeTypeOf("function");
      expect(viewSdk.readToolMapFromDocument).toBeTypeOf("function");

      const viewSource = readFileSync(
        resolve(import.meta.dirname, "../src/mcp-apps/view.ts"),
        "utf8",
      );
      expect(viewSource).not.toMatch(/["']node:/);
      expect(viewSource).not.toMatch(/@modelcontextprotocol\/sdk/);
    });
  },
);

describe(
  "TC-03: tool _meta.ui dual-key compatibility and independent visibility",
  { tags: ["unit"] },
  () => {
    it("serializes _meta.ui and legacy ui/resourceUri per contract", async () => {
      const host = await createMockHostContext();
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
          {
            name: "plain_tool",
            description: "Plain tool without ui metadata",
            inputSchema: z.object({}).strict(),
            handler: () => ({ content: [{ type: "text", text: "plain" }] }),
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

        expect(byName.get("plain_tool")?._meta).toBeUndefined();
      } finally {
        await close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-04: ui:// resource registration, MIME type and offline CSP",
  { tags: ["unit"] },
  () => {
    it("registers ui:// resources with default offline CSP and normalized custom CSP", async () => {
      const host = await createMockHostContext();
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
        expect(defaultRead.contents).toHaveLength(1);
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
  "TC-05: stateless tools/call fallback and capability helper",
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

    it("returns full text and structuredContent in stateless Streamable HTTP without initialize", async () => {
      const host = await createMockHostContext("stateless note");
      const session = await createOpenSession({
        app: createTestApp(),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "stateless-app", version: "1.0.0" },
        views: [
          {
            name: "main",
            resourceUri: "ui://stateless/main",
            renderHtml: () => "<html><body>stateless</body></html>",
          },
        ],
        tools: [
          {
            name: "show_item",
            description: "Show current note",
            inputSchema: z.object({}).strict(),
            outputSchema: z.object({
              text: z.string(),
              revision: z.number(),
              bundleCid: z.string(),
            }),
            viewUri: "ui://stateless/main",
            visibility: ["model", "app"],
            handler: (_input, { session: current }) => {
              const snap = current.snapshot();
              const parsed = noteModel.parse(snap.model);
              return {
                content: [
                  {
                    type: "text",
                    text: `Note (rev ${String(snap.revision)}): ${parsed.text}`,
                  },
                ],
                structuredContent: {
                  text: parsed.text,
                  revision: snap.revision,
                  bundleCid: current.bundle.cid,
                },
              };
            },
          },
        ],
      });

      const running = await startOpenApp({
        context: host,
        bundleCid: BUNDLE_CID,
        onDescriptor: () => {},
        onDiagnostic: () => {},
        mcp: () => createMcpAppServer(appDef, session),
      });

      const url = running.descriptor.interfaces.mcp!.url;
      const client = new Client({ name: "plain-client", version: "1.0.0" });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url)));
        const listed = await client.listTools();
        const showTool = listed.tools.find((tool) => tool.name === "show_item");
        expect(showTool?._meta).toEqual({
          ui: {
            resourceUri: "ui://stateless/main",
            visibility: ["model", "app"],
          },
          "ui/resourceUri": "ui://stateless/main",
        });

        const called = await client.callTool({
          name: "show_item",
          arguments: {},
        });
        expect(called.isError).not.toBe(true);
        expect(called.content).toEqual([
          { type: "text", text: "Note (rev 0): stateless note" },
        ]);
        expect(called.structuredContent).toEqual({
          text: "stateless note",
          revision: 0,
          bundleCid: BUNDLE_CID,
        });

        // Raw stateless POST without initialize handshake
        const rawResponse = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "show_item", arguments: {} },
          }),
        });
        expect(rawResponse.status).toBe(200);
        const bodyText = await rawResponse.text();
        expect(bodyText).toContain("Note (rev 0): stateless note");
        expect(bodyText).toContain(BUNDLE_CID);
      } finally {
        await client.close();
        await running.close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-06: readAppAsset restricted wrapper and inline HTML sources",
  { tags: ["unit"] },
  () => {
    it("supports zero-I/O inline views and safePath/size/signal-guarded readAppAsset", async () => {
      const readFile = vi.fn(
        (
          _rootCid: string,
          path: string,
          options?: { signal?: AbortSignal },
        ) => {
          if (path === "resources/mcp/editor.html") {
            return Promise.resolve(
              ReadableStream.from([
                Buffer.from("<html><body>from-asset</body></html>"),
              ]),
            );
          }
          if (path === "resources/mcp/too-large.html") {
            return Promise.resolve(
              ReadableStream.from([
                new Uint8Array(MAX_MCP_APP_ASSET_BYTES + 1),
              ]),
            );
          }
          if (path === "resources/mcp/slow.html") {
            return Promise.resolve(
              new ReadableStream<Uint8Array>({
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
            );
          }
          return Promise.reject(new Error(`Unexpected path: ${path}`));
        },
      );

      const readAppAsset = createAppAssetReader({
        appCid: "bafyapp001",
        readFile,
      });

      const host = await createMockHostContext();
      const session = await createOpenSession({
        app: createTestApp(),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(host),
      });

      const appDef = defineMcpApp({
        serverInfo: { name: "asset-test", version: "1.0.0" },
        views: [
          {
            name: "inline-view",
            resourceUri: "ui://asset-test/inline",
            renderHtml: () => "<html><body>inline-constant</body></html>",
          },
          {
            name: "asset-view",
            resourceUri: "ui://asset-test/asset",
            renderHtml: async (_session, ctx) => {
              const bytes = await ctx.readAppAsset!(
                "resources/mcp/editor.html",
                ctx.signal ? { signal: ctx.signal } : {},
              );
              return new TextDecoder().decode(bytes);
            },
          },
        ],
        tools: [],
      });

      const server = createMcpAppServer(appDef, session, { readAppAsset });
      const { client, close } = await connectInMemory(server);
      try {
        const inlineResult = await client.readResource({
          uri: "ui://asset-test/inline",
        });
        expect(inlineResult.contents[0]).toMatchObject({
          text: "<html><body>inline-constant</body></html>",
        });
        expect(readFile).not.toHaveBeenCalled();

        const assetResult = await client.readResource({
          uri: "ui://asset-test/asset",
        });
        expect(assetResult.contents[0]).toMatchObject({
          text: "<html><body>from-asset</body></html>",
        });
        expect(readFile).toHaveBeenCalledTimes(1);
        expect(readFile.mock.calls[0]?.[0]).toBe("bafyapp001");
        expect(readFile.mock.calls[0]?.[1]).toBe("resources/mcp/editor.html");

        readFile.mockClear();
        for (const badPath of [
          "../secret.txt",
          "/etc/passwd",
          "resources\\mcp\\a.html",
          "",
        ]) {
          await expect(readAppAsset(badPath)).rejects.toThrow();
        }
        expect(readFile).not.toHaveBeenCalled();

        await expect(
          readAppAsset("resources/mcp/too-large.html"),
        ).rejects.toThrow(/exceeds/i);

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
      } finally {
        await close();
        await session.close();
      }
    });
  },
);

describe(
  "TC-07: read-write vs read-only lifecycle tools and runMcpApp integration",
  { tags: ["unit"] },
  () => {
    it("exposes session_state, checkpoint, finish, cancel on read-write sessions", async () => {
      const host = await createMockHostContext("initial");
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
        expect(session.status).toBe("open");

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

        // Checkpoint after finished returns isError: true
        const lateCheckpoint = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(lateCheckpoint.isError).toBe(true);
      } finally {
        await close();
      }

      // Separate session for cancel
      const cancelHost = await createMockHostContext("cancel-me");
      const cancelSession = await createOpenSession({
        app: createTestApp({ readOnly: false }),
        bundleCid: BUNDLE_CID,
        storage: createHostStorage(cancelHost),
      });
      const cancelServer = createMcpAppServer(appDef, cancelSession);
      const cancelConn = await connectInMemory(cancelServer);
      try {
        const cancelRes = await cancelConn.client.callTool({
          name: "cancel",
          arguments: {},
        });
        expect(cancelRes.isError).not.toBe(true);
        expect(cancelRes.structuredContent).toEqual({ status: "cancelled" });
        expect(cancelSession.status).toBe("cancelled");
        expect(cancelHost.submitBundleResult).not.toHaveBeenCalled();

        // Finish after cancel returns isError: true
        const lateFinish = await cancelConn.client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(lateFinish.isError).toBe(true);
      } finally {
        await cancelConn.close();
      }
    });

    it("never exposes write lifecycle tools on read-only sessions and rejects writes", async () => {
      for (const exposeWriteLifecycle of [undefined, true] as const) {
        const host = await createMockHostContext("readonly");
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
          ...(exposeWriteLifecycle !== undefined
            ? { lifecycleTools: { exposeWriteLifecycle } }
            : {}),
        });

        const server = createMcpAppServer(appDef, session);
        const { client, close } = await connectInMemory(server);
        try {
          const names = (await client.listTools()).tools.map((t) => t.name);
          expect(names).toContain("session_state");
          expect(names).not.toContain("checkpoint");
          expect(names).not.toContain("finish");
          expect(names).not.toContain("cancel");

          const state = await client.callTool({
            name: "session_state",
            arguments: {},
          });
          expect(state.structuredContent).toMatchObject({
            readOnly: true,
            status: "open",
          });

          const missingCheckpoint = await client.callTool({
            name: "checkpoint",
            arguments: {},
          });
          expect(missingCheckpoint.isError).toBe(true);

          await expect(
            session.invoke("update", { text: "blocked" }),
          ).rejects.toThrow(/Read-only/);
          expect(host.deriveBundle).not.toHaveBeenCalled();
          expect(host.submitBundleResult).not.toHaveBeenCalled();
        } finally {
          await close();
          await session.close();
        }
      }
    });

    it("starts and closes runMcpApp with and without optional web interface", async () => {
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

      const hostWithoutWeb = await createMockHostContext("no-web");
      const descriptors: unknown[] = [];
      const runningNoWeb = await runMcpApp({
        app: createTestApp(),
        context: hostWithoutWeb,
        bundleCid: BUNDLE_CID,
        mcpApp: appDef,
        onDescriptor: (d) => descriptors.push(d),
        onDiagnostic: () => {},
      });
      try {
        const parsed = parseOpenDescriptor(runningNoWeb.descriptor);
        expect(parsed.interfaces.mcp?.url).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/mcp$/,
        );
        expect(parsed.interfaces.web).toBeUndefined();

        const client = new Client({ name: "check", version: "1.0.0" });
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(parsed.interfaces.mcp!.url),
          ),
        );
        const viewRes = await client.readResource({
          uri: "ui://run-mcp-app/editor",
        });
        expect(viewRes.contents[0]).toMatchObject({
          text: "<html><body>asset</body></html>",
        });
        await client.close();
      } finally {
        await runningNoWeb.close();
      }

      const hostWithWeb = await createMockHostContext("with-web");
      const runningWithWeb = await runMcpApp({
        app: createTestApp(),
        context: hostWithWeb,
        bundleCid: BUNDLE_CID,
        mcpApp: () => appDef,
        web: () => ({
          frontendRoot: "web",
          handlers: {},
          openBrowser: false,
          renderFrontend: () => Promise.resolve("<h1>Web</h1>"),
        }),
        onDescriptor: () => {},
        onDiagnostic: () => {},
      });
      const mcpUrl = runningWithWeb.descriptor.interfaces.mcp!.url;
      const webUrl = runningWithWeb.descriptor.interfaces.web!.url;
      try {
        const parsed = parseOpenDescriptor(runningWithWeb.descriptor);
        expect(parsed.interfaces.mcp?.url).toBe(mcpUrl);
        expect(parsed.interfaces.web?.url).toBe(webUrl);
        expect((await fetch(webUrl)).status).toBe(200);
      } finally {
        await runningWithWeb.close();
      }
      await expect(fetch(mcpUrl)).rejects.toThrow();
    });
  },
);
