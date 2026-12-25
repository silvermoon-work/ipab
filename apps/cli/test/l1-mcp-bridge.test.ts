import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { HostApiError, HostError, L1IpcError } from "@ipab/host-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { createL1McpServer } from "../src/l1-mcp.js";
import {
  McpAppBridgeRegistry,
  type McpAppBridgeRegistryOptions,
} from "../src/l1-mcp-bridge.js";
import {
  MAX_ABI_UTF8_BYTES,
  McpBridgeError,
  decodePayloadToJsonRpc,
  encodeJsonRpcToPayload,
  validateJsonRpcResponse,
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
  initializeError?: boolean;
  readonly initializeErrorCode?: number;
  readonly initializeErrorMessage?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  readonly onRawRequest?: (
    msg: {
      id: string | number;
      method: string;
      params?: Record<string, unknown>;
    },
    opts?: { signal?: AbortSignal },
  ) =>
    | Promise<Record<string, unknown> | undefined>
    | Record<string, unknown>
    | undefined;
  toolPages?: readonly {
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
    activityRequest: vi.fn().mockImplementation(
      async (
        input: {
          activityId: string;
          payload: { data: string };
          expectedSessionId?: string;
        },
        opts?: { signal?: AbortSignal },
      ) => {
        const rec = activities.get(input.activityId);
        if (!rec || rec.lifecycle !== "running" || !rec.sessionId) {
          const err = new Error("Session is not running");
          Object.assign(err, {
            code: "SESSION_NOT_RUNNING",
            httpStatus: 409,
          });
          throw err;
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
          throw err;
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

        if (rec.app.onRawRequest) {
          const custom = await rec.app.onRawRequest(msg, opts);
          if (custom !== undefined) {
            return {
              data: Buffer.from(JSON.stringify(custom), "utf8").toString(
                "base64url",
              ),
            };
          }
        }

        let responseObj: Record<string, unknown>;
        if (msg.method === "initialize") {
          if (rec.app.initializeError) {
            responseObj = {
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: rec.app.initializeErrorCode ?? -32601,
                message: rec.app.initializeErrorMessage ?? "Method not found",
              },
            };
          } else {
            responseObj = {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: rec.app.protocolVersion ?? "2025-03-26",
                capabilities: rec.app.capabilities ?? {
                  tools: {},
                  resources: {},
                },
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
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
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

  it.each([
    [{ result: null }, "missing required field id"],
    [{ id: Infinity, result: null }, "invalid id type"],
    [{ id: "request" }, "either result or error"],
    [{ id: "request", result: null, error: {} }, "both result and error"],
    [{ id: null, error: [] }, "error field must be an object"],
    [
      { id: null, error: { code: 1.5, message: "failed" } },
      "integer code and string message",
    ],
    [
      { id: null, error: { code: -32603, message: 5 } },
      "integer code and string message",
    ],
  ] as const)("rejects an invalid JSON-RPC response (%j)", (body, message) => {
    const expectedMessage: unknown = expect.stringContaining(message);
    expect(() => validateJsonRpcResponse({ jsonrpc: "2.0", ...body })).toThrow(
      expect.objectContaining({
        code: "DOWNSTREAM_PROTOCOL_ERROR",
        message: expectedMessage,
      }),
    );
  });

  it("preserves error data and correlates nullable or string IDs without coercion", () => {
    const response = {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32603, message: "failed", data: { retry: false } },
    };
    expect(validateJsonRpcResponse(response, null)).toEqual(response);
    expect(() =>
      validateJsonRpcResponse({ jsonrpc: "2.0", id: "3", result: null }, 3),
    ).toThrow("does not match expected request id");
    expect(() => decodePayloadToJsonRpc({ data: 5 })).toThrow(
      "invalid ABI payload envelope",
    );
  });
});

describe("MCP bridge downstream contracts", { tags: ["mock"] }, () => {
  const activityId = "act-contract";
  const sessionId = "sess-contract";
  const tool = { name: "check", inputSchema: { type: "object" } };
  const html = {
    uri: "ui://editor/main",
    name: "Editor",
    mimeType: "text/html",
  };
  const binary = {
    uri: "ui://editor/icon",
    name: "Icon",
    mimeType: "image/png",
  };

  function fixture(
    app: FakeAppBehavior = {},
    options: Pick<
      McpAppBridgeRegistryOptions,
      "initialSyncTimeoutMs" | "discoveryTimeoutMs" | "maxConcurrentDiscoveries"
    > = {},
  ) {
    const fake = createBridgeMockClient({
      initialActivities: [
        {
          activityId,
          sessionId,
          appCid: "example-app",
          lifecycle: "running",
          app: {
            toolPages: [{ tools: [tool] }],
            resourcePages: [{ resources: [html, binary] }],
            ...app,
          },
        },
      ],
    });
    const onCatalogChanged = vi.fn();
    const registry = new McpAppBridgeRegistry({
      client: fake.client as unknown as WorkbenchClient,
      onCatalogChanged,
      pollIntervalMs: 0,
      ...options,
    });
    return { ...fake, registry, onCatalogChanged };
  }

  it.each([
    ["array result", [], 1],
    ["missing array", {}, 1],
    ["non-string cursor", { tools: [tool], nextCursor: 3 }, 1],
    ["repeated cursor", { tools: [], nextCursor: "again" }, 2],
    [
      "unbounded pagination",
      (page: number) => ({ tools: [], nextCursor: `page-${String(page)}` }),
      64,
    ],
  ] as const)(
    "rejects %s without publishing a partial catalog",
    async (_label, payload, pageCount) => {
      let pages = 0;
      const { registry, onCatalogChanged } = fixture({
        onRawRequest: ({ id, method }) => {
          if (method !== "tools/list") return;
          pages++;
          return {
            jsonrpc: "2.0",
            id,
            result: typeof payload === "function" ? payload(pages) : payload,
          };
        },
      });
      try {
        await expect(
          registry.syncActivityAfterOpen(activityId, sessionId),
        ).resolves.toEqual({
          status: "unavailable",
          reason: "DOWNSTREAM_PROTOCOL_ERROR",
          toolCount: 0,
          resourceCount: 0,
        });
        expect(pages).toBe(pageCount);
        expect(registry.listTools()).toEqual([]);
        expect(onCatalogChanged).not.toHaveBeenCalled();
      } finally {
        registry.close();
      }
    },
  );

  it("does not mistake method-not-found on a later page for an unsupported capability", async () => {
    const { registry, requestLog } = fixture({
      toolPages: [{ tools: [tool], nextCursor: "1" }],
      onRawRequest: ({ id, method, params }) =>
        method === "tools/list" && params?.cursor === "1"
          ? {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: "Method not found" },
            }
          : undefined,
    });
    try {
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "DOWNSTREAM_RPC_ERROR",
      });
      expect(requestLog.map(({ method }) => method)).toEqual([
        "initialize",
        "tools/list",
        "tools/list",
      ]);
      expect(registry.listTools()).toEqual([]);
    } finally {
      registry.close();
    }
  });

  it.each([
    ["diagnostic text", "App already initialized", true],
    ["symbolic error data", { code: "ALREADY_INITIALIZED" }, true],
    ["nested diagnostic", { message: "Already initialized" }, true],
    ["unrelated error data", { code: "OTHER" }, false],
  ] as const)(
    "requires explicit evidence of prior initialization: %s",
    async (_label, data, ready) => {
      const { registry, requestLog, notifyLog } = fixture({
        onRawRequest: ({ id, method }) => {
          if (method === "initialize")
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "Initialize failed", data },
            };
          if (method === "resources/list")
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: "Method not found" },
            };
          return undefined;
        },
      });
      try {
        await expect(
          registry.syncActivityAfterOpen(activityId, sessionId),
        ).resolves.toEqual(
          ready
            ? { status: "ready", toolCount: 1, resourceCount: 0 }
            : {
                status: "unavailable",
                reason: "NOT_MCP_APP",
                toolCount: 0,
                resourceCount: 0,
              },
        );
        expect(requestLog.map(({ method }) => method)).toEqual(
          ready
            ? ["initialize", "tools/list", "resources/list"]
            : ["initialize"],
        );
        expect(notifyLog).toEqual([]);
      } finally {
        registry.close();
      }
    },
  );

  it("requires a real list endpoint even if the app claims it was already initialized", async () => {
    const { registry, notifyLog } = fixture({
      onRawRequest: ({ id, method }) => ({
        jsonrpc: "2.0",
        id,
        error:
          method === "initialize"
            ? { code: -32000, message: "Already initialized" }
            : { code: -32601, message: "Method not found" },
      }),
    });
    try {
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "NOT_MCP_APP",
      });
      expect(notifyLog).toEqual([]);
    } finally {
      registry.close();
    }
  });

  it.each([
    [
      "IPC conflict",
      new L1IpcError("CONFLICT", "generation changed", 409),
      true,
    ],
    ["IPC not found", new L1IpcError("UNKNOWN", "activity missing", 404), true],
    [
      "IPC unavailable",
      new L1IpcError("SESSION_NOT_RUNNING", "stopped", 400),
      true,
    ],
    [
      "host lookup failure",
      new HostError("missing", 1, "NOT_FOUND", "state"),
      true,
    ],
    [
      "IPC permission failure",
      new L1IpcError("TRUST_DENIED", "first line\ninternal detail", 403),
      false,
    ],
  ] as const)(
    "prunes both catalogs only for generation-loss errors: %s",
    async (_label, failure, pruned) => {
      const { registry, onCatalogChanged } = fixture({
        onRawRequest: ({ method }) => {
          if (method === "tools/call") return Promise.reject(failure);
          return undefined;
        },
      });
      try {
        await registry.syncActivityAfterOpen(activityId, sessionId);
        const name = registry.listTools()[0]!.name;
        const uri = registry.listResources()[0]!.uri;
        onCatalogChanged.mockClear();
        const call = await registry.callBridgedTool(name, undefined);
        expect(call).toMatchObject({
          isError: true,
          structuredContent: {
            error: pruned
              ? { code: "SESSION_UNAVAILABLE" }
              : { code: "BRIDGE_CALL_FAILED", message: "first line" },
          },
        });
        if (pruned) {
          expect(onCatalogChanged).toHaveBeenCalledExactlyOnceWith({
            toolsChanged: true,
            resourcesChanged: true,
          });
          expect(registry.listTools()).toEqual([]);
          expect(registry.listResources()).toEqual([]);
          await expect(registry.readBridgedResource(uri)).rejects.toMatchObject(
            { code: -32002 },
          );
        } else {
          expect(onCatalogChanged).not.toHaveBeenCalled();
          await expect(
            registry.readBridgedResource(uri),
          ).resolves.toMatchObject({ contents: [{ uri }] });
        }
      } finally {
        registry.close();
      }
    },
  );

  it("preserves non-HTML content and translates all returned resource URIs", async () => {
    const { registry } = fixture({
      onResourceRead: () => ({
        contents: [
          { uri: binary.uri, blob: "aWNvbg==" },
          { uri: html.uri, text: "literal text", mimeType: "text/plain" },
          {
            uri: "private://generated",
            text: "generated",
            mimeType: "text/plain",
          },
        ],
      }),
    });
    try {
      await registry.syncActivityAfterOpen(activityId, sessionId);
      const [editor, icon] = registry.listResources();
      await expect(registry.readBridgedResource(editor!.uri)).resolves.toEqual({
        contents: [
          { uri: icon!.uri, blob: "aWNvbg==" },
          { uri: editor!.uri, text: "literal text", mimeType: "text/plain" },
          { uri: editor!.uri, text: "generated", mimeType: "text/plain" },
        ],
      });
    } finally {
      registry.close();
    }
  });

  it.each([
    [
      "session-loss RPC",
      { error: { code: -32002, message: "" } },
      -32002,
      "returned an RPC error",
    ],
    [
      "generic RPC error",
      { error: { code: -32603, message: "read failed" } },
      -32603,
      "read failed",
    ],
    [
      "malformed result",
      { result: { contents: [{ text: "missing URI" }] } },
      -32603,
      "ReadResourceResult schema",
    ],
    [
      "malformed envelope",
      { result: { contents: [] }, jsonrpc: "1.0" },
      -32603,
      "DOWNSTREAM_PROTOCOL_ERROR",
    ],
  ] as const)(
    "maps resource read %s to a protocol error without evicting the app",
    async (_label, response, code, message) => {
      const { registry, onCatalogChanged } = fixture({
        onRawRequest: ({ id, method }) =>
          method === "resources/read"
            ? { jsonrpc: "2.0", id, ...response }
            : undefined,
      });
      try {
        await registry.syncActivityAfterOpen(activityId, sessionId);
        onCatalogChanged.mockClear();
        const uri = registry.listResources()[0]!.uri;
        const expectedMessage: unknown = expect.stringContaining(message);
        await expect(registry.readBridgedResource(uri)).rejects.toMatchObject({
          code,
          message: expectedMessage,
        });
        expect(registry.listTools()).toHaveLength(1);
        expect(onCatalogChanged).not.toHaveBeenCalled();
      } finally {
        registry.close();
      }
    },
  );

  it("prunes a generation after a host-side resource read failure", async () => {
    const { registry } = fixture({
      onRawRequest: ({ method }) =>
        method === "resources/read"
          ? Promise.reject(
              new HostError(
                "activity removed",
                1,
                "ACTIVITY_NOT_FOUND",
                "state",
              ),
            )
          : undefined,
    });
    try {
      await registry.syncActivityAfterOpen(activityId, sessionId);
      const uri = registry.listResources()[0]!.uri;
      await expect(registry.readBridgedResource(uri)).rejects.toMatchObject({
        code: -32002,
      });
      expect(registry.listTools()).toEqual([]);
      expect(registry.listResources()).toEqual([]);
    } finally {
      registry.close();
    }
  });

  it("rejects unencodable tool arguments without dispatch and keeps the catalog usable", async () => {
    const { registry, requestLog } = fixture();
    try {
      await registry.syncActivityAfterOpen(activityId, sessionId);
      const { name } = registry.listTools()[0]!;
      const circular: { circular?: object } = {};
      circular.circular = circular;
      for (const [args, code] of [
        [circular, "BRIDGE_ENCODE_ERROR"],
        [{ data: "☃".repeat(MAX_ABI_UTF8_BYTES / 2) }, "MESSAGE_TOO_LARGE"],
      ] as const) {
        await expect(
          registry.callBridgedTool(name, args),
        ).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: { code } },
        });
      }
      expect(requestLog.some(({ method }) => method === "tools/call")).toBe(
        false,
      );
      await expect(
        registry.callBridgedTool(name, undefined),
      ).resolves.toMatchObject({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              from: activityId,
              tool: tool.name,
              args: {},
            }),
          },
        ],
      });
    } finally {
      registry.close();
    }
  });

  it.each([
    [
      "empty RPC message",
      { error: { code: -32603, message: "" } },
      "DOWNSTREAM_RPC_ERROR",
    ],
    ["null result", { result: null }, "DOWNSTREAM_PROTOCOL_ERROR"],
    ["array result", { result: [] }, "DOWNSTREAM_PROTOCOL_ERROR"],
    [
      "bad content item",
      { result: { content: [{ type: "text" }] } },
      "DOWNSTREAM_PROTOCOL_ERROR",
    ],
  ] as const)(
    "isolates %s from the catalog",
    async (_label, response, code) => {
      const { registry, onCatalogChanged } = fixture({
        onRawRequest: ({ id, method }) =>
          method === "tools/call"
            ? { jsonrpc: "2.0", id, ...response }
            : undefined,
      });
      try {
        await registry.syncActivityAfterOpen(activityId, sessionId);
        onCatalogChanged.mockClear();
        const { name } = registry.listTools()[0]!;
        await expect(registry.callBridgedTool(name, {})).resolves.toMatchObject(
          {
            isError: true,
            structuredContent: { error: { code } },
          },
        );
        expect(registry.listTools()).toHaveLength(1);
        expect(onCatalogChanged).not.toHaveBeenCalled();
      } finally {
        registry.close();
      }
    },
  );

  it("ignores malformed UI metadata while preserving usable tool names and URI aliases", async () => {
    const { registry, requestLog } = fixture({
      toolPages: [
        {
          tools: [
            {
              ...tool,
              name: "!!!",
              _meta: { ui: ["unexpected"], "ui/resourceUri": "ui://" },
            },
            {
              ...tool,
              name: "check".repeat(20),
              _meta: {
                ui: { resourceUri: html.uri, visibility: "unexpected" },
                "ui/resourceUri": html.uri,
              },
            },
          ],
        },
      ],
      resourcePages: [
        { resources: [html, { uri: "file://local", name: "Non-UI" }] },
      ],
    });
    try {
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toEqual({
        status: "ready",
        toolCount: 2,
        resourceCount: 1,
      });
      const [fallback, truncated] = registry.listTools();
      const { uri } = registry.listResources()[0]!;
      expect(fallback!.name).toMatch(/_tool$/u);
      expect(fallback!._meta).toEqual({
        ui: ["unexpected"],
        "ui/resourceUri": "ui://",
      });
      expect(truncated!.name).toHaveLength(64);
      expect(truncated!._meta).toEqual({
        ui: { resourceUri: uri, visibility: "unexpected" },
        "ui/resourceUri": uri,
      });
      await registry.callBridgedTool(truncated!.name, {});
      expect(requestLog.at(-1)?.params).toEqual({
        name: "check".repeat(20),
        arguments: {},
      });
    } finally {
      registry.close();
    }
  });

  it("tolerates a transient snapshot failure and only publishes eligible sessions on retry", async () => {
    const { registry, client, requestLog } = fixture();
    client.activityList.mockRejectedValueOnce(new Error("host busy"));
    try {
      await registry.syncAll();
      expect(requestLog).toEqual([]);
      client.activityList.mockResolvedValueOnce({
        activities: [
          {
            activity: { activityId, processState: "running" },
            activeRun: { sessionId, status: "running" },
          },
          {
            activity: { activityId: "pending", processState: "running" },
            activeRun: null,
          },
          {
            activity: { activityId: "ended", processState: "running" },
            activeRun: { sessionId: "old", status: "stopped" },
          },
          {
            activity: { activityId: "unset", processState: "running" },
            activeRun: { sessionId: "", status: "running" },
          },
          {
            activity: { activityId: "numeric", processState: "running" },
            activeRun: { sessionId: 7, status: "running" },
          },
        ],
      });
      await registry.syncAll();
      expect(registry.listTools()).toHaveLength(1);
      expect(requestLog.map(({ activityId: id }) => id)).toEqual([
        activityId,
        activityId,
        activityId,
      ]);
    } finally {
      registry.close();
    }
  });

  it("unblocks initial list discovery on close even when the host never answers", async () => {
    const { registry, client } = fixture();
    let markStarted!: () => void;
    let completeSnapshot!: (value: { activities: [] }) => void;
    const snapshotStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const snapshot = new Promise<{ activities: [] }>((resolve) => {
      completeSnapshot = resolve;
    });
    client.activityList.mockImplementationOnce(() => {
      markStarted();
      return snapshot;
    });
    try {
      const initial = registry.ensureInitialSync();
      expect(registry.ensureInitialSync()).toBe(initial);
      await snapshotStarted;
      registry.close();
      await initial;
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "SESSION_UNAVAILABLE",
      });
      await expect(registry.refreshSnapshot()).resolves.toEqual([]);
      expect(registry.listTools()).toEqual([]);
    } finally {
      completeSnapshot({ activities: [] });
      registry.close();
    }
  });

  it.each([
    ["invalid initialize result", {}, [], []],
    [
      "invalid successful discovery resource",
      undefined,
      ["notifications/initialized"],
      ["tools/list", "resources/list"],
    ],
    [
      "invalid read-only discovery resource",
      "already-initialized",
      [],
      ["tools/list", "resources/list"],
    ],
    [
      "duplicate tools returned on separate pages",
      "duplicate-tools",
      ["notifications/initialized"],
      ["tools/list", "tools/list"],
    ],
  ] as const)(
    "rejects %s without exposing incomplete generations",
    async (label, initialize, expectedNotify, expectedListCalls) => {
      const duplicateTools = initialize === "duplicate-tools";
      const { registry, requestLog, notifyLog, onCatalogChanged } = fixture({
        resourcePages: [{ resources: [{ uri: html.uri, name: null }] }],
        ...(duplicateTools
          ? {
              toolPages: [
                { tools: [tool], nextCursor: "1" },
                { tools: [tool] },
              ],
            }
          : {}),
        onRawRequest: ({ id, method }) => {
          if (
            method !== "initialize" ||
            duplicateTools ||
            initialize === undefined
          )
            return undefined;
          if (initialize === "already-initialized") {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "Already initialized" },
            };
          }
          return { jsonrpc: "2.0", id, result: initialize };
        },
      });
      try {
        await expect(
          registry.syncActivityAfterOpen(activityId, sessionId),
        ).resolves.toEqual({
          status: "unavailable",
          reason:
            label === "invalid initialize result"
              ? "NOT_MCP_APP"
              : "DOWNSTREAM_PROTOCOL_ERROR",
          toolCount: 0,
          resourceCount: 0,
        });
        expect(notifyLog.map(({ method }) => method)).toEqual(expectedNotify);
        expect(requestLog.map(({ method }) => method)).toEqual([
          "initialize",
          ...expectedListCalls,
        ]);
        expect(registry.listTools()).toEqual([]);
        expect(onCatalogChanged).not.toHaveBeenCalled();
      } finally {
        registry.close();
      }
    },
  );

  it.each([
    [
      new HostApiError(
        "ACTIVITY_NOT_FOUND",
        "host no longer knows the activity",
        400,
      ),
      "SESSION_UNAVAILABLE",
      2,
    ],
    [
      new L1IpcError("NOT_FOUND", "host no longer knows the run", 400),
      "SESSION_UNAVAILABLE",
      2,
    ],
    [new Error("host transport failed"), "NOT_MCP_APP", 1],
  ] as const)(
    "polls again only for session loss during initialize: %s",
    async (failure, reason, expectedAttempts) => {
      let attempts = 0;
      const { registry } = fixture({
        onRawRequest: ({ method }) => {
          if (method === "initialize" && ++attempts === 1)
            return Promise.reject(failure);
          return undefined;
        },
      });
      try {
        await expect(
          registry.syncActivityAfterOpen(activityId, sessionId),
        ).resolves.toMatchObject({ status: "unavailable", reason });
        await registry.syncAll();
        expect(attempts).toBe(expectedAttempts);
        expect(registry.listTools()).toHaveLength(expectedAttempts - 1);
      } finally {
        registry.close();
      }
    },
  );

  it("reports missing session, host status, or snapshot ports without discovery", async () => {
    const hostStatus = vi
      .fn()
      .mockResolvedValue({ capabilities: { activityExpectedSessionId: true } });
    const request = vi.fn();
    const absentHost = new McpAppBridgeRegistry({
      client: { activityRequest: request } as unknown as WorkbenchClient,
    });
    const absentSnapshot = new McpAppBridgeRegistry({
      client: {
        hostStatus,
        activityRequest: request,
      } as unknown as WorkbenchClient,
    });
    try {
      await expect(
        absentSnapshot.syncActivityAfterOpen(activityId, null),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "NO_ACTIVE_SESSION",
      });
      await expect(
        absentHost.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "HOST_MISSING_EXPECTED_SESSION_ID",
      });
      await expect(absentSnapshot.refreshSnapshot()).resolves.toEqual([]);
      expect(request).not.toHaveBeenCalled();
      expect(hostStatus).not.toHaveBeenCalled();
    } finally {
      absentHost.close();
      absentSnapshot.close();
    }
  });

  it("honors a disabled initial wait and a zero discovery deadline", async () => {
    const { registry, client } = fixture(
      {},
      { initialSyncTimeoutMs: 0, discoveryTimeoutMs: 0 },
    );
    let completeSnapshot!: (value: { activities: [] }) => void;
    const snapshot = new Promise<{ activities: [] }>((resolve) => {
      completeSnapshot = resolve;
    });
    client.activityList.mockReturnValueOnce(snapshot);
    try {
      const refreshing = registry.refreshSnapshot();
      expect(registry.refreshSnapshot()).toBe(refreshing);
      await registry.ensureInitialSync();
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toMatchObject({
        status: "unavailable",
        reason: "DISCOVERY_TIMEOUT",
      });
      expect(client.activityRequest).not.toHaveBeenCalled();
      completeSnapshot({ activities: [] });
      expect(await refreshing).toEqual([]);
    } finally {
      completeSnapshot({ activities: [] });
      registry.close();
    }
  });

  it("lets a pre-aborted caller fail both operations without invalidating the underlying session", async () => {
    const signals: AbortSignal[] = [];
    const { registry, onCatalogChanged } = fixture({
      onRawRequest: ({ method }, opts) => {
        if (
          (method === "tools/call" || method === "resources/read") &&
          opts?.signal
        ) {
          signals.push(opts.signal);
          if (opts.signal.aborted)
            return Promise.reject(new Error("cancelled transport request"));
        }
        return undefined;
      },
    });
    try {
      await registry.syncActivityAfterOpen(activityId, sessionId);
      const { name } = registry.listTools()[0]!;
      const { uri } = registry.listResources()[0]!;
      onCatalogChanged.mockClear();
      const cancelled = AbortSignal.abort();
      await expect(
        registry.callBridgedTool(name, {}, cancelled),
      ).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: { code: "SESSION_UNAVAILABLE" } },
      });
      await expect(
        registry.readBridgedResource(uri, cancelled),
      ).rejects.toMatchObject({ code: -32002 });
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
      expect(onCatalogChanged).not.toHaveBeenCalled();
      await expect(
        registry.callBridgedTool(name, {}, new AbortController().signal),
      ).resolves.not.toHaveProperty("isError");
      await expect(registry.readBridgedResource(uri)).resolves.toMatchObject({
        contents: [{ uri }],
      });
    } finally {
      registry.close();
    }
  });

  it("invalidates old aliases on explicit generation replacement, even with a stale snapshot in flight", async () => {
    const { registry, activities, client, requestLog, onCatalogChanged } =
      fixture();
    try {
      const ready = { status: "ready", toolCount: 1, resourceCount: 2 };
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toEqual(ready);
      const { name: oldName } = registry.listTools()[0]!;
      const { uri: oldUri } = registry.listResources()[0]!;
      const callsBeforeReuse = requestLog.length;
      await expect(
        registry.syncActivityAfterOpen(activityId, sessionId),
      ).resolves.toEqual(ready);
      expect(requestLog).toHaveLength(callsBeforeReuse);
      expect(registry.listTools()[0]?.name).toBe(oldName);

      const stale = (await client.activityList()) as { activities: unknown[] };
      let release!: () => void;
      let declareStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        declareStarted = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.activityList.mockImplementationOnce(async () => {
        declareStarted();
        await held;
        return stale;
      });
      const refreshing = registry.refreshSnapshot();
      try {
        await started;
        onCatalogChanged.mockClear();
        activities.get(activityId)!.sessionId = "replacement";
        await expect(
          registry.syncActivityAfterOpen(activityId, "replacement"),
        ).resolves.toEqual(ready);
        expect(registry.listTools()[0]?.name).not.toBe(oldName);
        expect(registry.listResources()[0]?.uri).not.toBe(oldUri);
        await expect(
          registry.callBridgedTool(oldName, {}),
        ).resolves.toMatchObject({ isError: true });
        await expect(
          registry.readBridgedResource(oldUri),
        ).rejects.toMatchObject({ code: -32002 });
        expect(onCatalogChanged.mock.calls).toEqual([
          [{ toolsChanged: true, resourcesChanged: true }],
          [{ toolsChanged: true, resourcesChanged: true }],
        ]);
      } finally {
        release();
        expect(await refreshing).toEqual([]);
      }
      expect(registry.listTools()).toHaveLength(1);
      expect(registry.listResources()).toHaveLength(2);
      expect(
        requestLog
          .slice(callsBeforeReuse)
          .map((call) => call.expectedSessionId),
      ).toEqual(["replacement", "replacement", "replacement"]);
    } finally {
      registry.close();
    }
  });

  it("cancels snapshot-pruned and explicitly torn-down queued sessions before any dispatch", async () => {
    let finishInitialize!: (value: undefined) => void;
    const hangingInitialize = new Promise<undefined>((resolve) => {
      finishInitialize = resolve;
    });
    const { registry, activities, requestLog } = fixture(
      {
        onRawRequest: ({ method }) =>
          method === "initialize" ? hangingInitialize : undefined,
      },
      { maxConcurrentDiscoveries: 1 },
    );
    for (const id of ["polled", "suspended"]) {
      activities.set(id, {
        activityId: id,
        sessionId: `session-${id}`,
        lifecycle: "running",
        appCid: "example-app",
        app: { toolPages: [{ tools: [tool] }] },
      });
    }
    try {
      const discovered = await registry.refreshSnapshot();
      expect(discovered).toHaveLength(3);
      expect(requestLog.map(({ activityId: id }) => id)).toEqual([activityId]);

      activities.delete("polled");
      activities.delete("suspended");
      registry.teardownActivity("suspended");
      expect(await registry.refreshSnapshot()).toHaveLength(1);
      for (const queued of discovered.slice(1)) {
        await expect(queued).resolves.toMatchObject({
          status: "unavailable",
          reason: "SESSION_UNAVAILABLE",
        });
      }

      finishInitialize(undefined);
      await expect(discovered[0]).resolves.toMatchObject({ status: "ready" });
      expect(requestLog.map(({ activityId: id }) => id)).toEqual([
        activityId,
        activityId,
        activityId,
      ]);
      expect(registry.listTools()).toHaveLength(1);
    } finally {
      finishInitialize(undefined);
      registry.close();
    }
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

  it("recovers already-initialized apps via read-only discovery and allows explicit session_open retry on the same generation", async () => {
    const { client, activities, requestLog, notifyLog } =
      createBridgeMockClient({
        initialActivities: [
          {
            activityId: "act-already-init",
            sessionId: "sess-ai-1",
            appCid: "bafyapp-already-init",
            lifecycle: "running",
            app: {
              initializeError: true,
              initializeErrorCode: -32600,
              initializeErrorMessage: "Server already initialized",
              toolPages: [
                {
                  tools: [
                    {
                      name: "read_board",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
            },
          },
          {
            activityId: "act-retry",
            sessionId: "sess-rt-1",
            appCid: "bafyapp-retry",
            lifecycle: "running",
            app: {
              initializeError: true,
              initializeErrorCode: -32000,
              initializeErrorMessage: "Temporary startup error",
              capabilities: { tools: {} },
              toolPages: [
                {
                  tools: [
                    {
                      name: "recovered_tool",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
            },
          },
        ],
      });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      // Already-initialized app was discovered read-only without notifications/initialized
      expect(tools.some((t) => t.name.endsWith("_read_board"))).toBe(true);
      expect(notifyLog.some((n) => n.activityId === "act-already-init")).toBe(
        false,
      );
      // act-retry initially failed and was negatively cached
      expect(tools.some((t) => t.name.endsWith("_recovered_tool"))).toBe(false);

      // Now act-retry becomes ready in the SAME generation; explicit session_open forces retry
      activities.get("act-retry")!.app.initializeError = false;
      const openRes = parseToolJson(
        await mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-retry" },
        }),
      ) as { bridge: { status: string; toolCount: number } };
      expect(openRes.bridge).toMatchObject({ status: "ready", toolCount: 1 });

      // Because act-retry declared only capabilities.tools (no resources), resources/list was skipped
      expect(
        requestLog.some(
          (r) => r.activityId === "act-retry" && r.method === "resources/list",
        ),
      ).toBe(false);

      const { tools: afterTools } = await mcpClient.listTools();
      expect(afterTools.some((t) => t.name.endsWith("_recovered_tool"))).toBe(
        true,
      );
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("maps tool _meta-only ui:// URIs in the same generation and excludes model-only tools from the UI relay", async () => {
    const { client } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-meta",
          sessionId: "sess-meta-1",
          appCid: "bafyapp-meta",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  {
                    name: "open_view",
                    inputSchema: { type: "object" },
                    _meta: {
                      ui: {
                        resourceUri: "ui://hidden/view.html",
                        visibility: ["model", "app"],
                      },
                    },
                  },
                  {
                    name: "secret_model_tool",
                    inputSchema: { type: "object" },
                    _meta: {
                      ui: { visibility: ["model"] },
                    },
                  },
                ],
              },
            ],
            // resources/list does NOT include ui://hidden/view.html
            resourcePages: [{ resources: [] }],
            onResourceRead: (uri) => ({
              contents: [
                {
                  uri,
                  mimeType: "text/html;profile=mcp-app",
                  text: "<html><body>Meta-only UI</body></html>",
                },
              ],
            }),
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      const openViewTool = tools.find((t) => t.name.endsWith("_open_view"))!;
      const modelOnlyTool = tools.find((t) =>
        t.name.endsWith("_secret_model_tool"),
      )!;
      expect(openViewTool).toBeDefined();
      expect(modelOnlyTool).toBeDefined();

      const exposedMetaUri = (
        openViewTool._meta as { ui: { resourceUri: string } }
      ).ui.resourceUri;
      expect(exposedMetaUri).toMatch(
        /^ui:\/\/ipab-[0-9a-f]{24}\/\d+\/index\.html$/,
      );

      // Reading the _meta-only URI must succeed (not -32002)
      const readRes = await mcpClient.readResource({ uri: exposedMetaUri });
      const htmlText = (readRes.contents[0] as { text: string }).text;
      const configMatch =
        /<script id="ipab-relay-config" type="application\/json">([\s\S]*?)<\/script>/u.exec(
          htmlText,
        );
      expect(configMatch).not.toBeNull();
      const cfg = JSON.parse(configMatch![1]!) as {
        rawToExposedTool: Record<string, string>;
      };
      expect(cfg.rawToExposedTool["open_view"]).toBe(openViewTool.name);
      expect(cfg.rawToExposedTool["secret_model_tool"]).toBeUndefined();
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("rejects mismatched JSON-RPC response IDs/schemas and isolates malformed downstream tool definitions", async () => {
    // Codec-level JSON-RPC 2.0 validation
    const encodeRaw = (obj: unknown) => ({
      data: Buffer.from(JSON.stringify(obj), "utf8").toString("base64url"),
    });
    expect(() =>
      decodePayloadToJsonRpc(
        encodeRaw({ jsonrpc: "1.0", id: 1, result: {} }),
        1,
      ),
    ).toThrow(McpBridgeError);
    expect(() =>
      decodePayloadToJsonRpc(
        encodeRaw({ jsonrpc: "2.0", id: 99, result: {} }),
        1,
      ),
    ).toThrow(McpBridgeError);
    expect(() =>
      decodePayloadToJsonRpc(
        encodeRaw({
          jsonrpc: "2.0",
          id: 1,
          result: {},
          error: { code: -32000, message: "both" },
        }),
        1,
      ),
    ).toThrow(McpBridgeError);
    expect(() =>
      decodePayloadToJsonRpc(
        encodeRaw({
          jsonrpc: "2.0",
          id: 1,
          error: { code: "bad", message: 1 },
        }),
        1,
      ),
    ).toThrow(McpBridgeError);

    // Bridge-level isolation: one app has invalid tool schema, another has mismatched call ID, one is healthy
    const { client } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-bad-schema",
          sessionId: "sess-bs-1",
          appCid: "bafyapp-bad-schema",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                // Missing required inputSchema: { type: "object" }
                tools: [{ name: "broken_tool", inputSchema: "not-an-object" }],
              },
            ],
          },
        },
        {
          activityId: "act-wrong-id",
          sessionId: "sess-wid-1",
          appCid: "bafyapp-wrong-id",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  { name: "flaky", inputSchema: { type: "object" } },
                  { name: "bad_result", inputSchema: { type: "object" } },
                ],
              },
            ],
            onRawRequest: (msg) => {
              const callName = (msg.params as { name?: string } | undefined)
                ?.name;
              if (msg.method === "tools/call" && callName === "flaky") {
                return {
                  jsonrpc: "2.0",
                  id: "wrong-id-999",
                  result: { content: [{ type: "text", text: "stale" }] },
                };
              }
              if (msg.method === "tools/call" && callName === "bad_result") {
                return {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { notContent: true },
                };
              }
              return undefined;
            },
          },
        },
        {
          activityId: "act-healthy",
          sessionId: "sess-ok-1",
          appCid: "bafyapp-healthy",
          lifecycle: "running",
          app: {
            toolPages: [
              { tools: [{ name: "ok_tool", inputSchema: { type: "object" } }] },
            ],
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      // Healthy app and valid-schema app remain listed; malformed app was isolated
      expect(tools.some((t) => t.name.endsWith("_ok_tool"))).toBe(true);
      expect(tools.some((t) => t.name.endsWith("_broken_tool"))).toBe(false);

      const flakyTool = tools.find((t) => t.name.endsWith("_flaky"))!;
      const flakyRes = await mcpClient.callTool({
        name: flakyTool.name,
        arguments: {},
      });
      expect(flakyRes.isError).toBe(true);
      expect(parseToolJson(flakyRes)).toMatchObject({
        error: { code: "DOWNSTREAM_PROTOCOL_ERROR" },
      });

      const badResultTool = tools.find((t) => t.name.endsWith("_bad_result"))!;
      const badRes = await mcpClient.callTool({
        name: badResultTool.name,
        arguments: {},
      });
      expect(badRes.isError).toBe(true);
      expect(parseToolJson(badRes)).toMatchObject({
        error: { code: "DOWNSTREAM_PROTOCOL_ERROR" },
      });
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("aborts in-flight call/read and prevents stale discovery commits across teardown or generation change", async () => {
    let releaseCall!: () => void;
    let callStarted!: () => void;
    const callStartedPromise = new Promise<void>((r) => {
      callStarted = r;
    });
    let observedAbort = false;

    const { client } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-race",
          sessionId: "sess-race-1",
          appCid: "bafyapp-race",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [{ name: "slow_op", inputSchema: { type: "object" } }],
              },
            ],
            onRawRequest: async (msg, opts) => {
              if (msg.method === "tools/call") {
                opts?.signal?.addEventListener("abort", () => {
                  observedAbort = true;
                });
                callStarted();
                await new Promise<void>((r) => {
                  releaseCall = r;
                });
                return {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    content: [{ type: "text", text: "stale-success" }],
                  },
                };
              }
              return undefined;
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
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      const slowTool = tools.find((t) => t.name.endsWith("_slow_op"))!;

      // Start in-flight call
      const inFlightCall = mcpClient.callTool({
        name: slowTool.name,
        arguments: {},
      });
      await callStartedPromise;

      // Suspend the activity while call is in flight
      await mcpClient.callTool({
        name: "session_suspend",
        arguments: { activityId: "act-race" },
      });

      // Even if the mock resolves later, the bridge must have aborted and returned SESSION_UNAVAILABLE
      releaseCall();
      const res = await inFlightCall;
      expect(observedAbort).toBe(true);
      expect(res.isError).toBe(true);
      expect(parseToolJson(res)).toMatchObject({
        error: { code: "SESSION_UNAVAILABLE" },
      });
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("aborts in-flight resources/read on teardown and prevents stale discovery commits on generation replacement", async () => {
    let releaseRead!: () => void;
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((r) => {
      readStarted = r;
    });
    let observedReadAbort = false;

    const { client: readClient } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-read-race",
          sessionId: "sess-rr-1",
          appCid: "bafyapp-rr",
          lifecycle: "running",
          app: {
            resourcePages: [
              {
                resources: [
                  {
                    uri: "ui://rr/view.html",
                    name: "Slow View",
                    mimeType: "text/html;profile=mcp-app",
                  },
                ],
              },
            ],
            onRawRequest: async (msg, opts) => {
              if (msg.method === "resources/read") {
                opts?.signal?.addEventListener("abort", () => {
                  observedReadAbort = true;
                });
                readStarted();
                await new Promise<void>((r) => {
                  releaseRead = r;
                });
                return {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    contents: [
                      {
                        uri: "ui://rr/view.html",
                        mimeType: "text/html;profile=mcp-app",
                        text: "<html>stale</html>",
                      },
                    ],
                  },
                };
              }
              return undefined;
            },
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: readClient as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { resources } = await mcpClient.listResources();
      expect(resources).toHaveLength(1);
      const inFlightRead = mcpClient.readResource({ uri: resources[0]!.uri });
      await readStartedPromise;

      await mcpClient.callTool({
        name: "session_suspend",
        arguments: { activityId: "act-read-race" },
      });

      releaseRead();
      await expect(inFlightRead).rejects.toThrow(/SESSION_UNAVAILABLE/u);
      expect(observedReadAbort).toBe(true);
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }

    // Generation replacement during in-flight discovery: old generation must be aborted and never commit.
    let oldInitStarted!: () => void;
    const oldInitStartedPromise = new Promise<void>((r) => {
      oldInitStarted = r;
    });
    let releaseOldInit!: () => void;
    let oldDiscoveryAborted = false;

    const { client: genClient, activities } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-gen",
          sessionId: "sess-old",
          appCid: "bafyapp-gen",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  { name: "stale_tool", inputSchema: { type: "object" } },
                ],
              },
            ],
            onRawRequest: async (msg, opts) => {
              if (msg.method === "initialize") {
                opts?.signal?.addEventListener("abort", () => {
                  oldDiscoveryAborted = true;
                });
                oldInitStarted();
                await new Promise<void>((r) => {
                  releaseOldInit = r;
                });
                return {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: { tools: {} },
                    serverInfo: { name: "old", version: "1.0.0" },
                  },
                };
              }
              return undefined;
            },
          },
        },
      ],
    });

    const registry = new McpAppBridgeRegistry({
      client: genClient as unknown as WorkbenchClient,
      pollIntervalMs: 0,
    });
    try {
      const oldSyncPromise = registry.syncAll();
      await oldInitStartedPromise;

      // Replace act-gen with a newer session generation while sess-old initialize is in flight.
      activities.set("act-gen", {
        activityId: "act-gen",
        sessionId: "sess-new",
        appCid: "bafyapp-gen",
        lifecycle: "running",
        app: {
          toolPages: [
            {
              tools: [{ name: "fresh_tool", inputSchema: { type: "object" } }],
            },
          ],
        },
      });
      const newSummary = await registry.syncActivityAfterOpen(
        "act-gen",
        "sess-new",
      );
      expect(newSummary).toMatchObject({ status: "ready", toolCount: 1 });
      expect(oldDiscoveryAborted).toBe(true);

      // Even after the stale initialize resolves, stale_tool must never overwrite fresh_tool.
      releaseOldInit();
      await oldSyncPromise;
      const listedTools = registry.listTools();
      expect(listedTools.some((t) => t.name.endsWith("_fresh_tool"))).toBe(
        true,
      );
      expect(listedTools.some((t) => t.name.endsWith("_stale_tool"))).toBe(
        false,
      );
    } finally {
      registry.close();
    }
  });

  it("protects an in-flight session_open discovery from being pruned when a stale empty activityList resolves mid-initialize (WI23)", async () => {
    let listCalled!: () => void;
    const listCalledPromise = new Promise<void>((r) => {
      listCalled = r;
    });
    let releaseList!: () => void;
    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>((r) => {
      initStarted = r;
    });
    let releaseInit!: () => void;
    let initAborted = false;

    const { client, activities } = createBridgeMockClient({
      initialActivities: [],
    });

    client.activityList.mockImplementationOnce(async () => {
      listCalled();
      await new Promise<void>((r) => {
        releaseList = r;
      });
      return { activities: [] };
    });

    const registry = new McpAppBridgeRegistry({
      client: client as unknown as WorkbenchClient,
      pollIntervalMs: 0,
    });

    try {
      // 1. Start syncAll() and suspend its activityList call.
      const staleSyncPromise = registry.syncAll();
      await listCalledPromise;

      // 2. Open A/new while activityList is still in flight; suspend A/new's initialize.
      activities.set("act-a", {
        activityId: "act-a",
        sessionId: "sess-new",
        appCid: "bafyapp-a",
        lifecycle: "running",
        app: {
          toolPages: [
            {
              tools: [{ name: "ping_new", inputSchema: { type: "object" } }],
            },
          ],
          onRawRequest: async (msg, opts) => {
            if (msg.method === "initialize") {
              opts?.signal?.addEventListener("abort", () => {
                initAborted = true;
              });
              initStarted();
              await new Promise<void>((r) => {
                releaseInit = r;
              });
              return {
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "app-a", version: "1.0.0" },
                },
              };
            }
            return undefined;
          },
        },
      });

      const openPromise = registry.syncActivityAfterOpen("act-a", "sess-new");
      await initStartedPromise;

      // 3. Stale empty activityList resolves while A/new initialize is still in flight.
      releaseList();
      await staleSyncPromise;
      expect(initAborted).toBe(false);

      // 4. Release A/new initialize -> must commit cleanly as ready (not SESSION_UNAVAILABLE).
      releaseInit();
      const summary = await openPromise;
      expect(summary).toEqual({
        status: "ready",
        toolCount: 1,
        resourceCount: 0,
      });

      const tools = registry.listTools();
      expect(tools).toHaveLength(1);
      expect(tools[0]!.name.endsWith("_ping_new")).toBe(true);
      const callRes = await registry.callBridgedTool(tools[0]!.name, {});
      expect(callRes.isError).toBeFalsy();
    } finally {
      registry.close();
    }
  });

  it("rejects unsupported negotiated protocolVersion before sending notifications/initialized or publishing tools (WI24)", async () => {
    const { client, requestLog, notifyLog } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-bad-ver",
          sessionId: "sess-bv-1",
          appCid: "bafyapp-bad-ver",
          lifecycle: "running",
          app: {
            protocolVersion: "unsupported",
            capabilities: { tools: {} },
            toolPages: [
              {
                tools: [
                  {
                    name: "should_not_publish",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      const { tools } = await mcpClient.listTools();
      expect(tools.some((t) => t.name.endsWith("_should_not_publish"))).toBe(
        false,
      );

      const openRaw = await mcpClient.callTool({
        name: "session_open",
        arguments: { appCid: "bafyapp-bad-ver" },
      });
      expect(openRaw.isError).toBeFalsy();
      const openRes = parseToolJson(openRaw) as {
        bridge: {
          status: string;
          toolCount: number;
          resourceCount: number;
          reason?: string;
        };
      };
      expect(openRes.bridge).toEqual({
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "UNSUPPORTED_PROTOCOL_VERSION",
      });

      // Must NOT have sent notifications/initialized or tools/list to the unsupported-version app.
      expect(
        notifyLog.filter((n) => n.activityId === "act-bad-ver"),
      ).toHaveLength(0);
      expect(
        requestLog.filter(
          (r) => r.activityId === "act-bad-ver" && r.method === "tools/list",
        ),
      ).toHaveLength(0);
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("returns unavailable with reason for empty capabilities and allows explicit retry once capabilities appear (WI25)", async () => {
    const { client, activities } = createBridgeMockClient({
      initialActivities: [
        {
          activityId: "act-empty-caps",
          sessionId: "sess-ec-1",
          appCid: "bafyapp-empty-caps",
          lifecycle: "running",
          app: {
            capabilities: {},
            toolPages: [],
            resourcePages: [],
          },
        },
      ],
    });

    const server = createL1McpServer({
      client: client as unknown as WorkbenchClient,
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);

    try {
      // First discovery with capabilities: {} must NOT positive-cache ready 0/0.
      const openFirst = parseToolJson(
        await mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-empty-caps" },
        }),
      ) as {
        bridge: {
          status: string;
          toolCount: number;
          resourceCount: number;
          reason?: string;
        };
      };
      expect(openFirst.bridge).toEqual({
        status: "unavailable",
        toolCount: 0,
        resourceCount: 0,
        reason: "NO_BRIDGEABLE_CAPABILITIES",
      });

      // App subsequently registers a tool; explicit session_open retry must succeed.
      const rec = activities.get("act-empty-caps")!;
      rec.app.capabilities = { tools: {} };
      rec.app.toolPages = [
        { tools: [{ name: "late_tool", inputSchema: { type: "object" } }] },
      ];

      const openRetry = parseToolJson(
        await mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-empty-caps" },
        }),
      ) as {
        bridge: {
          status: string;
          toolCount: number;
          resourceCount: number;
          reason?: string;
        };
      };
      expect(openRetry.bridge).toEqual({
        status: "ready",
        toolCount: 1,
        resourceCount: 0,
      });

      const { tools } = await mcpClient.listTools();
      expect(tools.some((t) => t.name.endsWith("_late_tool"))).toBe(true);
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });

  it("bounds initial tools/list and resources/list across >4 slow sessions, exposes fast items immediately, cancels timed-out generations, and emits list_changed for late slow items (WI26)", async () => {
    vi.useFakeTimers();
    try {
      const abortedSlowIds = new Set<string>();
      const makeHungSlowActivity = (idx: number): FakeActivityRecord => {
        const id = `act-slow-${String(idx)}`;
        return {
          activityId: id,
          sessionId: `sess-slow-${String(idx)}`,
          appCid: `bafyapp-slow-${String(idx)}`,
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  {
                    name: `slow_tool_${String(idx)}`,
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
            resourcePages: [
              {
                resources: [
                  {
                    uri: `ui://slow-${String(idx)}/main.html`,
                    name: `Slow ${String(idx)} UI`,
                  },
                ],
              },
            ],
            onRawRequest: async (msg, opts) => {
              if (msg.method === "initialize") {
                opts?.signal?.addEventListener("abort", () => {
                  abortedSlowIds.add(id);
                });
                // Intentionally ignore abort and resolve at 6s (past the 5s per-generation
                // deadline) to verify timed-out discoveries are never published late.
                await new Promise<void>((r) => {
                  setTimeout(r, 6_000);
                });
                return {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: { tools: {}, resources: {} },
                    serverInfo: { name: id, version: "1.0.0" },
                  },
                };
              }
              return undefined;
            },
          },
        };
      };

      const { client } = createBridgeMockClient({
        initialActivities: [
          {
            activityId: "act-fast",
            sessionId: "sess-fast",
            appCid: "bafyapp-fast",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    { name: "fast_tool", inputSchema: { type: "object" } },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [{ uri: "ui://fast/main.html", name: "Fast UI" }],
                },
              ],
            },
          },
          makeHungSlowActivity(1),
          makeHungSlowActivity(2),
          makeHungSlowActivity(3),
          makeHungSlowActivity(4),
          // 5th slow session queued behind maxConcurrentDiscoveries=4; once a worker
          // frees at t=5s it finishes in 1s (t=6s), after initial lists have returned.
          {
            activityId: "act-slow-5",
            sessionId: "sess-slow-5",
            appCid: "bafyapp-slow-5",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    {
                      name: "late_queued_tool",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [
                    { uri: "ui://slow-5/main.html", name: "Slow 5 UI" },
                  ],
                },
              ],
              onRawRequest: async (msg) => {
                if (msg.method === "initialize") {
                  await new Promise<void>((r) => {
                    setTimeout(r, 1_000);
                  });
                  return {
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: "2025-03-26",
                      capabilities: { tools: {}, resources: {} },
                      serverInfo: { name: "act-slow-5", version: "1.0.0" },
                    },
                  };
                }
                return undefined;
              },
            },
          },
        ],
      });

      const server = createL1McpServer({
        client: client as unknown as WorkbenchClient,
        bridgeOptions: {
          pollIntervalMs: 0,
          initialSyncTimeoutMs: 5_000,
          discoveryTimeoutMs: 5_000,
          maxConcurrentDiscoveries: 4,
        },
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });

      let toolsChangedCount = 0;
      let resourcesChangedCount = 0;
      mcpClient.setNotificationHandler(
        ToolListChangedNotificationSchema,
        () => {
          toolsChangedCount += 1;
        },
      );
      mcpClient.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          resourcesChangedCount += 1;
        },
      );

      await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);
      try {
        let toolsSettled = false;
        let resourcesSettled = false;
        const toolsPromise = mcpClient.listTools().then((res) => {
          toolsSettled = true;
          return res;
        });
        const resourcesPromise = mcpClient.listResources().then((res) => {
          resourcesSettled = true;
          return res;
        });

        await vi.advanceTimersByTimeAsync(4_900);
        expect(toolsSettled).toBe(false);
        expect(resourcesSettled).toBe(false);

        // Total initial wait ceiling expires at 5s (not ~10s for >4 slow sessions).
        await vi.advanceTimersByTimeAsync(100);
        const [initialTools, initialResources] = await Promise.all([
          toolsPromise,
          resourcesPromise,
        ]);

        // Static tools + fast session are immediately visible in the initial snapshot.
        expect(initialTools.tools.length).toBeGreaterThanOrEqual(22);
        expect(
          initialTools.tools.some((t) => t.name.endsWith("_fast_tool")),
        ).toBe(true);
        expect(
          initialTools.tools.some((t) => t.name.includes("_slow_tool_")),
        ).toBe(false);
        expect(
          initialTools.tools.some((t) => t.name.endsWith("_late_queued_tool")),
        ).toBe(false);
        expect(initialResources.resources).toHaveLength(1);
        expect(initialResources.resources[0]!.name).toBe("Fast UI");

        // All 4 timed-out slow generations had their AbortSignals actively cancelled.
        expect(abortedSlowIds).toEqual(
          new Set(["act-slow-1", "act-slow-2", "act-slow-3", "act-slow-4"]),
        );

        const toolsChangedAtInitialReturn = toolsChangedCount;
        const resourcesChangedAtInitialReturn = resourcesChangedCount;

        // At t=6s: act-slow-5 finishes cleanly -> emits list_changed; act-slow-1..4's
        // late-resolving promises must NOT publish.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(toolsChangedCount).toBeGreaterThan(toolsChangedAtInitialReturn);
        expect(resourcesChangedCount).toBeGreaterThan(
          resourcesChangedAtInitialReturn,
        );

        const laterTools = await mcpClient.listTools();
        const laterResources = await mcpClient.listResources();
        expect(
          laterTools.tools.some((t) => t.name.endsWith("_fast_tool")),
        ).toBe(true);
        expect(
          laterTools.tools.some((t) => t.name.endsWith("_late_queued_tool")),
        ).toBe(true);
        expect(
          laterTools.tools.some((t) => t.name.includes("_slow_tool_")),
        ).toBe(false);
        expect(laterResources.resources.map((r) => r.name)).toEqual(
          expect.arrayContaining(["Fast UI", "Slow 5 UI"]),
        );
        expect(laterResources.resources).toHaveLength(2);
      } finally {
        await Promise.all([mcpClient.close(), server.close()]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("actively cancels hung notifications/initialized activityNotify at per-generation deadline, unblocking session_open and both list calls without late publication (WI26)", async () => {
    vi.useFakeTimers();
    try {
      const notifySignals = new Map<string, AbortSignal | undefined>();
      const releaseNotifies = new Map<string, () => void>();

      const { client, activities, requestLog } = createBridgeMockClient({
        initialActivities: [
          {
            activityId: "act-fast-peer",
            sessionId: "sess-fast-peer",
            appCid: "bafyapp-fast-peer",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    { name: "peer_tool", inputSchema: { type: "object" } },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [{ uri: "ui://peer/main.html", name: "Peer UI" }],
                },
              ],
            },
          },
          {
            activityId: "act-notify-hang",
            sessionId: "sess-notify-hang",
            appCid: "bafyapp-notify-hang",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    {
                      name: "never_publish_notify_hang",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [{ uri: "ui://hang/main.html", name: "Hang UI" }],
                },
              ],
            },
          },
        ],
      });

      const originalNotify = client.activityNotify.getMockImplementation()!;
      client.activityNotify.mockImplementation(
        async (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => {
          if (
            input.activityId === "act-notify-hang" ||
            input.activityId === "act-notify-open"
          ) {
            notifySignals.set(input.activityId, opts?.signal);
            // Ignore abort and stay suspended until test releases after deadline.
            await new Promise<void>((r) => {
              releaseNotifies.set(input.activityId, r);
            });
            return;
          }
          await originalNotify(input, opts);
        },
      );

      const server = createL1McpServer({
        client: client as unknown as WorkbenchClient,
        bridgeOptions: {
          pollIntervalMs: 0,
          initialSyncTimeoutMs: 5_000,
          discoveryTimeoutMs: 5_000,
        },
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });

      let lateToolsChanged = 0;
      let lateResourcesChanged = 0;
      mcpClient.setNotificationHandler(
        ToolListChangedNotificationSchema,
        () => {
          lateToolsChanged += 1;
        },
      );
      mcpClient.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          lateResourcesChanged += 1;
        },
      );

      await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);
      try {
        // 1. Initial tools/list & resources/list must not hang on act-notify-hang.
        const toolsPromise = mcpClient.listTools();
        const resourcesPromise = mcpClient.listResources();

        await vi.advanceTimersByTimeAsync(5_000);
        const [initialTools, initialResources] = await Promise.all([
          toolsPromise,
          resourcesPromise,
        ]);

        expect(
          initialTools.tools.some((t) => t.name.endsWith("_peer_tool")),
        ).toBe(true);
        expect(
          initialTools.tools.some((t) =>
            t.name.endsWith("_never_publish_notify_hang"),
          ),
        ).toBe(false);
        expect(initialResources.resources.map((r) => r.name)).toEqual([
          "Peer UI",
        ]);
        expect(notifySignals.get("act-notify-hang")?.aborted).toBe(true);

        // Late resolution of the hung notify must NOT proceed to tools/list or publish.
        const toolsChangedBeforeRelease = lateToolsChanged;
        const resourcesChangedBeforeRelease = lateResourcesChanged;
        releaseNotifies.get("act-notify-hang")?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(
          requestLog.filter(
            (r) =>
              r.activityId === "act-notify-hang" && r.method === "tools/list",
          ),
        ).toHaveLength(0);
        expect(lateToolsChanged).toBe(toolsChangedBeforeRelease);
        expect(lateResourcesChanged).toBe(resourcesChangedBeforeRelease);

        // 2. session_open on an activity whose activityNotify hangs must time out cleanly.
        activities.set("act-notify-open", {
          activityId: "act-notify-open",
          sessionId: "sess-notify-open",
          appCid: "bafyapp-notify-open",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  {
                    name: "never_publish_open_hang",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
          },
        });

        const openPromise = mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-notify-open" },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const openRes = parseToolJson(await openPromise) as {
          bridge: {
            status: string;
            toolCount: number;
            resourceCount: number;
            reason?: string;
          };
        };
        expect(openRes.bridge).toEqual({
          status: "unavailable",
          toolCount: 0,
          resourceCount: 0,
          reason: "DISCOVERY_TIMEOUT",
        });
        expect(notifySignals.get("act-notify-open")?.aborted).toBe(true);

        // Late resolution of open's hung notify must NOT publish its tool.
        releaseNotifies.get("act-notify-open")?.();
        await vi.advanceTimersByTimeAsync(0);
        const afterTools = await mcpClient.listTools();
        expect(
          afterTools.tools.some((t) =>
            t.name.endsWith("_never_publish_open_hang"),
          ),
        ).toBe(false);
      } finally {
        await Promise.all([mcpClient.close(), server.close()]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("decouples 2s serial activityList polling from the bounded discovery queue: prunes externally exited fast activity on next tick with both list_changed notifications, preserves dedupe/concurrency, excludes it from 5s initial list, and ignores late completions (WI27)", async () => {
    vi.useFakeTimers();
    try {
      const slowIds = Array.from(
        { length: 8 },
        (_, idx) => `act-slow-${idx + 1}`,
      );
      const releaseSlowInit = new Map<string, () => void>();
      const initCountByActivity = new Map<string, number>();
      let inFlightInitCount = 0;
      let maxConcurrentInitCount = 0;

      const { client, activities } = createBridgeMockClient({
        initialActivities: [
          {
            activityId: "act-fast-a",
            sessionId: "sess-fast-a",
            appCid: "bafyapp-fast-a",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    { name: "fast_a_tool", inputSchema: { type: "object" } },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [
                    { uri: "ui://fast-a/index.html", name: "Fast A UI" },
                  ],
                },
              ],
            },
          },
          ...slowIds.map((actId, idx) => ({
            activityId: actId,
            sessionId: `sess-slow-${idx + 1}`,
            appCid: `bafyapp-slow-${idx + 1}`,
            lifecycle: "running" as const,
            app: {
              toolPages: [
                {
                  tools: [
                    {
                      name: `slow_tool_${idx + 1}`,
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [
                    {
                      uri: `ui://slow-${idx + 1}/index.html`,
                      name: `Slow ${idx + 1} UI`,
                    },
                  ],
                },
              ],
            },
          })),
        ],
      });

      const originalActivityRequest =
        client.activityRequest.getMockImplementation() as (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => Promise<{
          payload: { data: string; encoding: string };
        }>;
      client.activityRequest.mockImplementation(
        async (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => {
          const parsed = JSON.parse(
            Buffer.from(input.payload.data, "base64url").toString("utf8"),
          ) as {
            method?: string;
          };
          if (parsed.method === "initialize") {
            initCountByActivity.set(
              input.activityId,
              (initCountByActivity.get(input.activityId) ?? 0) + 1,
            );
            inFlightInitCount += 1;
            maxConcurrentInitCount = Math.max(
              maxConcurrentInitCount,
              inFlightInitCount,
            );
            let counted = true;
            const releaseCount = () => {
              if (!counted) return;
              counted = false;
              inFlightInitCount -= 1;
            };
            opts?.signal?.addEventListener("abort", releaseCount, {
              once: true,
            });
            try {
              if (slowIds.includes(input.activityId)) {
                // Ignore abort and stay pending until test releases late after deadline.
                await new Promise<void>((resolve) => {
                  releaseSlowInit.set(input.activityId, resolve);
                });
              }
              return await originalActivityRequest(input, opts);
            } finally {
              releaseCount();
            }
          }
          return await originalActivityRequest(input, opts);
        },
      );

      const server = createL1McpServer({
        client: client as unknown as WorkbenchClient,
        bridgeOptions: {
          pollIntervalMs: 2_000,
          initialSyncTimeoutMs: 5_000,
          discoveryTimeoutMs: 5_000,
          maxConcurrentDiscoveries: 4,
        },
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });

      let toolsChangedCount = 0;
      let resourcesChangedCount = 0;
      mcpClient.setNotificationHandler(
        ToolListChangedNotificationSchema,
        () => {
          toolsChangedCount += 1;
        },
      );
      mcpClient.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          resourcesChangedCount += 1;
        },
      );

      await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);
      try {
        // t=0: start initial tools/list & resources/list (blocks up to 5s while slow
        // queue drains across 2 waves of 4 = 10s).
        const toolsPromise = mcpClient.listTools();
        const resourcesPromise = mcpClient.listResources();

        // Let Fast A publish incrementally right away while wave 1 (slow 1..4) is in flight.
        await vi.advanceTimersByTimeAsync(100);
        expect(toolsChangedCount).toBe(1);
        expect(resourcesChangedCount).toBe(1);
        expect(client.activityList).toHaveBeenCalledTimes(1);
        expect(maxConcurrentInitCount).toBeLessThanOrEqual(4);
        expect(initCountByActivity.get("act-fast-a")).toBe(1);

        // t=1s: Fast A exits externally while slow 1..4 are in flight and slow 5..8 are queued.
        await vi.advanceTimersByTimeAsync(900);
        activities.get("act-fast-a")!.lifecycle = "stopped";

        // t=2s: 2s poll must run activityList() despite active discovery workers,
        // immediately pruning Fast A and emitting BOTH list_changed notifications.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(client.activityList).toHaveBeenCalledTimes(2);
        expect(toolsChangedCount).toBe(2);
        expect(resourcesChangedCount).toBe(2);
        // Bounded concurrency and deduplication preserved across poll ticks.
        expect(maxConcurrentInitCount).toBeLessThanOrEqual(4);
        for (const id of slowIds) {
          expect(initCountByActivity.get(id) ?? 0).toBeLessThanOrEqual(1);
        }

        // t=5s: initial listTools / listResources return at the 5s ceiling and MUST NOT contain Fast A.
        await vi.advanceTimersByTimeAsync(3_000);
        const [initialTools, initialResources] = await Promise.all([
          toolsPromise,
          resourcesPromise,
        ]);
        expect(
          initialTools.tools.some((t) => t.name.endsWith("_fast_a_tool")),
        ).toBe(false);
        expect(initialResources.resources).toEqual([]);
        // Wave 1 (slow 1..4) timed out at 5s; wave 2 (slow 5..8) started within concurrency limit.
        expect(maxConcurrentInitCount).toBeLessThanOrEqual(4);

        // t=6s: release late-resolving wave-1 promises (and also mark slow-5 stopped
        // so the t=6s poll aborts it in flight, then release slow-5 late).
        activities.get("act-slow-5")!.lifecycle = "stopped";
        await vi.advanceTimersByTimeAsync(1_000);
        for (const id of slowIds.slice(0, 5)) {
          releaseSlowInit.get(id)?.();
        }
        await vi.advanceTimersByTimeAsync(0);

        // t=11s: wave 2 (slow 6..8) times out at 10s; release their late-resolving promises too.
        await vi.advanceTimersByTimeAsync(5_000);
        for (const id of slowIds.slice(5)) {
          releaseSlowInit.get(id)?.();
        }
        await vi.advanceTimersByTimeAsync(0);

        // No late resurrection and no duplicate discovery attempts for any generation.
        expect(toolsChangedCount).toBe(2);
        expect(resourcesChangedCount).toBe(2);
        expect(maxConcurrentInitCount).toBeLessThanOrEqual(4);
        for (const id of slowIds) {
          expect(initCountByActivity.get(id)).toBe(1);
        }
        const finalTools = await mcpClient.listTools();
        const finalResources = await mcpClient.listResources();
        expect(
          finalTools.tools.some(
            (t) =>
              t.name.endsWith("_fast_a_tool") || t.name.includes("_slow_tool_"),
          ),
        ).toBe(false);
        expect(finalResources.resources).toEqual([]);
      } finally {
        await Promise.all([mcpClient.close(), server.close()]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces unified <=4 discovery concurrency across mixed polling and explicit session_open, preserving same-generation dedupe, queued cancellation, explicit retry, and 2s independent polling (WI28)", async () => {
    vi.useFakeTimers();
    try {
      const hangIds = ["act-hang-1", "act-hang-2", "act-hang-3", "act-hang-4"];
      const releaseHang = new Map<string, () => void>();
      const initCountByActivity = new Map<string, number>();
      let inFlightInitCount = 0;
      let maxConcurrentInitCount = 0;
      let retryShouldFail = true;

      const { client, activities } = createBridgeMockClient({
        initialActivities: [
          ...hangIds.map((actId, idx) => ({
            activityId: actId,
            sessionId: `sess-hang-${idx + 1}`,
            appCid: `bafyapp-hang-${idx + 1}`,
            lifecycle: "running" as const,
            app: {
              toolPages: [
                {
                  tools: [
                    {
                      name: `hang_tool_${idx + 1}`,
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              ],
            },
          })),
          {
            activityId: "act-queued-5",
            sessionId: "sess-queued-5",
            appCid: "bafyapp-queued-5",
            lifecycle: "running",
            app: {
              toolPages: [
                {
                  tools: [
                    { name: "queued_5_tool", inputSchema: { type: "object" } },
                  ],
                },
              ],
              resourcePages: [
                {
                  resources: [
                    { uri: "ui://queued-5/index.html", name: "Queued 5 UI" },
                  ],
                },
              ],
            },
          },
        ],
      });

      const originalActivityRequest =
        client.activityRequest.getMockImplementation() as (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => Promise<{
          payload: { data: string; encoding: string };
        }>;

      client.activityRequest.mockImplementation(
        async (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => {
          const parsed = JSON.parse(
            Buffer.from(input.payload.data, "base64url").toString("utf8"),
          ) as {
            id?: number;
            method?: string;
          };
          if (parsed.method === "initialize") {
            initCountByActivity.set(
              input.activityId,
              (initCountByActivity.get(input.activityId) ?? 0) + 1,
            );
            inFlightInitCount += 1;
            maxConcurrentInitCount = Math.max(
              maxConcurrentInitCount,
              inFlightInitCount,
            );
            let counted = true;
            const releaseCount = () => {
              if (!counted) return;
              counted = false;
              inFlightInitCount -= 1;
            };
            opts?.signal?.addEventListener("abort", releaseCount, {
              once: true,
            });
            try {
              if (hangIds.includes(input.activityId)) {
                await new Promise<void>((resolve) => {
                  releaseHang.set(input.activityId, resolve);
                });
              }
              if (input.activityId === "act-retry" && retryShouldFail) {
                return {
                  payload: {
                    encoding: "base64url",
                    data: Buffer.from(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        error: { code: -32601, message: "not ready" },
                      }),
                      "utf8",
                    ).toString("base64url"),
                  },
                };
              }
              return await originalActivityRequest(input, opts);
            } finally {
              releaseCount();
            }
          }
          return await originalActivityRequest(input, opts);
        },
      );

      const server = createL1McpServer({
        client: client as unknown as WorkbenchClient,
        bridgeOptions: {
          pollIntervalMs: 2_000,
          initialSyncTimeoutMs: 5_000,
          discoveryTimeoutMs: 5_000,
          maxConcurrentDiscoveries: 4,
        },
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });

      await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);
      try {
        // Trigger initial sync: act-hang-1..4 occupy all 4 worker slots; act-queued-5 is queued.
        const initialListPromise = mcpClient.listTools();
        await vi.advanceTimersByTimeAsync(100);
        expect(inFlightInitCount).toBe(4);
        expect(maxConcurrentInitCount).toBe(4);
        expect(initCountByActivity.get("act-queued-5") ?? 0).toBe(0);

        // Explicit session_open reusing the queued 5th activity (plus a concurrent duplicate open)
        // must NOT bypass the 4-worker budget or emit a 5th initialize request.
        const open5a = mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-queued-5" },
        });
        const open5b = mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-queued-5" },
        });

        // Also open a 6th activity that gets queued and then cancelled via session_close
        // before any worker slot frees up.
        activities.set("act-queued-6", {
          activityId: "act-queued-6",
          sessionId: "sess-queued-6",
          appCid: "bafyapp-queued-6",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  { name: "queued_6_tool", inputSchema: { type: "object" } },
                ],
              },
            ],
          },
        });
        const open6 = mcpClient.callTool({
          name: "session_open",
          arguments: { appCid: "bafyapp-queued-6" },
        });

        await vi.advanceTimersByTimeAsync(100);
        expect(inFlightInitCount).toBe(4);
        expect(maxConcurrentInitCount).toBe(4);
        expect(initCountByActivity.get("act-queued-5") ?? 0).toBe(0);
        expect(initCountByActivity.get("act-queued-6") ?? 0).toBe(0);

        // Suspending act-queued-6 while queued must cancel its queued discovery and
        // resolve open6 immediately with SESSION_UNAVAILABLE without ever calling initialize.
        await mcpClient.callTool({
          name: "session_suspend",
          arguments: { activityId: "act-queued-6" },
        });
        const open6Json = parseToolJson(await open6) as {
          bridge: { status: string; reason?: string };
        };
        expect(open6Json.bridge).toEqual({
          status: "unavailable",
          toolCount: 0,
          resourceCount: 0,
          reason: "SESSION_UNAVAILABLE",
        });
        expect(initCountByActivity.get("act-queued-6") ?? 0).toBe(0);

        // At t=2s, independent 2s polling must still run activityList despite 4 hung workers.
        await vi.advanceTimersByTimeAsync(1_800);
        expect(client.activityList).toHaveBeenCalledTimes(2);
        expect(maxConcurrentInitCount).toBe(4);

        // At t=5s, act-hang-1..4 time out and abort; a worker slot opens and picks up
        // act-queued-5 once, resolving both open5a and open5b cleanly as ready.
        await vi.advanceTimersByTimeAsync(3_100);
        await initialListPromise;
        const [res5a, res5b] = await Promise.all([open5a, open5b]);
        expect((parseToolJson(res5a) as { bridge: unknown }).bridge).toEqual({
          status: "ready",
          toolCount: 1,
          resourceCount: 1,
        });
        expect((parseToolJson(res5b) as { bridge: unknown }).bridge).toEqual({
          status: "ready",
          toolCount: 1,
          resourceCount: 1,
        });
        expect(initCountByActivity.get("act-queued-5")).toBe(1);
        expect(maxConcurrentInitCount).toBe(4);

        // Release hung initialize promises late to ensure no side effects.
        for (const id of hangIds) {
          releaseHang.get(id)?.();
        }
        await vi.advanceTimersByTimeAsync(0);

        // Explicit retry via session_open still bypasses negativeCache while using the worker pool.
        activities.set("act-retry", {
          activityId: "act-retry",
          sessionId: "sess-retry-1",
          appCid: "bafyapp-retry",
          lifecycle: "running",
          app: {
            toolPages: [
              {
                tools: [
                  { name: "retry_tool", inputSchema: { type: "object" } },
                ],
              },
            ],
          },
        });
        // Next poll picks up act-retry and caches failure.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(initCountByActivity.get("act-retry")).toBe(1);
        const toolsBeforeRetry = await mcpClient.listTools();
        expect(
          toolsBeforeRetry.tools.some((t) => t.name.endsWith("_retry_tool")),
        ).toBe(false);

        // Now allow initialize to succeed and explicitly open act-retry.
        retryShouldFail = false;
        const retryOpenRes = parseToolJson(
          await mcpClient.callTool({
            name: "session_open",
            arguments: { appCid: "bafyapp-retry" },
          }),
        ) as { bridge: unknown };
        expect(retryOpenRes.bridge).toEqual({
          status: "ready",
          toolCount: 1,
          resourceCount: 0,
        });
        expect(initCountByActivity.get("act-retry")).toBe(2);
        expect(maxConcurrentInitCount).toBe(4);
      } finally {
        await Promise.all([mcpClient.close(), server.close()]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps concurrent explicit session_open calls at <=4 in-flight discoveries and guarantees bounded open return when all slots are hung (WI28)", async () => {
    vi.useFakeTimers();
    try {
      const openIds = Array.from({ length: 7 }, (_, i) => `act-open-${i + 1}`);
      const hangIds = new Set(openIds.slice(0, 4));
      const releaseHang = new Map<string, () => void>();
      const initCountByActivity = new Map<string, number>();
      let inFlightInitCount = 0;
      let maxConcurrentInitCount = 0;

      const { client } = createBridgeMockClient({
        initialActivities: openIds.map((actId, idx) => ({
          activityId: actId,
          sessionId: `sess-open-${idx + 1}`,
          appCid: `bafyapp-open-${idx + 1}`,
          lifecycle: "running" as const,
          app: {
            toolPages: [
              {
                tools: [
                  {
                    name: `open_tool_${idx + 1}`,
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
          },
        })),
      });

      const originalActivityRequest =
        client.activityRequest.getMockImplementation() as (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => Promise<{
          payload: { data: string; encoding: string };
        }>;

      client.activityRequest.mockImplementation(
        async (
          input: {
            activityId: string;
            expectedSessionId?: string;
            payload: { data: string };
          },
          opts?: { signal?: AbortSignal },
        ) => {
          const parsed = JSON.parse(
            Buffer.from(input.payload.data, "base64url").toString("utf8"),
          ) as {
            method?: string;
          };
          if (parsed.method === "initialize") {
            initCountByActivity.set(
              input.activityId,
              (initCountByActivity.get(input.activityId) ?? 0) + 1,
            );
            inFlightInitCount += 1;
            maxConcurrentInitCount = Math.max(
              maxConcurrentInitCount,
              inFlightInitCount,
            );
            let counted = true;
            const releaseCount = () => {
              if (!counted) return;
              counted = false;
              inFlightInitCount -= 1;
            };
            opts?.signal?.addEventListener("abort", releaseCount, {
              once: true,
            });
            try {
              if (hangIds.has(input.activityId)) {
                await new Promise<void>((resolve) => {
                  releaseHang.set(input.activityId, resolve);
                });
              }
              return await originalActivityRequest(input, opts);
            } finally {
              releaseCount();
            }
          }
          return await originalActivityRequest(input, opts);
        },
      );

      const server = createL1McpServer({
        client: client as unknown as WorkbenchClient,
        bridgeOptions: {
          pollIntervalMs: 0,
          initialSyncTimeoutMs: 5_000,
          discoveryTimeoutMs: 5_000,
          maxConcurrentDiscoveries: 4,
        },
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });

      await Promise.all([server.connect(sTrans), mcpClient.connect(cTrans)]);
      try {
        // Launch 7 concurrent explicit session_open calls (+1 duplicate for act-open-5)
        // before any initial list sync has run.
        const openPromises = [
          ...openIds.map((actId, idx) =>
            mcpClient.callTool({
              name: "session_open",
              arguments: { appCid: `bafyapp-open-${idx + 1}` },
            }),
          ),
          mcpClient.callTool({
            name: "session_open",
            arguments: { appCid: "bafyapp-open-5" },
          }),
        ];

        await vi.advanceTimersByTimeAsync(100);
        // Peak concurrency across all concurrent session_open calls is strictly capped at 4.
        expect(inFlightInitCount).toBe(4);
        expect(maxConcurrentInitCount).toBe(4);
        expect(initCountByActivity.get("act-open-5") ?? 0).toBe(0);
        expect(initCountByActivity.get("act-open-6") ?? 0).toBe(0);
        expect(initCountByActivity.get("act-open-7") ?? 0).toBe(0);

        // At t=5s, every session_open settles within the bounded discoveryTimeoutMs ceiling.
        await vi.advanceTimersByTimeAsync(4_900);
        const openResults = await Promise.all(openPromises);
        for (let i = 0; i < 4; i += 1) {
          expect(
            (parseToolJson(openResults[i]!) as { bridge: unknown }).bridge,
          ).toEqual({
            status: "unavailable",
            toolCount: 0,
            resourceCount: 0,
            reason: "DISCOVERY_TIMEOUT",
          });
        }
        for (let i = 4; i < openResults.length; i += 1) {
          const b = (
            parseToolJson(openResults[i]!) as {
              bridge: { status: string; reason?: string };
            }
          ).bridge;
          expect(["ready", "unavailable"]).toContain(b.status);
          if (b.status === "unavailable") {
            expect(b.reason).toBe("DISCOVERY_TIMEOUT");
          }
        }

        // Allow queued act-open-5..7 to finish in freed worker slots and publish.
        await vi.advanceTimersByTimeAsync(100);
        for (const id of hangIds) {
          releaseHang.get(id)?.();
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(maxConcurrentInitCount).toBe(4);
        for (const id of openIds) {
          expect(initCountByActivity.get(id)).toBe(1);
        }
        const toolsAfter = await mcpClient.listTools();
        for (const idx of [5, 6, 7]) {
          expect(
            toolsAfter.tools.some((t) => t.name.endsWith(`_open_tool_${idx}`)),
          ).toBe(true);
        }
        for (const idx of [1, 2, 3, 4]) {
          expect(
            toolsAfter.tools.some((t) => t.name.endsWith(`_open_tool_${idx}`)),
          ).toBe(false);
        }
      } finally {
        await Promise.all([mcpClient.close(), server.close()]);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("l1-mcp-ui-relay executed behavior", { tags: ["unit"] }, () => {
  it("enforces directional allowlists, correlates pending IDs, filters unknown/model-only tools, and restores resources/read response URIs", () => {
    const wrapped = wrapHtmlWithUiRelay({
      originalHtml: "<!doctype html><html><body>App</body></html>",
      rawToExposedTool: new Map([["save", "ipab_tok1_0_save"]]),
      rawToExposedResource: new Map([
        ["ui://app/panel.html", "ui://ipab-tok1/0/index.html"],
      ]),
    });

    const configMatch =
      /<script id="ipab-relay-config" type="application\/json">([\s\S]*?)<\/script>/u.exec(
        wrapped,
      );
    const scriptMatch =
      /<script>\s*(\(function\(\)\{[\s\S]*?\}\)\(\);)\s*<\/script>/u.exec(
        wrapped,
      );
    expect(configMatch).not.toBeNull();
    expect(scriptMatch).not.toBeNull();

    const parentReceived: unknown[] = [];
    const childReceived: unknown[] = [];
    const listeners = new Map<string, ((ev: unknown) => void)[]>();

    const childWindow = {
      postMessage: (msg: unknown) => {
        childReceived.push(msg);
      },
    };
    const parentWindow = {
      postMessage: (msg: unknown) => {
        parentReceived.push(msg);
      },
    };
    const iframeEl = {
      srcdoc: "",
      contentWindow: childWindow,
    };
    const configEl = {
      textContent: configMatch![1]!,
    };

    const sandboxWindow = {
      parent: parentWindow,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        const arr = listeners.get(type) ?? [];
        listeners.set(
          type,
          arr.filter((x) => x !== fn),
        );
      },
    };

    const sandbox = {
      window: sandboxWindow,
      document: {
        getElementById: (id: string) => {
          if (id === "ipab-relay-config") return configEl;
          if (id === "ipab-app-frame") return iframeEl;
          return null;
        },
      },
    };

    vm.runInNewContext(scriptMatch![1]!, sandbox);
    expect(iframeEl.srcdoc).toContain("App");

    const dispatchMessage = (source: unknown, data: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ source, data });
      }
    };

    // 1. Child -> Parent allowlisted tools/call rewrites tool name
    dispatchMessage(childWindow, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "save", arguments: { a: 1 } },
    });
    expect(parentReceived).toHaveLength(1);
    expect(parentReceived[0]).toEqual({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "ipab_tok1_0_save", arguments: { a: 1 } },
    });

    // 2. Child -> Parent unknown / model-only tool is blocked and returns -32602 to child
    dispatchMessage(childWindow, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "secret_model_tool", arguments: {} },
    });
    expect(parentReceived).toHaveLength(1);
    expect(childReceived).toHaveLength(1);
    expect(childReceived[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      error: { code: -32601 },
    });

    // 3. Child -> Parent non-allowlisted method is blocked with -32601
    dispatchMessage(childWindow, {
      jsonrpc: "2.0",
      id: 12,
      method: "sampling/createMessage",
      params: {},
    });
    expect(parentReceived).toHaveLength(1);
    expect(childReceived).toHaveLength(2);
    expect(childReceived[1]).toMatchObject({
      jsonrpc: "2.0",
      id: 12,
      error: { code: -32601 },
    });

    // 4. Child -> Parent resources/read rewrites URI and parent response restores contents[].uri by id
    dispatchMessage(childWindow, {
      jsonrpc: "2.0",
      id: "r1",
      method: "resources/read",
      params: { uri: "ui://app/panel.html" },
    });
    expect(parentReceived).toHaveLength(2);
    expect(parentReceived[1]).toEqual({
      jsonrpc: "2.0",
      id: "r1",
      method: "resources/read",
      params: { uri: "ui://ipab-tok1/0/index.html" },
    });

    dispatchMessage(parentWindow, {
      jsonrpc: "2.0",
      id: "r1",
      result: {
        contents: [
          {
            uri: "ui://ipab-tok1/0/index.html",
            mimeType: "text/html",
            text: "ok",
          },
        ],
      },
    });
    expect(childReceived).toHaveLength(3);
    expect(childReceived[2]).toEqual({
      jsonrpc: "2.0",
      id: "r1",
      result: {
        contents: [
          {
            uri: "ui://app/panel.html",
            mimeType: "text/html",
            text: "ok",
          },
        ],
      },
    });

    // 5. Uncorrelated parent response ID is dropped
    dispatchMessage(parentWindow, {
      jsonrpc: "2.0",
      id: "unknown-id",
      result: { ok: true },
    });
    expect(childReceived).toHaveLength(3);

    // 6. Parent -> Child allowlisted notification forwarded; non-allowlisted method dropped
    dispatchMessage(parentWindow, {
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "dark" },
    });
    expect(childReceived).toHaveLength(4);
    dispatchMessage(parentWindow, {
      jsonrpc: "2.0",
      id: 99,
      method: "evil/method",
      params: {},
    });
    expect(childReceived).toHaveLength(4);
  });
});
