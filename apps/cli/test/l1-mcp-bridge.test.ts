import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { createL1McpServer } from "../src/l1-mcp.js";
import {
  MAX_ABI_UTF8_BYTES,
  McpBridgeError,
  decodePayloadToJsonRpc,
  encodeJsonRpcToPayload,
} from "../src/l1-mcp-codec.js";
import {
  isHtmlResourceMimeType,
  wrapHtmlWithUiRelay,
} from "../src/l1-mcp-ui-relay.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

function parseToolJson(result: unknown): unknown {
  const items = (result as { content: { type: string; text: string }[] })
    .content;
  expect(items).toHaveLength(1);
  expect(items[0]!.type).toBe("text");
  return JSON.parse(items[0]!.text);
}

interface FakeAppBehavior {
  readonly initializeError?: boolean;
  readonly toolPages?: readonly {
    readonly tools: readonly Record<string, unknown>[];
    readonly nextCursor?: string;
  }[];
  readonly resourcePages?: readonly {
    readonly resources: readonly Record<string, unknown>[];
    readonly nextCursor?: string;
  }[];
  readonly onToolCall?: (
    name: string,
    args: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly onResourceRead?: (uri: string) => Record<string, unknown>;
}

interface FakeActivityRecord {
  activityId: string;
  sessionId: string | null;
  appCid: string;
  lifecycle: string;
  app: FakeAppBehavior;
}

function createBridgeMockClient(options?: {
  readonly supportsExpectedSessionId?: boolean;
  readonly initialActivities?: readonly FakeActivityRecord[];
}) {
  const supportsExpectedSessionId = options?.supportsExpectedSessionId ?? true;
  const activities = new Map<string, FakeActivityRecord>();
  for (const act of options?.initialActivities ?? []) {
    activities.set(act.activityId, { ...act });
  }

  let nextOpenSeq = 1;
  const requestLog: {
    activityId: string;
    expectedSessionId?: string | undefined;
    method: string;
    params?: unknown;
  }[] = [];
  const notifyLog: {
    activityId: string;
    expectedSessionId?: string | undefined;
    method: string;
  }[] = [];

  const rootCid = "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
  const fileCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const appCidA = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const fileStore = new Map<string, Buffer>([
    [fileCid, Buffer.from("hello-from-ipab", "utf8")],
  ]);
  const appEntries: { name: string; kind: string; cid: string }[] = [
    { name: "editor", kind: "bundle", cid: appCidA },
  ];

  const client = {
    hostStatus: vi.fn().mockResolvedValue({
      stateDir: "/mock/state",
      stateHash: "hash-1",
      endpoint: "mock://l1-mcp",
      workbenchRunId: "wb-1",
      deviceId: "dev-1",
      kernel: null,
      watchdog: { state: "healthy" },
      trustUnavailable: false,
      shutdownFence: false,
      gateway: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
      ...(supportsExpectedSessionId
        ? { capabilities: { activityExpectedSessionId: true } }
        : {}),
    }),
    activityList: vi.fn().mockImplementation(() =>
      Promise.resolve({
        activities: [...activities.values()].map((a) => ({
          activity: {
            activityId: a.activityId,
            appCid: a.appCid,
            processState: a.lifecycle,
            operationState: "idle",
          },
          activeRun:
            a.lifecycle === "running" && a.sessionId
              ? {
                  sessionId: a.sessionId,
                  status: "running",
                }
              : null,
        })),
      }),
    ),
    activityOpen: vi.fn().mockImplementation((input: { appCid: string }) => {
      const existing = [...activities.values()].find(
        (a) => a.appCid === input.appCid && a.lifecycle === "running",
      );
      if (existing) {
        return Promise.resolve({
          activityId: existing.activityId,
          sessionId: existing.sessionId,
          attachmentId: `att-${existing.activityId}`,
          disposition: "reused",
        });
      }
      const id = `act-open-${String(nextOpenSeq)}`;
      const sessionId = `sess-open-${String(nextOpenSeq)}`;
      nextOpenSeq += 1;
      const created: FakeActivityRecord = {
        activityId: id,
        sessionId,
        appCid: input.appCid,
        lifecycle: "running",
        app: {
          toolPages: [
            {
              tools: [
                {
                  name: "render_doc",
                  description: "Render a document",
                  inputSchema: { type: "object" },
                },
              ],
            },
          ],
          resourcePages: [
            {
              resources: [
                {
                  uri: "ui://editor/main.html",
                  name: "Editor UI",
                  mimeType: "text/html;profile=mcp-app",
                },
              ],
            },
          ],
        },
      };
      activities.set(id, created);
      return Promise.resolve({
        activityId: id,
        sessionId,
        attachmentId: `att-${id}`,
        disposition: "created",
      });
    }),
    activitySuspend: vi.fn().mockImplementation((activityId: string) => {
      const rec = activities.get(activityId);
      if (rec) {
        rec.lifecycle = "stopped";
        rec.sessionId = null;
      }
      return Promise.resolve({
        activity: { activityId, lifecycle: "stopped" },
      });
    }),
    activityKill: vi.fn().mockImplementation((activityId: string) => {
      const rec = activities.get(activityId);
      if (rec) {
        rec.lifecycle = "stopped";
        rec.sessionId = null;
      }
      return Promise.resolve({
        activity: { activityId, lifecycle: "stopped" },
      });
    }),
    activityRequest: vi
      .fn()
      .mockImplementation(
        (input: {
          activityId: string;
          payload: { data: string };
          expectedSessionId?: string;
        }) => {
          const rec = activities.get(input.activityId);
          if (!rec || rec.lifecycle !== "running" || !rec.sessionId) {
            const err = new Error("Session is not running");
            Object.assign(err, {
              code: "SESSION_NOT_RUNNING",
              httpStatus: 409,
            });
            return Promise.reject(err);
          }
          if (
            input.expectedSessionId !== undefined &&
            rec.sessionId !== input.expectedSessionId
          ) {
            const err = new Error("Session generation mismatch");
            Object.assign(err, {
              code: "SESSION_NOT_RUNNING",
              httpStatus: 409,
            });
            return Promise.reject(err);
          }

          const msg = JSON.parse(
            Buffer.from(input.payload.data, "base64url").toString("utf8"),
          ) as {
            id: string | number;
            method: string;
            params?: Record<string, unknown>;
          };
          requestLog.push({
            activityId: input.activityId,
            expectedSessionId: input.expectedSessionId,
            method: msg.method,
            params: msg.params,
          });

          let responseObj: Record<string, unknown>;
          if (msg.method === "initialize") {
            if (rec.app.initializeError) {
              responseObj = {
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "Method not found" },
              };
            } else {
              responseObj = {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {}, resources: {} },
                  serverInfo: { name: "fake-app", version: "1.0.0" },
                },
              };
            }
          } else if (msg.method === "tools/list") {
            const pages = rec.app.toolPages ?? [{ tools: [] }];
            const cursor = msg.params?.cursor as string | undefined;
            const idx = cursor ? Number(cursor) : 0;
            const page = pages[idx] ?? { tools: [] };
            responseObj = {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: page.tools,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              },
            };
          } else if (msg.method === "resources/list") {
            const pages = rec.app.resourcePages ?? [{ resources: [] }];
            const cursor = msg.params?.cursor as string | undefined;
            const idx = cursor ? Number(cursor) : 0;
            const page = pages[idx] ?? { resources: [] };
            responseObj = {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                resources: page.resources,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              },
            };
          } else if (msg.method === "tools/call") {
            const toolName =
              typeof msg.params?.name === "string" ? msg.params.name : "";
            const toolArgs = (msg.params?.arguments ?? {}) as Record<
              string,
              unknown
            >;
            const result = rec.app.onToolCall
              ? rec.app.onToolCall(toolName, toolArgs)
              : {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        from: rec.activityId,
                        tool: toolName,
                        args: toolArgs,
                      }),
                    },
                  ],
                };
            responseObj = { jsonrpc: "2.0", id: msg.id, result };
          } else if (msg.method === "resources/read") {
            const uri =
              typeof msg.params?.uri === "string" ? msg.params.uri : "";
            const result = rec.app.onResourceRead
              ? rec.app.onResourceRead(uri)
              : {
                  contents: [
                    {
                      uri,
                      mimeType: "text/html;profile=mcp-app",
                      text: `<html><body><h1>${rec.activityId}</h1></body></html>`,
                    },
                  ],
                };
            responseObj = { jsonrpc: "2.0", id: msg.id, result };
          } else {
            responseObj = {
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Unknown method ${msg.method}` },
            };
          }

          return Promise.resolve({
            data: Buffer.from(JSON.stringify(responseObj), "utf8").toString(
              "base64url",
            ),
          });
        },
      ),
    activityNotify: vi
      .fn()
      .mockImplementation(
        (input: {
          activityId: string;
          payload: { data: string };
          expectedSessionId?: string;
        }) => {
          const msg = JSON.parse(
            Buffer.from(input.payload.data, "base64url").toString("utf8"),
          ) as { method: string };
          notifyLog.push({
            activityId: input.activityId,
            expectedSessionId: input.expectedSessionId,
            method: msg.method,
          });
          return Promise.resolve({ accepted: true });
        },
      ),
    uploadFile: vi.fn().mockImplementation(() => {
      return Promise.resolve({ cid: fileCid });
    }),
    uploadCar: vi.fn().mockResolvedValue({ cid: fileCid }),
    downloadFile: vi.fn().mockImplementation(() =>
      Promise.resolve({
        stream: Readable.from([
          fileStore.get(fileCid) ?? Buffer.from("hello-from-ipab", "utf8"),
        ]),
        contentLength: 15,
      }),
    ),
    content: {
      snapshot: vi.fn().mockResolvedValue({ headCid: rootCid, cursor: "b:1" }),
      inspect: vi
        .fn()
        .mockImplementation(
          (input: { target: { root: string | null; path: string } }) => {
            if (input.target.path === "/ipab/apps") {
              return Promise.resolve({
                rootCid,
                cid: rootCid,
                node: {
                  kind: "directory",
                  entries: String(appEntries.length),
                  invalidManifest: false,
                },
              });
            }
            return Promise.resolve({
              rootCid,
              cid: fileCid,
              node: { kind: "file", size: "15" },
            });
          },
        ),
      list: vi
        .fn()
        .mockImplementation(
          (input: { target: { root: string | null; path: string } }) => {
            if (input.target.path === "/ipab/apps") {
              return Promise.resolve({
                rootCid,
                cid: rootCid,
                entries: appEntries,
                next: null,
              });
            }
            return Promise.resolve({
              rootCid,
              cid: rootCid,
              entries: [],
              next: null,
            });
          },
        ),
      probe: vi.fn().mockResolvedValue({ states: ["complete"] }),
      commit: vi.fn().mockResolvedValue({ headCid: rootCid, cursor: "b:2" }),
    },
  };

  return { client, activities, requestLog, notifyLog, fileCid, rootCid };
}

describe("l1-mcp-codec", { tags: ["unit"] }, () => {
  it("encodes and decodes valid JSON-RPC frames in base64url and accepts standard base64", () => {
    const req = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "tools/list",
      params: { cursor: "abc" },
    };
    const encoded = encodeJsonRpcToPayload(req);
    expect(encoded.data).not.toMatch(/[+/=]/);

    const stdB64 = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
      "utf8",
    ).toString("base64");
    expect(decodePayloadToJsonRpc({ data: stdB64 })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    });
  });

  it("enforces the 64 KiB bidirectional UTF-8 payload limit", () => {
    const shell = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { pad: "" },
    });
    const exactPadLen = MAX_ABI_UTF8_BYTES - Buffer.byteLength(shell, "utf8");
    const exactPayload = encodeJsonRpcToPayload({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { pad: "a".repeat(exactPadLen) },
    });
    expect(Buffer.from(exactPayload.data, "base64url").byteLength).toBe(
      MAX_ABI_UTF8_BYTES,
    );

    expect(() =>
      encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { pad: "a".repeat(exactPadLen + 1) },
      }),
    ).toThrow(McpBridgeError);
    try {
      encodeJsonRpcToPayload({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { pad: "a".repeat(exactPadLen + 1) },
      });
    } catch (err) {
      expect((err as McpBridgeError).code).toBe("MESSAGE_TOO_LARGE");
    }

    const oversizedResp = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { pad: "b".repeat(MAX_ABI_UTF8_BYTES) },
      }),
      "utf8",
    ).toString("base64url");
    expect(() => decodePayloadToJsonRpc({ data: oversizedResp })).toThrow(
      McpBridgeError,
    );
  });

  it("rejects malformed ABI payloads and non-object JSON responses", () => {
    expect(() =>
      decodePayloadToJsonRpc({
        data: Buffer.from("not-json", "utf8").toString("base64url"),
      }),
    ).toThrow(McpBridgeError);
    expect(() =>
      decodePayloadToJsonRpc({
        data: Buffer.from(JSON.stringify([1, 2, 3]), "utf8").toString(
          "base64url",
        ),
      }),
    ).toThrow(McpBridgeError);
  });
});

describe("l1-mcp-ui-relay", { tags: ["unit"] }, () => {
  it("recognizes HTML MIME types including MCP Apps profile parameters", () => {
    expect(isHtmlResourceMimeType("text/html")).toBe(true);
    expect(isHtmlResourceMimeType("text/html;profile=mcp-app")).toBe(true);
    expect(isHtmlResourceMimeType("TEXT/HTML; charset=utf-8")).toBe(true);
    expect(isHtmlResourceMimeType("application/json")).toBe(false);
    expect(isHtmlResourceMimeType(undefined)).toBe(false);
  });

  it("wraps HTML in sandboxed srcdoc iframe without allow-same-origin and safely escapes JSON config", () => {
    const wrapped = wrapHtmlWithUiRelay({
      originalHtml: "<!doctype html><html><body>Hi</body></html>",
      rawToExposedTool: new Map([
        ['save"</script><img onerror=alert(1)>', "ipab_aabbccddeeff_0_save"],
      ]),
      rawToExposedResource: new Map([
        ["ui://app/main.html", "ui://ipab-aabbccddeeff/0/index.html"],
      ]),
    });

    expect(wrapped).toContain('sandbox="allow-scripts"');
    expect(wrapped).not.toContain("allow-same-origin");
    // The embedded JSON config must never contain raw </script>
    const configMatch =
      /<script id="ipab-relay-config" type="application\/json">([\s\S]*?)<\/script>/u.exec(
        wrapped,
      );
    expect(configMatch).not.toBeNull();
    expect(configMatch![1]).not.toContain("</script>");
    const parsedConfig = JSON.parse(configMatch![1]!) as {
      html: string;
      rawToExposedTool: Record<string, string>;
      rawToExposedResource: Record<string, string>;
    };
    expect(parsedConfig.html).toContain("Hi");
    expect(
      parsedConfig.rawToExposedTool['save"</script><img onerror=alert(1)>'],
    ).toBe("ipab_aabbccddeeff_0_save");
    expect(parsedConfig.rawToExposedResource["ui://app/main.html"]).toBe(
      "ui://ipab-aabbccddeeff/0/index.html",
    );
  });
});

describe("l1-mcp dynamic MCP App bridge & L0 tools", { tags: ["mock"] }, () => {
  it("degrades gracefully when backend lacks activityExpectedSessionId", async () => {
    const { client, requestLog } = createBridgeMockClient({
      supportsExpectedSessionId: false,
    });
    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const openRes = parseToolJson(
        await mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-legacy" },
        }),
      ) as { bridge: { status: string; reason: string; toolCount: number } };
      expect(openRes.bridge).toMatchObject({
        status: "unavailable",
        reason: "HOST_MISSING_EXPECTED_SESSION_ID",
        toolCount: 0,
      });
      expect(requestLog).toHaveLength(0);

      const { tools } = await mcpClient.listTools();
      expect(tools).toHaveLength(21);
      const { resources } = await mcpClient.listResources();
      expect(resources).toHaveLength(0);
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("discovers paginated tools & ui:// resources, rewrites _meta, wraps HTML with srcdoc relay, forwards calls with expectedSessionId, and tears down cleanly", async () => {
    const longToolName = "very_long_tool_name_".repeat(5);
    const { client, requestLog, notifyLog } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-1",
          sessionId: "sess-1",
          appCid: "bafyapp-1",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  {
                    name: longToolName,
                    description: "Page 1 tool with UI meta",
                    inputSchema: { type: "object" },
                    _meta: {
                      ui: { resourceUri: "ui://app/panel.html" },
                      "ui/resourceUri": "ui://app/panel.html",
                    },
                  },
                ],
                nextCursor: "1",
              },
              {
                tools: [
                  {
                    name: "save",
                    description: "Page 2 tool",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
            resourcePages: [
              {
                resources: [
                  {
                    uri: "ui://app/panel.html",
                    name: "Main Panel",
                    mimeType: "text/html;profile=mcp-app",
                  },
                  {
                    uri: "ui://app/state.json",
                    name: "State JSON",
                    mimeType: "application/json",
                  },
                ],
              },
            ],
            onResourceRead: (uri) =>
              uri.endsWith(".json")
                ? {
                    contents: [
                      {
                        uri,
                        mimeType: "application/json",
                        text: '{"ok":true}',
                      },
                    ],
                  }
                : {
                    contents: [
                      {
                        uri,
                        mimeType: "text/html;profile=mcp-app",
                        text: "<html><body>Panel</body></html>",
                      },
                    ],
                  },
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    let toolListChangedCount = 0;
    let resourceListChangedCount = 0;
    mcpClient.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      toolListChangedCount += 1;
    });
    mcpClient.setNotificationHandler(
      ResourceListChangedNotificationSchema,
      () => {
        resourceListChangedCount += 1;
      },
    );

    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      const dynamicTools = tools.filter((t) => t.name.startsWith("ipab_"));
      expect(dynamicTools).toHaveLength(2);
      for (const dt of dynamicTools) {
        expect(dt.name.length).toBeLessThanOrEqual(64);
      }

      const { resources } = await mcpClient.listResources();
      expect(resources).toHaveLength(2);
      const htmlRes = resources.find((r) => r.name === "Main Panel")!;
      const jsonRes = resources.find((r) => r.name === "State JSON")!;
      expect(htmlRes.uri).toMatch(
        /^ui:\/\/ipab-[0-9a-f]{24}\/\d+\/index\.html$/,
      );
      expect(jsonRes.uri).toMatch(
        /^ui:\/\/ipab-[0-9a-f]{24}\/\d+\/index\.html$/,
      );

      // Verify _meta.ui.resourceUri & _meta["ui/resourceUri"] were rewritten to the namespaced URI
      const panelTool = dynamicTools.find(
        (t) => t.description === "Page 1 tool with UI meta",
      )!;
      const meta = panelTool._meta as {
        ui: { resourceUri: string };
        "ui/resourceUri": string;
      };
      expect(meta.ui.resourceUri).toBe(htmlRes.uri);
      expect(meta["ui/resourceUri"]).toBe(htmlRes.uri);

      // Verify initialize -> notifications/initialized occurred with expectedSessionId
      expect(
        notifyLog.some(
          (n) =>
            n.activityId === "act-1" &&
            n.expectedSessionId === "sess-1" &&
            n.method === "notifications/initialized",
        ),
      ).toBe(true);

      // Call bridged tool and verify expectedSessionId and original tool name
      const saveTool = dynamicTools.find(
        (t) => t.description === "Page 2 tool",
      )!;
      const callRes = parseToolJson(
        await mcpClient.callTool({
          name: saveTool.name,
          arguments: { doc: "readme.md" },
        }),
      );
      expect(callRes).toEqual({
        from: "act-1",
        tool: "save",
        args: { doc: "readme.md" },
      });
      expect(
        requestLog.some(
          (r) =>
            r.method === "tools/call" &&
            r.expectedSessionId === "sess-1" &&
            (r.params as { name: string }).name === "save",
        ),
      ).toBe(true);

      // Read HTML resource -> wrapped in sandboxed srcdoc relay; JSON resource -> raw pass-through
      const htmlRead = await mcpClient.readResource({ uri: htmlRes.uri });
      const htmlText = (htmlRead.contents[0] as { text: string }).text;
      expect(htmlText).toContain('sandbox="allow-scripts"');
      expect(htmlText).toContain("ipab-relay-config");
      expect(htmlText).toContain(saveTool.name);

      const jsonRead = await mcpClient.readResource({ uri: jsonRes.uri });
      expect((jsonRead.contents[0] as { text: string }).text).toBe(
        '{"ok":true}',
      );

      // Suspend activity -> immediate teardown + list_changed notifications
      const prevToolNotifs = toolListChangedCount;
      const prevResNotifs = resourceListChangedCount;
      await mcpClient.callTool({
        name: "session_suspend",
        arguments: { activityId: "act-1" },
      });
      // Give in-memory transport microtasks a turn
      await new Promise((r) => setTimeout(r, 20));
      expect(toolListChangedCount).toBeGreaterThan(prevToolNotifs);
      expect(resourceListChangedCount).toBeGreaterThan(prevResNotifs);

      const afterTools = await mcpClient.listTools();
      expect(afterTools.tools).toHaveLength(21);

      // Calling stale bridged tool returns SESSION_UNAVAILABLE
      const staleCall = await mcpClient.callTool({
        name: saveTool.name,
        arguments: {},
      });
      expect(staleCall.isError).toBe(true);
      expect(parseToolJson(staleCall)).toMatchObject({
        error: { code: "SESSION_UNAVAILABLE" },
      });
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("isolates multiple running sessions with identical downstream tool names and caches non-MCP failures per generation", async () => {
    const { client, activities, requestLog } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-a",
          sessionId: "sess-a1",
          appCid: "bafyapp-same",
          lifecycle: "running",
          app: {
            toolPages: [
              { tools: [{ name: "ping", inputSchema: { type: "object" } }] },
            ],
          },
        },
        {
          activityId: "act-b",
          sessionId: "sess-b1",
          appCid: "bafyapp-same",
          lifecycle: "running",
          app: {
            toolPages: [
              { tools: [{ name: "ping", inputSchema: { type: "object" } }] },
            ],
          },
        },
        {
          activityId: "act-non-mcp",
          sessionId: "sess-nm1",
          appCid: "bafyapp-cli",
          lifecycle: "running",
          app: { initializeError: true },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
      bridgeOptions: { pollIntervalMs: 20 },
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      const pingTools = tools.filter((t) => t.name.endsWith("_ping"));
      expect(pingTools).toHaveLength(2);
      expect(pingTools[0]!.name).not.toBe(pingTools[1]!.name);

      const res0 = parseToolJson(
        await mcpClient.callTool({ name: pingTools[0]!.name, arguments: {} }),
      ) as { from: string };
      const res1 = parseToolJson(
        await mcpClient.callTool({ name: pingTools[1]!.name, arguments: {} }),
      ) as { from: string };
      expect(new Set([res0.from, res1.from])).toEqual(
        new Set(["act-a", "act-b"]),
      );

      // Non-MCP app was probed once and negatively cached across poll ticks
      const nonMcpInitCount1 = requestLog.filter(
        (r) => r.activityId === "act-non-mcp" && r.method === "initialize",
      ).length;
      expect(nonMcpInitCount1).toBe(1);
      await new Promise((r) => setTimeout(r, 60));
      await mcpClient.listTools();
      const nonMcpInitCount2 = requestLog.filter(
        (r) => r.activityId === "act-non-mcp" && r.method === "initialize",
      ).length;
      expect(nonMcpInitCount2).toBe(1);

      // Restarting act-non-mcp with a new sessionId clears the negative cache and probes again
      activities.get("act-non-mcp")!.sessionId = "sess-nm2";
      await vi.waitFor(
        () => {
          const count = requestLog.filter(
            (r) => r.activityId === "act-non-mcp" && r.method === "initialize",
          ).length;
          expect(count).toBe(2);
        },
        { timeout: 1000, interval: 20 },
      );
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("executes new L0 tools: app_list, fs_set (validation & CAS), and fs_get", async () => {
    const { client, fileCid } = createBridgeMockClient();
    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    const tempDir = await mkdtemp(path.join(tmpdir(), "ipab-mcp-l0-"));
    try {
      // app_list
      const apps = parseToolJson(
        await mcpClient.callTool({ name: "app_list", arguments: {} }),
      ) as { apps: { name: string; cid: string }[] };
      expect(apps.apps).toHaveLength(1);
      expect(apps.apps[0]!.name).toBe("editor");

      // fs_set with local file
      const srcFile = path.join(tempDir, "hello.txt");
      await writeFile(srcFile, "hello-from-ipab", "utf8");
      const setRes = parseToolJson(
        await mcpClient.callTool({
          name: "fs_set",
          arguments: {
            path: "/notes/hello.txt",
            source: srcFile,
            replace: true,
          },
        }),
      ) as { path: string; cid: string };
      expect(setRes.path).toBe("/notes/hello.txt");
      expect(setRes.cid).toBe(fileCid);

      // fs_set rejects root "/"
      const badRoot = await mcpClient.callTool({
        name: "fs_set",
        arguments: { path: "/", source: fileCid },
      });
      expect(badRoot.isError).toBe(true);
      expect(parseToolJson(badRoot)).toMatchObject({
        error: { code: "INVALID_ARGUMENT" },
      });

      // fs_get exports file to local path
      const outFile = path.join(tempDir, "exported.txt");
      const getRes = parseToolJson(
        await mcpClient.callTool({
          name: "fs_get",
          arguments: { target: "/notes/hello.txt", output: outFile },
        }),
      ) as { kind: string; output: string };
      expect(getRes.kind).toBe("file");
      expect(await readFile(outFile, "utf8")).toBe("hello-from-ipab");
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
