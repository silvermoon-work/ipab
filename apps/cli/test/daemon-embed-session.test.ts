import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../src/context.js";
import type { PreparedRun } from "../src/daemon-client.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { createConsoleGrant } from "../src/system-console.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { consoleFixtureApp, content } from "./helpers.js";
import * as embedModule from "../src/daemon-embed-session.js";
import {
  createEmbedKernelChannelHandler,
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  DEFAULT_EMBED_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG,
  DEFAULT_STATIC_ASSET_CSP_POLICY,
  EmbedSessionError,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  normalizeEmbedSessionOpenRequest,
  resolveEmbedControlParams,
  resolveEmbedDetachRequest,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  resolveEmbedSizingPolicy,
  resolveStaticAssetCspPolicy,
  type EmbedLimitsConfig,
  type EmbedSessionOpenRequest,
  type EmbedDetachRequest,
  type EmbedEventsRequest,
  type EmbedControlParamsInput,
  type EmbedRpcRequest,
} from "../src/daemon-embed-session.js";
import { MCP_APPS_MIME_TYPE } from "../src/daemon-mcp-shell.js";
import {
  createKernelChannelTransport,
  SessionRegistry,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { HostError } from "../src/host-error.js";
import { ContextHandler, ContextServer } from "../src/ipc.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";

const TEST_WORK_ROOT = resolve(import.meta.dirname, "..", ".test-work");

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

function makePreparedRun(params: {
  readonly runId: string;
  readonly origin: "open" | "exec";
  readonly appCid: string;
  readonly dir: string;
  readonly targetCid?: string | null;
}): PreparedRun {
  return {
    runId: params.runId,
    origin: params.origin,
    appCid: params.appCid,
    entryPath: join(params.dir, "index.js"),
    argv: [],
    ...(params.targetCid ? { targetCid: params.targetCid } : {}),
    supportedSchemas: [],
    logConfig: { enabled: false },
  };
}

interface UnixfsTree {
  readonly [name: string]: string | Uint8Array | UnixfsTree;
}

async function putUnixfsTree(
  store: IpfsStore,
  tree: UnixfsTree,
): Promise<{ readonly cid: CID; readonly bytesLength: number }> {
  const links: Array<{ Name: string; Hash: CID; Tsize: number }> = [];
  for (const [name, value] of Object.entries(tree)) {
    if (typeof value === "string" || value instanceof Uint8Array) {
      const bytes =
        typeof value === "string" ? new TextEncoder().encode(value) : value;
      const cid = CID.createV1(0x55, await sha256.digest(bytes));
      await store.put(cid, bytes);
      links.push({ Name: name, Hash: cid, Tsize: bytes.byteLength });
    } else {
      const child = await putUnixfsTree(store, value);
      links.push({ Name: name, Hash: child.cid, Tsize: child.bytesLength });
    }
  }
  const encoded = await encodeUnixfsDirectory(links);
  await store.put(encoded.cid, encoded.bytes);
  return { cid: encoded.cid, bytesLength: encoded.bytes.byteLength };
}

function createInMemoryChannelPair(name = "ipab.mcp"): {
  readonly serverSide: KernelChannelEndpoint;
  readonly clientSide: KernelChannelEndpoint;
} {
  let closed = false;
  const serverMsg = new Set<(m: JsonRpcMessage) => void>();
  const clientMsg = new Set<(m: JsonRpcMessage) => void>();
  const serverClose = new Set<(r?: string) => void>();
  const clientClose = new Set<(r?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const fn of [...serverClose]) fn(reason);
    for (const fn of [...clientClose]) fn(reason);
    serverMsg.clear();
    clientMsg.clear();
    serverClose.clear();
    clientClose.clear();
  };

  const makeSide = (
    myMsg: Set<(m: JsonRpcMessage) => void>,
    peerMsg: Set<(m: JsonRpcMessage) => void>,
    myClose: Set<(r?: string) => void>,
  ): KernelChannelEndpoint => ({
    channelId: `ch-${randomUUID()}`,
    name,
    get closed() {
      return closed;
    },
    send(payload) {
      if (closed) return Promise.reject(new Error("Channel closed"));
      const cloned = structuredClone(payload);
      queueMicrotask(() => {
        if (closed) return;
        for (const fn of [...peerMsg]) fn(cloned);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      if (closed) return () => {};
      myMsg.add(listener);
      return () => {
        myMsg.delete(listener);
      };
    },
    onClose(listener) {
      if (closed) return () => {};
      myClose.add(listener);
      return () => {
        myClose.delete(listener);
      };
    },
    close(reason) {
      closeBoth(reason);
      return Promise.resolve();
    },
  });

  return {
    serverSide: makeSide(serverMsg, clientMsg, serverClose),
    clientSide: makeSide(clientMsg, serverMsg, clientClose),
  };
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendRawHttp(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bodyBytes = Buffer.concat(chunks);
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: bodyBytes.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

interface MockToolDef {
  readonly name: string;
  readonly description: string;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
  };
  readonly uiResourceUri?: string;
}

interface MockViewDef {
  readonly uri: string;
  readonly name: string;
  readonly html: string;
  readonly prefersBorder?: boolean;
  readonly assetEntry?: string;
}

interface MockChannelAppOptions {
  readonly views?: readonly MockViewDef[];
  readonly tools?: readonly MockToolDef[];
  readonly extraResources?: Readonly<Record<string, string>>;
  readonly lifecycle?: { readonly kind: "open-v1" };
  readonly onShutdownRequest?: (params: {
    readonly requestId: string;
    readonly reason: string;
  }) => Promise<{
    readonly decision: "accepted" | "rejected" | "unhandled";
    readonly reason?: string;
    readonly code?: string;
  } | null>;
  readonly onToolCall?: (
    name: string,
    args: Record<string, unknown>,
  ) => {
    readonly isError?: boolean;
    readonly content: Array<{ readonly type: "text"; readonly text: string }>;
    readonly structuredContent?: Record<string, unknown>;
  };
}

interface MockAppHandle {
  readonly managed: ManagedDaemonApp;
  readonly receivedToolCalls: string[];
  crash(): void;
}

async function createMockChannelApp(
  opts: MockChannelAppOptions = {},
): Promise<MockAppHandle> {
  const views = opts.views ?? [
    {
      uri: "ui://app/main",
      name: "Main",
      html: "<!DOCTYPE html><html><body><h1>Mock App</h1></body></html>",
    },
  ];
  const tools: readonly MockToolDef[] = opts.tools ?? [
    {
      name: "note_get",
      description: "Read note",
      annotations: { readOnlyHint: true },
      ...(views[0] ? { uiResourceUri: views[0].uri } : {}),
    },
    {
      name: "note_update",
      description: "Update note",
      annotations: { readOnlyHint: false },
    },
    {
      name: "note_delete",
      description: "Delete note",
      annotations: { destructiveHint: true },
    },
    {
      name: "open_save",
      description: "Save note checkpoint",
      annotations: { readOnlyHint: false },
    },
    {
      name: "save",
      description: "Save checkpoint",
      annotations: { readOnlyHint: false },
    },
    {
      name: "close",
      description: "Close app",
      annotations: { readOnlyHint: false },
    },
  ];
  const receivedToolCalls: string[] = [];

  const pair = createInMemoryChannelPair("ipab.mcp");
  let resolveExit!: (exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitCode: number;
    readonly cancelled: boolean;
    readonly outputCid: string | null;
  }) => void;
  let settled = false;
  const exited = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitCode: number;
    readonly cancelled: boolean;
    readonly outputCid: string | null;
  }>((res) => {
    resolveExit = (exit) => {
      if (settled) return;
      settled = true;
      res(exit);
    };
  });

  const server = new Server(
    { name: "embed-test-app", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: "object", properties: {} },
      ...(t.annotations ? { annotations: t.annotations } : {}),
      ...(t.uiResourceUri
        ? { _meta: { ui: { resourceUri: t.uiResourceUri } } }
        : {}),
    })),
  }));

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [
      ...views.map((v) => ({
        uri: v.uri,
        name: v.name,
        mimeType: MCP_APPS_MIME_TYPE,
        ...(v.assetEntry
          ? { _meta: { ui: { assetEntry: v.assetEntry } } }
          : {}),
      })),
      ...Object.keys(opts.extraResources ?? {}).map((uri) => ({
        uri,
        name: uri,
        mimeType: "application/json",
      })),
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, (req) => {
    const view = views.find((v) => v.uri === req.params.uri);
    if (view) {
      return {
        contents: [
          {
            uri: view.uri,
            mimeType: MCP_APPS_MIME_TYPE,
            text: view.html,
            _meta: {
              ui: {
                ...(view.prefersBorder !== undefined
                  ? { prefersBorder: view.prefersBorder }
                  : {}),
                ...(view.assetEntry ? { assetEntry: view.assetEntry } : {}),
              },
            },
          },
        ],
      };
    }
    const extra = opts.extraResources?.[req.params.uri];
    if (extra !== undefined) {
      return {
        contents: [
          {
            uri: req.params.uri,
            mimeType: "application/json",
            text: extra,
          },
        ],
      };
    }
    throw new Error(`Unknown resource: ${req.params.uri}`);
  });

  server.setRequestHandler(CallToolRequestSchema, (req) => {
    receivedToolCalls.push(req.params.name);
    if (req.params.name === "close") {
      queueMicrotask(() => {
        void pair.serverSide.close("closed");
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: null,
        });
      });
    }
    if (opts.onToolCall) {
      return opts.onToolCall(req.params.name, req.params.arguments ?? {});
    }
    return {
      content: [{ type: "text", text: `ok:${req.params.name}` }],
      structuredContent: { ok: true, tool: req.params.name },
    };
  });

  const transport = createKernelChannelTransport(pair.clientSide);
  await server.connect(transport);

  const managed: ManagedDaemonApp = {
    pid: 42424,
    ready: Promise.resolve({
      kind: "channel",
      endpoint: pair.serverSide,
      ...(opts.lifecycle ? { metadata: { lifecycle: opts.lifecycle } } : {}),
    }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
    supportsShutdownNegotiation: true,
    requestShutdown: async (params) => {
      if (opts.onShutdownRequest) {
        const custom = await opts.onShutdownRequest({
          requestId: params.requestId,
          reason: params.reason,
        });
        if (!custom) return null;
        if (custom.decision === "accepted") {
          queueMicrotask(() => {
            void pair.serverSide.close("shutdown_negotiation");
            resolveExit({
              code: 0,
              signal: null,
              exitCode: 0,
              cancelled: false,
              outputCid: null,
            });
          });
        }
        return {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: params.requestId,
          decision: custom.decision,
          ...(custom.reason !== undefined ? { reason: custom.reason } : {}),
          ...(custom.code !== undefined ? { code: custom.code } : {}),
        };
      }
      queueMicrotask(() => {
        void pair.serverSide.close("shutdown_negotiation");
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: null,
        });
      });
      return {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: params.requestId,
        decision: "accepted",
      };
    },
    close: async () => {
      await pair.serverSide.close("closed");
      resolveExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: null,
      });
    },
    kill: async () => {
      await pair.serverSide.close("killed");
      resolveExit({
        code: null,
        signal: "SIGKILL",
        exitCode: 137,
        cancelled: true,
        outputCid: null,
      });
    },
  };

  return {
    managed,
    receivedToolCalls,
    crash: () => {
      void pair.serverSide.close("crashed");
      resolveExit({
        code: 1,
        signal: null,
        exitCode: 1,
        cancelled: false,
        outputCid: null,
      });
    },
  };
}

class MockIpcTransport {
  connected = true;
  private readonly parentListeners = new Map<
    string,
    Set<(...args: unknown[]) => void>
  >();
  private readonly childListeners = new Map<
    string,
    Set<(...args: unknown[]) => void>
  >();

  on(event: string, fn: (...args: unknown[]) => void): this {
    let set = this.parentListeners.get(event);
    if (!set) {
      set = new Set();
      this.parentListeners.set(event, set);
    }
    set.add(fn);
    return this;
  }

  once(event: string, fn: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      fn(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, fn: (...args: unknown[]) => void): this {
    this.parentListeners.get(event)?.delete(fn);
    return this;
  }

  removeListener(event: string, fn: (...args: unknown[]) => void): this {
    return this.off(event, fn);
  }

  send(frame: unknown, cb?: (err: Error | null) => void): boolean {
    if (!this.connected) {
      cb?.(new Error("Disconnected"));
      return false;
    }
    const cloned = structuredClone(frame);
    cb?.(null);
    queueMicrotask(() => {
      for (const fn of [...(this.childListeners.get("message") ?? [])]) {
        fn(cloned);
      }
    });
    return true;
  }

  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    for (const fn of [...(this.parentListeners.get("disconnect") ?? [])]) {
      fn();
    }
    for (const fn of [...(this.childListeners.get("disconnect") ?? [])]) {
      fn();
    }
  }

  port() {
    return {
      send: (frame: unknown) => {
        if (!this.connected) return false;
        const cloned = structuredClone(frame);
        queueMicrotask(() => {
          for (const fn of [...(this.parentListeners.get("message") ?? [])]) {
            fn(cloned);
          }
        });
        return true;
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        let set = this.childListeners.get(event);
        if (!set) {
          set = new Set();
          this.childListeners.set(event, set);
        }
        set.add(fn);
      },
      off: (event: string, fn: (...args: unknown[]) => void) => {
        this.childListeners.get(event)?.delete(fn);
      },
    };
  }
}

describe("daemon-embed-session (TC-E01..TC-E15)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  async function createWorkDir(prefix: string): Promise<string> {
    await mkdir(TEST_WORK_ROOT, { recursive: true });
    const dir = await mkdtemp(join(TEST_WORK_ROOT, `${prefix}-`));
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    return dir;
  }

  it("TC-E01: normalizes all boundary requests, limits, sizing policies, and CSP policies deterministically", () => {
    // 1. normalizeEmbedSessionOpenRequest — session branch
    expect(
      normalizeEmbedSessionOpenRequest({ kind: "session", sessionId: "s1" }),
    ).toEqual({
      kind: "session",
      sessionId: "s1",
      viewUri: null,
      readOnly: false,
    });
    expect(
      normalizeEmbedSessionOpenRequest({
        kind: "session",
        sessionId: "s1",
        viewUri: "ui://note/main",
        readOnly: true,
      }),
    ).toEqual({
      kind: "session",
      sessionId: "s1",
      viewUri: "ui://note/main",
      readOnly: true,
    });

    // 2. normalizeEmbedSessionOpenRequest — target branch
    expect(
      normalizeEmbedSessionOpenRequest({
        kind: "target",
        target: "ipab://local/notes/a",
      }),
    ).toEqual({
      kind: "target",
      target: "ipab://local/notes/a",
      swarm: null,
      appCid: null,
      newSession: false,
      viewUri: null,
      readOnly: false,
    });
    expect(
      normalizeEmbedSessionOpenRequest({
        kind: "target",
        target: "bafy123",
        swarm: "team",
        appCid: "bafyapp",
        newSession: true,
        viewUri: "ui://app/v2",
        readOnly: true,
      }),
    ).toEqual({
      kind: "target",
      target: "bafy123",
      swarm: "team",
      appCid: "bafyapp",
      newSession: true,
      viewUri: "ui://app/v2",
      readOnly: true,
    });

    // 3. resolveEmbedControlParams
    const defaultCtrl = resolveEmbedControlParams();
    expect(defaultCtrl).toEqual(DEFAULT_EMBED_CONTROL_PARAMS);
    expect(defaultCtrl.sizing).toEqual(DEFAULT_EMBED_AUTO_HEIGHT_SIZING);

    const partialCtrl = resolveEmbedControlParams({
      sizing: { mode: "auto-height", minHeight: 200 },
      theme: "dark",
    });
    expect(partialCtrl).toEqual({
      sizing: {
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 200,
        maxHeight: 4096,
        initialHeight: 320,
      },
      displayMode: "inline",
      theme: "dark",
      readOnly: false,
    });

    const fixedCtrl = resolveEmbedControlParams({
      sizing: { mode: "fixed", height: 520, width: { kind: "fixed", px: 640 } },
      displayMode: "fullscreen",
      readOnly: true,
    });
    expect(fixedCtrl).toEqual({
      sizing: {
        mode: "fixed",
        width: { kind: "fixed", px: 640 },
        height: 520,
      },
      displayMode: "fullscreen",
      theme: "system",
      readOnly: true,
    });
    expect("minHeight" in fixedCtrl.sizing).toBe(false);
    expect("maxHeight" in fixedCtrl.sizing).toBe(false);
    expect("initialHeight" in fixedCtrl.sizing).toBe(false);

    // 4. resolveEmbedLimitsConfig + detach + events
    const defaultLimits = resolveEmbedLimitsConfig();
    expect(defaultLimits).toEqual(DEFAULT_EMBED_LIMITS_CONFIG);
    expect(defaultLimits).toEqual({
      maxEmbedsPerParent: 4,
      ephemeralCleanupGraceMs: 1500,
      httpMountTimeoutMs: 3000,
      initHandshakeTimeoutMs: 8000,
      eventPollTimeoutMs: 20000,
      maxDiscreteEventsPerEmbed: 32,
      surfaceTokenTtlMs: 900000,
      maxAutoHeightPx: 8192,
    });

    const customLimits = resolveEmbedLimitsConfig({
      ephemeralCleanupGraceMs: 2500,
      eventPollTimeoutMs: 5000,
    });
    expect(
      resolveEmbedDetachRequest({ embedId: "emb_01" }, customLimits),
    ).toEqual({
      embedId: "emb_01",
      dirtyPolicy: "negotiate-close",
      graceMs: 2500,
    });
    expect(
      resolveEmbedDetachRequest(
        { embedId: "emb_01", dirtyPolicy: "keep-detached", graceMs: 0 },
        customLimits,
      ),
    ).toEqual({
      embedId: "emb_01",
      dirtyPolicy: "keep-detached",
      graceMs: 0,
    });
    expect(() =>
      resolveEmbedDetachRequest(
        {
          embedId: "emb_01",
          dirtyPolicy: "save" as unknown as "negotiate-close",
          graceMs: 0,
        },
        customLimits,
      ),
    ).toThrow(/no longer supported/);
    expect(() =>
      resolveEmbedDetachRequest(
        {
          embedId: "emb_01",
          dirtyPolicy: "discard" as unknown as "negotiate-close",
          graceMs: 0,
        },
        customLimits,
      ),
    ).toThrow(/no longer supported/);
    expect(
      resolveEmbedEventsRequest({ embedId: "emb_01" }, customLimits),
    ).toEqual({
      embedId: "emb_01",
      afterSeq: 0,
      timeoutMs: 5000,
    });
    expect(
      resolveEmbedEventsRequest(
        { embedId: "emb_01", afterSeq: 7, timeoutMs: 1000 },
        customLimits,
      ),
    ).toEqual({
      embedId: "emb_01",
      afterSeq: 7,
      timeoutMs: 1000,
    });

    // 5. resolveStaticAssetCspPolicy
    expect(resolveStaticAssetCspPolicy()).toEqual(
      DEFAULT_STATIC_ASSET_CSP_POLICY,
    );
    expect(resolveStaticAssetCspPolicy({ allowEmbedFrames: true })).toEqual({
      allowEmbedFrames: true,
      allowPreviewImages: false,
      cacheControl: "private, no-cache",
    });
    expect(
      resolveStaticAssetCspPolicy({
        allowEmbedFrames: true,
        cacheControl: "no-store",
      }),
    ).toEqual({
      allowEmbedFrames: true,
      allowPreviewImages: false,
      cacheControl: "no-store",
    });

    // 6. Invalid sizing inputs rejected deterministically
    expect(() =>
      resolveEmbedSizingPolicy({ mode: "fixed", height: 0 }),
    ).toThrow(/positive finite/);
    expect(() =>
      resolveEmbedSizingPolicy({ mode: "fixed", height: Number.NaN }),
    ).toThrow(/positive finite/);
    expect(() =>
      resolveEmbedSizingPolicy({
        mode: "auto-height",
        minHeight: 500,
        maxHeight: 200,
      }),
    ).toThrow(/cannot exceed/);
  });

  it.each([
    null,
    [],
    {},
    { kind: "other" },
    { kind: "session", sessionId: 7 },
    { kind: "session", sessionId: " " },
    { kind: "target", target: 7 },
    { kind: "target", target: "\t" },
  ])("rejects malformed embed open input %j at the boundary", (request) => {
    expect(() =>
      normalizeEmbedSessionOpenRequest(request as EmbedSessionOpenRequest),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  it("normalizes whitespace in embed references and discards blank optional overrides", () => {
    expect(
      normalizeEmbedSessionOpenRequest({
        kind: "session",
        sessionId: " session-1 ",
        viewUri: " ",
      }),
    ).toEqual({
      kind: "session",
      sessionId: "session-1",
      viewUri: null,
      readOnly: false,
    });
    expect(
      normalizeEmbedSessionOpenRequest({
        kind: "target",
        target: " ipab://local/note ",
        swarm: " ",
        appCid: "\t",
        viewUri: "",
      }),
    ).toEqual({
      kind: "target",
      target: "ipab://local/note",
      swarm: null,
      appCid: null,
      viewUri: null,
      readOnly: false,
      newSession: false,
    });
  });

  it.each([null, [], {}, { embedId: 4 }, { embedId: " " }])(
    "rejects malformed detach and poll identities %j before accessing attachments",
    (request) => {
      expect(() =>
        resolveEmbedDetachRequest(
          request as EmbedDetachRequest,
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        resolveEmbedEventsRequest(
          request as EmbedEventsRequest,
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    },
  );

  it.each(["overwrite", 5])(
    "rejects unsupported dirty policy %j instead of discarding edits",
    (dirtyPolicy) => {
      expect(() =>
        resolveEmbedDetachRequest(
          { embedId: "emb-1", dirtyPolicy } as EmbedDetachRequest,
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(/Invalid embed dirtyPolicy/);
    },
  );

  it.each([-1, 0.5, Number.POSITIVE_INFINITY])(
    "rejects unsafe poll cursors and grace periods (%s)",
    (invalid) => {
      expect(() =>
        resolveEmbedDetachRequest(
          { embedId: "emb-1", graceMs: invalid },
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(/non-negative integer/);
      expect(() =>
        resolveEmbedEventsRequest(
          { embedId: "emb-1", afterSeq: invalid },
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(/non-negative integer/);
      expect(() =>
        resolveEmbedEventsRequest(
          { embedId: "emb-1", timeoutMs: invalid },
          DEFAULT_EMBED_LIMITS_CONFIG,
        ),
      ).toThrow(/non-negative integer/);
    },
  );

  it.each([
    { displayMode: "window" },
    { displayMode: 1 },
    { theme: "sepia" },
    { theme: false },
  ])("rejects unsupported embed presentation %j", (input) => {
    expect(() =>
      resolveEmbedControlParams(input as EmbedControlParamsInput),
    ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  it("clamps automatic viewport heights and rejects invalid fixed dimensions and limits", () => {
    expect(
      resolveEmbedSizingPolicy({ mode: "auto-height", maxHeight: 200 }),
    ).toMatchObject({ minHeight: 120, maxHeight: 200, initialHeight: 200 });
    expect(
      resolveEmbedSizingPolicy({
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 100,
        maxHeight: 100_000,
        initialHeight: 200_000,
      }),
    ).toEqual({
      mode: "auto-height",
      width: { kind: "fill" },
      minHeight: 100,
      maxHeight: DEFAULT_EMBED_LIMITS_CONFIG.maxAutoHeightPx,
      initialHeight: DEFAULT_EMBED_LIMITS_CONFIG.maxAutoHeightPx,
    });
    expect(
      resolveEmbedSizingPolicy({
        mode: "auto-height",
        minHeight: 200,
        initialHeight: 1,
      }),
    ).toMatchObject({ minHeight: 200, initialHeight: 200 });
    for (const invalid of [-1, Number.POSITIVE_INFINITY]) {
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "fixed",
          height: 100,
          width: { kind: "fixed", px: invalid },
        }),
      ).toThrow(/sizing.width.px/);
      expect(() =>
        resolveEmbedLimitsConfig({ maxEmbedsPerParent: invalid }),
      ).toThrow(/non-negative integer/);
    }
    expect(
      resolveEmbedLimitsConfig({ maxEmbedsPerParent: 0 }).maxEmbedsPerParent,
    ).toBe(0);
  });

  it("TC-E02: privileged attach by sessionId returns Open-decoupled handles and 100% HTTP /ui/r/ frameUrls (including inline HTML)", async () => {
    const dir = await createWorkDir("tc-e02");
    const store = new IpfsStore({ dataDir: join(dir, "store") });
    cleanups.push(() => store.close());

    const multiAssets = await putUnixfsTree(store, {
      "index.html":
        "<!DOCTYPE html><html><body>Multi-file MCP App</body></html>",
      "main.js": "console.log('ok');",
    });
    const multiAssetsCid = multiAssets.cid.toV1().toString();
    const consoleCid = await fakeCid("console-app");
    const openAppCid = await fakeCid("open-note-app");
    const execAppCid = await fakeCid("exec-tool-app");
    const inlineAppCid = await fakeCid("inline-html-app");

    const consoleMock = await createMockChannelApp({
      views: [
        {
          uri: "ui://console/main",
          name: "Console",
          html: "<html>Console</html>",
        },
      ],
    });
    const openMock = await createMockChannelApp({
      views: [
        {
          uri: "ui://note/main",
          name: "Note",
          html: "<html>Note Fallback</html>",
          prefersBorder: true,
        },
      ],
    });
    const execMock = await createMockChannelApp({
      views: [
        {
          uri: "ui://tool/main",
          name: "Tool",
          html: "<html>Tool Fallback</html>",
          prefersBorder: false,
        },
      ],
    });
    const inlineHtml =
      "<!DOCTYPE html><html><body>Legacy Inline HTML View</body></html>";
    const inlineMock = await createMockChannelApp({
      views: [{ uri: "ui://inline/main", name: "Inline", html: inlineHtml }],
    });

    const mocksByApp = new Map<string, MockAppHandle>([
      [consoleCid, consoleMock],
      [openAppCid, openMock],
      [execAppCid, execMock],
      [inlineAppCid, inlineMock],
    ]);

    let daemonPort: number | null = null;
    let runSeq = 0;
    const runHost: SessionRunHost = {
      resolveAppAssetsBundle: (appCid) => {
        if (appCid === openAppCid || appCid === execAppCid) {
          return Promise.resolve({
            assetsBundleCid: multiAssetsCid,
            htmlEntries: ["index.html"],
          });
        }
        return Promise.resolve(null);
      },
      readAssetBundleFile: async (cid, relPath) => {
        if (cid !== multiAssetsCid) return { kind: "not-found" };
        try {
          const node = await store.read(`${cid}/${relPath}`);
          if (node.type === "directory") return { kind: "directory" };
          const chunks: Uint8Array[] = [];
          for await (const chunk of node.content()) chunks.push(chunk);
          return { kind: "file", bytes: Buffer.concat(chunks) };
        } catch {
          return { kind: "not-found" };
        }
      },
      prepareRun: (params) => {
        const appCid = params.appCid ?? openAppCid;
        return Promise.resolve(
          makePreparedRun({
            runId: `run-${String(++runSeq)}`,
            origin: params.origin,
            appCid,
            dir,
            targetCid: params.target
              ? "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"
              : null,
          }),
        );
      },
      runIpc: () => Promise.resolve(null),
      finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
      cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
    };

    const registry = new SessionRegistry({
      stateDir: dir,
      runHost,
      getDaemonPort: () => daemonPort,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      startManagedApp: (prepared) => mocksByApp.get(prepared.appCid)!.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const browserHost = createDaemonBrowserHostHandler(registry, {
      getPort: () => daemonPort,
    });
    const httpServer = createServer((req, res) => {
      void Promise.resolve(browserHost(req, res)).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404).end("Not Found");
        }
      });
    });
    await new Promise<void>((resListen) => {
      httpServer.listen(0, "127.0.0.1", resListen);
    });
    const port = (httpServer.address() as AddressInfo).port;
    daemonPort = port;
    cleanups.push(
      () =>
        new Promise<void>((resClose) => {
          httpServer.closeAllConnections();
          httpServer.close(() => {
            resClose();
          });
        }),
    );

    const consoleRes = await registry.execSession({ app: consoleCid });
    const openRes = await registry.openSession({
      target: "ipab://local/note-1",
      app: openAppCid,
    });
    const execRes = await registry.execSession({ app: execAppCid });
    const inlineRes = await registry.execSession({ app: inlineAppCid });

    const hOpen = await registry.embedManager.openEmbed(
      consoleRes.session.sessionId,
      { kind: "session", sessionId: openRes.session.sessionId },
      { kind: "privileged-console" },
    );
    const hExec = await registry.embedManager.openEmbed(
      consoleRes.session.sessionId,
      { kind: "session", sessionId: execRes.session.sessionId },
      { kind: "privileged-console" },
    );
    const hInline = await registry.embedManager.openEmbed(
      consoleRes.session.sessionId,
      { kind: "session", sessionId: inlineRes.session.sessionId },
      { kind: "privileged-console" },
    );

    const handles = [hOpen, hExec, hInline];
    const embedIds = new Set(handles.map((h) => h.embedId));
    expect(embedIds.size).toBe(3);

    for (const h of handles) {
      expect(h.uiKind).toBe("mcp-app");
      expect(h.embedId).toMatch(/^emb_[0-9a-f]{32}$/);
      expect(h.attachMode).toBe("attach");
      expect(h.status).toBe("active");
      expect(h.readOnly).toBe(false);
      // Open-protocol decoupling assertions
      expect("dirty" in h).toBe(false);
      expect("confirmedCid" in h).toBe(false);
      expect("pendingDraft" in h).toBe(false);

      if (h.uiKind === "mcp-app") {
        expect(h.frameUrl).toMatch(
          new RegExp(
            `^http://127\\.0\\.0\\.1:${String(port)}/ui/r/[^/]+/index\\.html$`,
          ),
        );
        expect(h.frameUrl).not.toContain("token");
        expect(h.embedShellUrl).toMatch(
          new RegExp(
            `^http://127\\.0\\.0\\.1:${String(port)}/ui/sessions/${h.childSessionId}/embed\\?embedToken=`,
          ),
        );
        expect(h.webUrl.length).toBeGreaterThan(0);

        const parsed = new URL(h.frameUrl);
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: parsed.pathname,
          headers: { host: `127.0.0.1:${String(port)}` },
        });
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toContain("text/html");
        if (h === hInline) {
          expect(res.body).toBe(inlineHtml);
        } else {
          expect(res.body).toContain("Multi-file MCP App");
        }
      }
    }

    if (hOpen.uiKind === "mcp-app") expect(hOpen.prefersBorder).toBe(true);
    if (hExec.uiKind === "mcp-app") expect(hExec.prefersBorder).toBe(false);

    // Registry metadata checks
    const consoleRec = registry.getEmbedSessionRecord(
      consoleRes.session.sessionId,
    )!;
    expect(consoleRec.childEmbedIds.size).toBe(3);
    for (const h of handles) {
      const childRec = registry.getEmbedSessionRecord(h.childSessionId)!;
      expect(childRec.embeddedViewports.has(h.embedId)).toBe(true);
      expect(childRec.ephemeralLifecycle).toEqual({ kind: "managed" });
      expect(
        registry
          .getEmbedSessionRecord(h.childSessionId)
          ?.embeddedViewports.has(h.embedId),
      ).toBe(true);
    }
  });

  it("TC-E03 & TC-E04: target ephemeral spawn, reuseKey reuse, appCid override, concurrent inFlightOpenByKey coalescing, and newSession=true", async () => {
    const dir = await createWorkDir("tc-e03-04");
    const consoleCid = await fakeCid("console");
    const defaultNoteCid = await fakeCid("open-note");
    const overrideAppCid = await fakeCid("alt-note-app");
    const bundleCid = await fakeCid("note-bundle");

    let launchCount = 0;
    let spawnDelayMs = 0;
    let runSeq = 0;

    const runHost: SessionRunHost = {
      resolveOpenTarget: (params) => {
        const chosenApp = params.appCid ?? defaultNoteCid;
        return Promise.resolve({
          reuseKey: `${params.target}::${chosenApp}`,
          kind: "uri",
          targetLabel: params.target,
          normalizedTarget: params.target,
          bundleCid,
          appCid: chosenApp,
          swarmUrl: null,
          openTarget: null,
        });
      },
      prepareRun: async (params) => {
        if (spawnDelayMs > 0) {
          await new Promise((r) => setTimeout(r, spawnDelayMs));
        }
        const appCid =
          params.preResolved?.appCid ?? params.appCid ?? defaultNoteCid;
        if (appCid !== consoleCid) launchCount++;
        const runId = `run-${String(++runSeq)}`;
        return makePreparedRun({
          runId,
          origin: params.origin,
          appCid,
          dir,
          targetCid: bundleCid,
        });
      },
      runIpc: () => Promise.resolve(null),
      finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
      cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
    };

    const appPool: MockAppHandle[] = [];
    const createManaged = async () => {
      const m = await createMockChannelApp();
      appPool.push(m);
      return m.managed;
    };

    // Pre-create mocks for synchronous startManagedApp hook
    const prebuilt: ManagedDaemonApp[] = [];
    for (let i = 0; i < 10; i++) {
      prebuilt.push(await createManaged());
    }
    let mockIdx = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      runHost,
      maxSessions: 12,
      embedLimits: { maxEmbedsPerParent: 12 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      startManagedApp: () => prebuilt[mockIdx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;

    // TC-E03: First open spawns ephemeral child
    const h1 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/notes/a" },
      { kind: "privileged-console" },
    );
    expect(h1.attachMode).toBe("ephemeral_spawn");
    expect(h1.uiKind).toBe("mcp-app");
    expect(launchCount).toBe(1);
    expect(
      registry.getEmbedSessionRecord(h1.childSessionId)!.ephemeralLifecycle,
    ).toEqual({
      kind: "ephemeral-active",
      ownerSessionId: consoleSession.sessionId,
    });

    // Second open reuses same childSessionId via reuseKey
    const h2 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/notes/a" },
      { kind: "privileged-console" },
    );
    expect(h2.childSessionId).toBe(h1.childSessionId);
    expect(h2.embedId).not.toBe(h1.embedId);
    expect(h2.attachMode).toBe("attach");
    expect(launchCount).toBe(1);
    expect(
      registry.getEmbedSessionRecord(h1.childSessionId)!.ephemeralLifecycle,
    ).toEqual({
      kind: "ephemeral-active",
      ownerSessionId: consoleSession.sessionId,
    });

    // Explicit appCid override spawns distinct session
    const h3 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      {
        kind: "target",
        target: "ipab://local/notes/a",
        appCid: overrideAppCid,
      },
      { kind: "privileged-console" },
    );
    expect(h3.childSessionId).not.toBe(h1.childSessionId);
    expect(h3.attachMode).toBe("ephemeral_spawn");
    expect(registry.getEmbedSessionRecord(h3.childSessionId)!.appCid).toBe(
      overrideAppCid,
    );
    expect(launchCount).toBe(2);

    // TC-E04: 3 concurrent default opens coalesce via inFlightOpenByKey
    launchCount = 0;
    spawnDelayMs = 60;
    const [c1, c2, c3] = await Promise.all([
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/notes/b" },
        { kind: "privileged-console" },
      ),
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/notes/b" },
        { kind: "privileged-console" },
      ),
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/notes/b" },
        { kind: "privileged-console" },
      ),
    ]);
    expect(launchCount).toBe(1);
    expect(c2.childSessionId).toBe(c1.childSessionId);
    expect(c3.childSessionId).toBe(c1.childSessionId);
    expect(new Set([c1.embedId, c2.embedId, c3.embedId]).size).toBe(3);
    expect([c1.attachMode, c2.attachMode, c3.attachMode]).toContain(
      "ephemeral_spawn",
    );
    expect(
      registry.getEmbedSessionRecord(c1.childSessionId)!.embeddedViewports.size,
    ).toBe(3);
    expect(
      registry.getEmbedSessionRecord(c1.childSessionId)!.ephemeralLifecycle,
    ).toEqual({
      kind: "ephemeral-active",
      ownerSessionId: consoleSession.sessionId,
    });

    // newSession: true skips reuse and spawns a new process
    spawnDelayMs = 10;
    const cNew = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/notes/b", newSession: true },
      { kind: "privileged-console" },
    );
    expect(launchCount).toBe(2);
    expect(cNew.childSessionId).not.toBe(c1.childSessionId);
    expect(cNew.attachMode).toBe("ephemeral_spawn");

    // Two concurrent newSession: true skip inFlightOpenByKey coalescing
    spawnDelayMs = 40;
    const [n1, n2] = await Promise.all([
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/notes/b", newSession: true },
        { kind: "privileged-console" },
      ),
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/notes/b", newSession: true },
        { kind: "privileged-console" },
      ),
    ]);
    expect(launchCount).toBe(4);
    expect(n1.childSessionId).not.toBe(n2.childSessionId);
  });

  it("TC-E05: handles EMBED_NO_APP_BOUND without spawning, auto-closes headless target with EMBED_NO_UI, and classifies headless/web-app attaches", async () => {
    const dir = await createWorkDir("tc-e05");
    const consoleCid = await fakeCid("console");
    const headlessAppCid = await fakeCid("headless-app");
    const webAppCid = await fakeCid("web-app");
    const unboundSchemaCid = await fakeCid("unbound-schema");
    const bundleCid = await fakeCid("target-bundle");

    let launchCount = 0;
    let runSeq = 0;
    const consoleMock = await createMockChannelApp();
    const headlessSpawnMock = await createMockChannelApp({ views: [] });
    const runningHeadlessMock = await createMockChannelApp({ views: [] });

    // Web-app-sdk managed app (OpenDescriptor with web URL, no MCP views)
    let resolveWebExit!: (exit: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly exitCode: number;
      readonly cancelled: boolean;
      readonly outputCid: string | null;
    }) => void;
    const webExit = new Promise<ManagedDaemonAppExit>((res) => {
      resolveWebExit = res;
    });
    const webAppManaged: ManagedDaemonApp = {
      pid: 51111,
      ready: Promise.resolve({
        version: 1,
        appCid: webAppCid,
        bundleCid,
        interfaces: {
          web: { url: "http://127.0.0.1:45555/" },
        },
      }),
      processExited: webExit.then(({ code, signal }) => ({ code, signal })),
      exited: webExit,
      close: () => {
        resolveWebExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: null,
        });
        return Promise.resolve();
      },
    };

    const runHost: SessionRunHost = {
      resolveOpenTarget: (params) => {
        if (params.target === "ipab://local/unbound") {
          return Promise.reject(
            new HostError(
              `No App registered for Schema ${unboundSchemaCid} in Swarm local.`,
              1,
              "NO_ASSOCIATION",
              "validation",
            ),
          );
        }
        return Promise.resolve({
          reuseKey: `${params.target}::${headlessAppCid}`,
          kind: "uri",
          targetLabel: params.target,
          normalizedTarget: params.target,
          bundleCid,
          appCid: headlessAppCid,
          swarmUrl: null,
          openTarget: null,
        });
      },
      prepareRun: (params) => {
        const appCid =
          params.preResolved?.appCid ?? params.appCid ?? headlessAppCid;
        if (appCid === headlessAppCid) launchCount++;
        const runId = `run-${String(++runSeq)}`;
        return Promise.resolve(
          makePreparedRun({
            runId,
            origin: params.origin,
            appCid,
            dir,
            targetCid: bundleCid,
          }),
        );
      },
      runIpc: () => Promise.resolve(null),
      finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
      cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
    };

    let headlessCall = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      runHost,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      startManagedApp: (prepared) => {
        if (prepared.appCid === consoleCid) return consoleMock.managed;
        if (prepared.appCid === webAppCid) return webAppManaged;
        return headlessCall++ === 0
          ? runningHeadlessMock.managed
          : headlessSpawnMock.managed;
      },
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;
    const runningHeadless = (
      await registry.execSession({ app: headlessAppCid })
    ).session;
    const runningWebApp = (await registry.execSession({ app: webAppCid }))
      .session;
    launchCount = 0;

    // 1. Unbound target rejected before spawning
    await expect(
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/unbound" },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({
      code: "EMBED_NO_APP_BOUND",
      details: { schemaCid: unboundSchemaCid },
    });
    expect(launchCount).toBe(0);

    // 2. Headless spawned target auto-closed before throwing EMBED_NO_UI
    await expect(
      registry.embedManager.openEmbed(
        consoleSession.sessionId,
        { kind: "target", target: "ipab://local/headless-doc" },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_NO_UI" });
    expect(launchCount).toBe(1);
    const activeAfterHeadless = registry
      .snapshotSessions({ includeFinished: false })
      .filter((s) => s.target === "ipab://local/headless-doc");
    expect(activeAfterHeadless).toHaveLength(0);

    // 3. Attach to running headless session -> uiKind: "none"
    const hNone = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: runningHeadless.sessionId },
      { kind: "privileged-console" },
    );
    expect(hNone.uiKind).toBe("none");
    expect("viewUri" in hNone).toBe(false);
    expect("frameUrl" in hNone).toBe(false);
    expect("embedShellUrl" in hNone).toBe(false);
    expect("webUrl" in hNone).toBe(false);

    // 4. Attach to running web-app-sdk session -> uiKind: "web-app", MCP RPC blocked
    const hWeb = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: runningWebApp.sessionId },
      { kind: "privileged-console" },
    );
    expect(hWeb.uiKind).toBe("web-app");
    if (hWeb.uiKind === "web-app") {
      expect(hWeb.webUrl).toBe("http://127.0.0.1:45555/");
    }
    expect("viewUri" in hWeb).toBe(false);
    expect("frameUrl" in hWeb).toBe(false);
    expect("embedShellUrl" in hWeb).toBe(false);

    await expect(
      registry.embedManager.handleEmbedRpc(consoleSession.sessionId, {
        embedId: hWeb.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "note_get", arguments: {} },
        },
      }),
    ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });
  });

  it("TC-E06: embeddedViewports blocks idle timeout and attach detach never closes the external session", async () => {
    vi.useFakeTimers();
    const dir = await createWorkDir("tc-e06");
    const consoleCid = await fakeCid("console");
    const appCid = await fakeCid("external-app");
    const consoleMock = await createMockChannelApp();
    const extMock = await createMockChannelApp();
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      idleTimeoutMs: 500,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) =>
        prepared.appCid === consoleCid ? consoleMock.managed : extMock.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;
    const extSession = (
      await registry.openSession({ target: "ipab://local/doc", app: appCid })
    ).session;
    // Attach and detach a viewport so externalSession transitions cleanly to detached
    registry.attachViewport(extSession.sessionId, "vp-init");
    await registry.onViewportDisconnected("vp-init");
    expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
      "detached",
    );

    const handle = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: extSession.sessionId },
      { kind: "privileged-console" },
    );
    expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
      "active",
    );
    expect(registry.hasActiveSessionClients(extSession.sessionId)).toBe(true);

    // Advance 3x idleTimeoutMs — external session MUST remain active
    await vi.advanceTimersByTimeAsync(1500);
    expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
      "active",
    );

    // Detach embed — external session MUST NOT be closed; transitions to detached
    const detachRes = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: handle.embedId },
    );
    expect(detachRes).toEqual({
      embedId: handle.embedId,
      childSessionId: extSession.sessionId,
      outcome: { kind: "detached" },
    });
    expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
      "detached",
    );

    // Half idle timeout: still detached
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
      "detached",
    );

    // Full idle timeout: closed with idle_timeout
    await vi.advanceTimersByTimeAsync(350);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(registry.snapshotSession(extSession.sessionId)!.status).toBe(
        "finished",
      );
    });
    const finalSnap = registry.snapshotSession(extSession.sessionId)!;
    expect(finalSnap.reason?.code).toBe("idle_timeout");
  });

  it("TC-E07: ephemeral clean child schedules grace cleanup, reuses within grace canceling timer, then closes with embed_parent_cleanup", async () => {
    vi.useFakeTimers();
    const dir = await createWorkDir("tc-e07");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");
    const bundleCid = await fakeCid("note-bundle");
    const consoleMock = await createMockChannelApp();
    const noteMock = await createMockChannelApp();
    let launchCount = 0;
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      embedLimits: { ephemeralCleanupGraceMs: 1500 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${noteCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: noteCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const appCid = params.preResolved?.appCid ?? params.appCid ?? noteCid;
          if (appCid === noteCid) launchCount++;
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) =>
        prepared.appCid === consoleCid ? consoleMock.managed : noteMock.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;

    const h1 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/notes/grace" },
      { kind: "privileged-console" },
    );
    expect(launchCount).toBe(1);

    const beforeDetach = Date.now();
    const d1 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h1.embedId },
    );
    expect(d1.outcome.kind).toBe("grace-scheduled");
    if (d1.outcome.kind === "grace-scheduled") {
      expect(d1.outcome.deadlineMs).toBeGreaterThanOrEqual(beforeDetach + 1500);
    }
    expect(
      registry.getEmbedSessionRecord(h1.childSessionId)!.ephemeralLifecycle
        .kind,
    ).toBe("ephemeral-grace-pending");

    // Re-attach within grace period (500ms)
    await vi.advanceTimersByTimeAsync(500);
    const h2 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/notes/grace" },
      { kind: "privileged-console" },
    );
    expect(h2.childSessionId).toBe(h1.childSessionId);
    expect(launchCount).toBe(1);
    expect(
      registry.getEmbedSessionRecord(h1.childSessionId)!.ephemeralLifecycle,
    ).toEqual({
      kind: "ephemeral-active",
      ownerSessionId: consoleSession.sessionId,
    });

    // Advance past original deadline — timer was canceled, session stays active
    await vi.advanceTimersByTimeAsync(2000);
    expect(registry.snapshotSession(h1.childSessionId)!.status).toBe("active");

    // Detach again and let full 1500ms grace expire
    const d2 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h2.embedId },
    );
    expect(d2.outcome.kind).toBe("grace-scheduled");

    await vi.advanceTimersByTimeAsync(1550);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(registry.snapshotSession(h1.childSessionId)!.status).toBe(
        "finished",
      );
    });
    const finalSnap = registry.snapshotSession(h1.childSessionId)!;
    expect(finalSnap.reason?.code).toBe("embed_parent_cleanup");
    expect(finalSnap.reason?.source).toBe("daemon");
  });

  it("TC-E08: parent close and parent crash immediately clean up ephemeral children (graceMs=0) without closing attached external sessions", async () => {
    const dir = await createWorkDir("tc-e08");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");
    const bundleCid = await fakeCid("bundle");

    const parentCloseMock = await createMockChannelApp();
    const parentCrashMock = await createMockChannelApp();
    const extMock = await createMockChannelApp();
    const eph1Mock = await createMockChannelApp();
    const eph2Mock = await createMockChannelApp();

    const queue = [
      parentCloseMock.managed,
      parentCrashMock.managed,
      extMock.managed,
      eph1Mock.managed,
      eph2Mock.managed,
    ];
    let idx = 0;
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      embedLimits: { ephemeralCleanupGraceMs: 1500 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${noteCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: noteCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.preResolved?.appCid ?? params.appCid ?? noteCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => queue[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const pClose = (await registry.execSession({ app: consoleCid })).session;
    const pCrash = (await registry.execSession({ app: consoleCid })).session;
    const ext = (
      await registry.openSession({ target: "ipab://local/ext", app: noteCid })
    ).session;

    const hEph1 = await registry.embedManager.openEmbed(
      pClose.sessionId,
      { kind: "target", target: "ipab://local/eph-1" },
      { kind: "privileged-console" },
    );
    const hExt = await registry.embedManager.openEmbed(
      pClose.sessionId,
      { kind: "session", sessionId: ext.sessionId },
      { kind: "privileged-console" },
    );

    // Graceful close of parentForClose immediately closes ephemeralChild1 (no 1500ms wait) and spares ext
    await registry.closeSession({ sessionId: pClose.sessionId });
    const eph1Snap = registry.snapshotSession(hEph1.childSessionId)!;
    expect(eph1Snap.status).toBe("finished");
    expect(eph1Snap.reason?.code).toBe("embed_parent_cleanup");
    expect(registry.snapshotSession(ext.sessionId)!.status).not.toBe(
      "finished",
    );
    expect(
      registry.getEmbedSessionRecord(ext.sessionId)!.embeddedViewports.size,
    ).toBe(0);

    // Crash of parentForCrash immediately cascades cleanup to ephemeralChild2
    const hEph2 = await registry.embedManager.openEmbed(
      pCrash.sessionId,
      { kind: "target", target: "ipab://local/eph-2" },
      { kind: "privileged-console" },
    );
    parentCrashMock.crash();
    await vi.waitFor(() => {
      expect(registry.snapshotSession(pCrash.sessionId)!.status).toBe(
        "crashed",
      );
      expect(registry.snapshotSession(hEph2.childSessionId)!.status).toBe(
        "finished",
      );
    });
    expect(registry.snapshotSession(hEph2.childSessionId)!.reason?.code).toBe(
      "embed_parent_cleanup",
    );

    // Replaying revoked embedIds fails
    await expect(
      registry.embedManager.detachEmbed(pClose.sessionId, {
        embedId: hExt.embedId,
      }),
    ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
    await expect(
      registry.embedManager.detachEmbed(pCrash.sessionId, {
        embedId: hEph2.embedId,
      }),
    ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
  });

  it("TC-E09: external viewport, browser client, or second parent attach permanently promotes ephemeral child to managed", async () => {
    vi.useFakeTimers();
    const dir = await createWorkDir("tc-e09");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");
    const bundleCid = await fakeCid("bundle");

    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 6; i++) {
      mocks.push((await createMockChannelApp()).managed);
    }
    let idx = 0;
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      embedLimits: { ephemeralCleanupGraceMs: 1000 },
      idleTimeoutMs: 60_000,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${noteCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: noteCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.preResolved?.appCid ?? params.appCid ?? noteCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parentA = (await registry.execSession({ app: consoleCid })).session;
    const parentB = (await registry.execSession({ app: consoleCid })).session;

    const h1 = await registry.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "target", target: "ipab://local/b1" },
      { kind: "privileged-console" },
    );
    const h2 = await registry.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "target", target: "ipab://local/b2" },
      { kind: "privileged-console" },
    );
    const h3 = await registry.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "target", target: "ipab://local/b3" },
      { kind: "privileged-console" },
    );

    // 1. External MCP viewport promotion
    registry.attachViewport(h1.childSessionId, "ext-vp-1");
    await registry.onViewportDisconnected("ext-vp-1");
    expect(
      registry.snapshotSession(h1.childSessionId)!.ephemeralOwnerSessionId,
    ).toBeNull();

    // 2. External browser client promotion
    registry.attachBrowserClient(h2.childSessionId, "browser-1");
    await registry.detachBrowserClient(h2.childSessionId, "browser-1");
    expect(
      registry.snapshotSession(h2.childSessionId)!.ephemeralOwnerSessionId,
    ).toBeNull();

    // 3. Another parent attaches during grace-pending -> cancels timer & promotes
    const d3 = await registry.embedManager.detachEmbed(parentA.sessionId, {
      embedId: h3.embedId,
    });
    expect(d3.outcome.kind).toBe("grace-scheduled");
    const h3b = await registry.embedManager.openEmbed(
      parentB.sessionId,
      { kind: "session", sessionId: h3.childSessionId },
      { kind: "privileged-console" },
    );
    expect(
      registry.getEmbedSessionRecord(h3.childSessionId)!.ephemeralLifecycle,
    ).toEqual({ kind: "managed" });
    await registry.embedManager.detachEmbed(parentB.sessionId, {
      embedId: h3b.embedId,
    });

    // Detach remaining embeds & close parentA, advance 3000ms -> all 3 survive as detached managed sessions
    await registry.embedManager.detachEmbed(parentA.sessionId, {
      embedId: h1.embedId,
    });
    await registry.embedManager.detachEmbed(parentA.sessionId, {
      embedId: h2.embedId,
    });
    await registry.closeSession({ sessionId: parentA.sessionId });
    await vi.advanceTimersByTimeAsync(3000);

    for (const id of [
      h1.childSessionId,
      h2.childSessionId,
      h3.childSessionId,
    ]) {
      const snap = registry.snapshotSession(id)!;
      expect(snap.status).toBe("detached");
      expect(snap.ephemeralOwnerSessionId).toBeNull();
    }
  });

  it("TC-E10: enforces Open dirty policies (keep-detached, save, discard) and closes non-Open sessions cleanly without confirmedCid", async () => {
    const dir = await createWorkDir("tc-e10");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");
    const bundleCid = await fakeCid("bundle");
    const savedCid = await fakeCid("saved-checkpoint");

    const consoleMock = await createMockChannelApp();
    let saveInvocations = 0;
    const makeOpenMock = () =>
      createMockChannelApp({
        onToolCall: (name) => {
          if (name === "save" || name === "open_save") {
            saveInvocations++;
            return {
              content: [{ type: "text", text: "saved" }],
              structuredContent: {
                ok: true,
                meta: { dirty: false, confirmedCid: savedCid },
              },
            };
          }
          return { content: [{ type: "text", text: `ok:${name}` }] };
        },
      });
    const m1 = await makeOpenMock();
    const m2 = await makeOpenMock();
    const m3 = await makeOpenMock();
    const m4 = await createMockChannelApp();

    const queue = [
      consoleMock.managed,
      m1.managed,
      m2.managed,
      m3.managed,
      m4.managed,
    ];
    let idx = 0;
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${noteCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: noteCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.preResolved?.appCid ?? params.appCid ?? noteCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => queue[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;

    const markDirty = (sessionId: string, seq = 1) => {
      const detail = registry.snapshotSession(sessionId)!;
      registry.reportOpenSessionMetadata(detail.runId!, {
        sequence: seq,
        revision: seq,
        status: "open",
        inputCid: bundleCid,
        dirty: true,
        changedFromInput: true,
      });
    };

    // 1. Explicit keep-detached promotes ephemeral child to managed + detached without closing
    const h1 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/dirty-1" },
      { kind: "privileged-console" },
    );
    markDirty(h1.childSessionId);
    const res1 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h1.embedId, dirtyPolicy: "keep-detached", graceMs: 0 },
    );
    expect(res1.outcome).toEqual({ kind: "kept-dirty-detached" });
    expect(registry.snapshotSession(h1.childSessionId)!.status).toBe(
      "detached",
    );
    expect(
      registry.getEmbedSessionRecord(h1.childSessionId)!.ephemeralLifecycle,
    ).toEqual({ kind: "managed" });

    // 2. Default dirtyPolicy ("negotiate-close") negotiates shutdown without Daemon calling save tool
    const h2 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/dirty-2" },
      { kind: "privileged-console" },
    );
    markDirty(h2.childSessionId);
    const res2 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h2.embedId, graceMs: 0 },
    );
    expect(res2.outcome).toEqual({ kind: "closed" });
    expect("confirmedCid" in res2.outcome).toBe(false);
    expect(saveInvocations).toBe(0);
    expect(registry.snapshotSession(h2.childSessionId)!.status).toBe(
      "finished",
    );
    expect(registry.snapshotSession(h2.childSessionId)!.reason?.code).toBe(
      "embed_parent_cleanup",
    );

    // 3. Legacy dirtyPolicy "save" and "discard" are rejected with VALIDATION_ERROR
    const h3 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/dirty-3" },
      { kind: "privileged-console" },
    );
    await expect(
      registry.embedManager.detachEmbed(consoleSession.sessionId, {
        embedId: h3.embedId,
        dirtyPolicy: "save" as unknown as "negotiate-close",
        graceMs: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      registry.embedManager.detachEmbed(consoleSession.sessionId, {
        embedId: h3.embedId,
        dirtyPolicy: "discard" as unknown as "negotiate-close",
        graceMs: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const res3 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h3.embedId, dirtyPolicy: "negotiate-close", graceMs: 0 },
    );
    expect(res3.outcome).toEqual({ kind: "closed" });
    expect(saveInvocations).toBe(0);

    // 4. Non-Open session (supportsOpenSave === false) negotiates close cleanly under default policy
    const h4 = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "target", target: "ipab://local/non-open-4" },
      { kind: "privileged-console" },
    );
    const nonOpenInternal = (
      registry as unknown as {
        sessions: Map<string, { supportsOpenSave: boolean; dirty: boolean }>;
      }
    ).sessions.get(h4.childSessionId)!;
    nonOpenInternal.supportsOpenSave = false;
    nonOpenInternal.dirty = true;
    const res4 = await registry.embedManager.detachEmbed(
      consoleSession.sessionId,
      { embedId: h4.embedId, graceMs: 0 },
    );
    expect(res4.outcome).toEqual({ kind: "closed" });
    expect("confirmedCid" in res4.outcome).toBe(false);
    expect(registry.snapshotSession(h4.childSessionId)!.reason?.code).toBe(
      "embed_parent_cleanup",
    );
  });

  it("TC-E11: Layer 2 ipab.embed/v1 KernelChannel enforces capability gate, forbids kind=session & unauthorized targets, binds callerSessionId, and cascades onClose", async () => {
    const dir = await createWorkDir("tc-e11");
    const store = new IpfsStore({ dataDir: join(dir, "store") });
    cleanups.push(() => store.close());

    const containerCid = await fakeCid("container-app");
    const noteCid = await fakeCid("note-app");
    const bundleCid = await fakeCid("auth-bundle");

    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 4; i++) {
      mocks.push((await createMockChannelApp()).managed);
    }
    let idx = 0;
    let runSeq = 0;
    let spawnCount = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${noteCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: noteCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const appCid = params.preResolved?.appCid ?? params.appCid ?? noteCid;
          if (appCid === noteCid) spawnCount++;
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const containerSession = (await registry.execSession({ app: containerCid }))
      .session;
    const externalSession = (
      await registry.openSession({ target: "ipab://local/ext", app: noteCid })
    ).session;
    spawnCount = 0;

    const channelHandler = createEmbedKernelChannelHandler({
      manager: registry.embedManager,
      callerSessionId: containerSession.sessionId,
      resolveTarget: async (spec) => {
        if (spec.target !== "ipab://swarmA/authorized")
          throw new HostError("Target forbidden", 1, "EMBED_FORBIDDEN");
        return (await registry.resolveOpenTargetForEmbed(spec))!;
      },
    });

    // 1. Unprivileged app (without session.embed) is rejected at channelOpen
    const unprivTransport = new MockIpcTransport();
    const unprivServer = new ContextServer({
      child: unprivTransport as unknown as ChildProcess,
      store,
      owner: {} as never,
      output: {} as never,
      fatal: vi.fn(),
      appCid: containerCid,
      channels: new Map([[IPAB_EMBED_CHANNEL_NAME, channelHandler]]),
      grantedCapabilities: new Set(),
    });
    cleanups.push(() => unprivServer.close());
    const unprivClient = createContext(unprivTransport.port());
    cleanups.push(() => {
      unprivClient.close();
      return Promise.resolve();
    });
    await unprivClient.initialize();
    await expect(
      unprivClient.context.openChannel(IPAB_EMBED_CHANNEL_NAME),
    ).rejects.toMatchObject({ code: "CHANNEL_FORBIDDEN" });

    // 2. Authorized containerApp with session.embed opens channel
    const privTransport = new MockIpcTransport();
    const privServer = new ContextServer({
      child: privTransport as unknown as ChildProcess,
      store,
      owner: {} as never,
      output: {} as never,
      fatal: vi.fn(),
      appCid: containerCid,
      channels: new Map([[IPAB_EMBED_CHANNEL_NAME, channelHandler]]),
      grantedCapabilities: new Set([IPAB_EMBED_CAPABILITY]),
    });
    cleanups.push(() => privServer.close());
    const privClient = createContext(privTransport.port());
    cleanups.push(() => {
      privClient.close();
      return Promise.resolve();
    });
    await privClient.initialize();

    const ch = await privClient.context.openChannel(IPAB_EMBED_CHANNEL_NAME);
    const sendFrame = (frame: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolveFrame) => {
        const unsub = ch.onMessage((msg) => {
          if (msg.id === frame.id) {
            unsub();
            resolveFrame(msg);
          }
        });
        void ch.send(frame);
      });

    // 2a. kind="session" rejected with EMBED_FORBIDDEN
    const sessionRes = await sendFrame({
      id: 1,
      op: "open",
      request: { kind: "session", sessionId: externalSession.sessionId },
    });
    expect(sessionRes.ok).toBe(false);
    expect((sessionRes.error as { code: string }).code).toBe("EMBED_FORBIDDEN");

    // 2b. Restricted target rejected with EMBED_FORBIDDEN without spawning
    const restrictedRes = await sendFrame({
      id: 2,
      op: "open",
      request: { kind: "target", target: "ipab://swarmB/restricted" },
    });
    expect(restrictedRes.ok).toBe(false);
    expect((restrictedRes.error as { code: string }).code).toBe(
      "EMBED_FORBIDDEN",
    );
    expect(spawnCount).toBe(0);

    // 2c. Authorized target succeeds & ignores forged parentSessionId
    const okRes = await sendFrame({
      id: 3,
      op: "open",
      parentSessionId: "s_forged",
      request: { kind: "target", target: "ipab://swarmA/authorized" },
    });
    expect(okRes.ok).toBe(true);
    const handle = okRes.result as { embedId: string; childSessionId: string };
    expect(
      registry.embedManager.getAttachment(handle.embedId)!.parentSessionId,
    ).toBe(containerSession.sessionId);

    // 3. Channel disconnect cascades detachEmbed and cleans up ephemeral child
    privTransport.disconnect();
    await vi.waitFor(() => {
      expect(
        registry.embedManager.getAttachment(handle.embedId),
      ).toBeUndefined();
      expect(registry.snapshotSession(handle.childSessionId)!.status).toBe(
        "finished",
      );
    });
  });

  it("TC-E12: rejects cross-parent embedId theft with EMBED_FORBIDDEN across rpc, events, and detach", async () => {
    const dir = await createWorkDir("tc-e12");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");

    const pAMock = await createMockChannelApp();
    const pBMock = await createMockChannelApp();
    const childMock = await createMockChannelApp();
    const queue = [pAMock.managed, pBMock.managed, childMock.managed];
    let idx = 0;
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => queue[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parentA = (await registry.execSession({ app: consoleCid })).session;
    const parentB = (await registry.execSession({ app: consoleCid })).session;
    const child = (await registry.execSession({ app: noteCid })).session;

    const handleA = await registry.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );

    await expect(
      registry.embedManager.handleEmbedRpc(parentB.sessionId, {
        embedId: handleA.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "note_get", arguments: {} },
        },
      }),
    ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

    await expect(
      registry.embedManager.pollEmbedEvents(parentB.sessionId, {
        embedId: handleA.embedId,
        afterSeq: 0,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

    await expect(
      registry.embedManager.detachEmbed(parentB.sessionId, {
        embedId: handleA.embedId,
      }),
    ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

    expect(childMock.receivedToolCalls).toEqual([]);
    expect(registry.embedManager.getAttachment(handleA.embedId)).toBeDefined();

    // Owner parentA can still use handleA normally
    const rpcRes = await registry.embedManager.handleEmbedRpc(
      parentA.sessionId,
      {
        embedId: handleA.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "note_get", arguments: {} },
        },
      },
    );
    expect("result" in rpcRes.payload).toBe(true);
    expect(childMock.receivedToolCalls).toEqual(["note_get"]);
  });

  it("keeps embed RPC validation, discovery, resource access and failures within the child protocol surface", async () => {
    const dir = await createWorkDir("embed-rpc");
    const consoleCid = await fakeCid("rpc-console");
    const appCid = await fakeCid("rpc-child");
    const parentMock = await createMockChannelApp();
    const childMock = await createMockChannelApp({
      extraResources: { "data://note": '{"text":"hello"}' },
    });
    const queue = [parentMock.managed, childMock.managed];
    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `rpc-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => queue.shift()!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });
    const parent = (await registry.execSession({ app: consoleCid })).session;
    const child = (await registry.execSession({ app: appCid })).session;
    const manager = registry.embedManager;
    const handle = await manager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );
    const rpc = (method: string, params?: Record<string, unknown>) =>
      manager.handleEmbedRpc(parent.sessionId, {
        embedId: handle.embedId,
        payload: {
          jsonrpc: "2.0",
          id: null,
          method,
          ...(params ? { params } : {}),
        },
      });

    for (const invalid of [
      null,
      {},
      { embedId: handle.embedId },
      { embedId: handle.embedId, payload: [] },
      {
        embedId: handle.embedId,
        payload: { jsonrpc: "1.0", method: "tools/list" },
      },
      { embedId: handle.embedId, payload: { jsonrpc: "2.0", method: 7 } },
    ]) {
      await expect(
        manager.handleEmbedRpc(parent.sessionId, invalid as EmbedRpcRequest),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }

    for (const method of ["tools/call", "resources/read"]) {
      expect((await rpc(method)).payload).toMatchObject({
        id: null,
        error: { code: -32602 },
      });
    }
    expect(childMock.receivedToolCalls).toEqual([]);
    expect((await rpc("tools/list")).payload).toHaveProperty(
      "result.tools",
      expect.arrayContaining([expect.objectContaining({ name: "note_get" })]),
    );
    expect((await rpc("resources/list")).payload).toHaveProperty(
      "result.resources",
      expect.arrayContaining([
        expect.objectContaining({ uri: "ui://app/main" }),
      ]),
    );
    expect(
      (await rpc("resources/read", { uri: "data://note" })).payload,
    ).toMatchObject({
      result: { contents: [{ uri: "data://note", text: '{"text":"hello"}' }] },
    });
    expect(
      (
        await rpc("ui/update-model-context", {
          content: [{ type: "text", text: "note" }],
        })
      ).payload,
    ).toMatchObject({ result: {} });
    expect((await rpc("unsupported/method")).payload).toMatchObject({
      error: { code: -32601 },
    });
    expect(
      (await rpc("tools/call", { name: "note_get", arguments: [] })).payload,
    ).toMatchObject({ result: { structuredContent: { tool: "note_get" } } });

    const callTool = vi.spyOn(registry, "callTool");
    for (const [errorCode, rpcCode] of [
      ["TOOL_NOT_FOUND", -32601],
      ["INVALID_ARGUMENTS", -32602],
      ["VALIDATION_ERROR", -32602],
      ["RESOURCE_NOT_FOUND", -32002],
      ["VIEW_NOT_FOUND", -32002],
      ["EMBED_READ_ONLY", -32003],
      ["SESSION_CLOSED", -32000],
      ["SESSION_NOT_CALLABLE", -32000],
      ["SESSION_NOT_FOUND", -32000],
      ["EMBED_REVOKED", -32000],
      ["EMBED_FORBIDDEN", -32000],
      ["EMBED_NESTING_FORBIDDEN", -32000],
      ["UNKNOWN_FAILURE", -32603],
    ] as const) {
      callTool.mockRejectedValueOnce(
        new HostError("child failure", 1, errorCode),
      );
      expect(
        (await rpc("tools/call", { name: "note_get" })).payload,
      ).toMatchObject({
        error: {
          code: rpcCode,
          message: "child failure",
          data: { errorCode },
        },
      });
    }
    for (const cause of [new Error("transport failed"), "transport failed"]) {
      callTool.mockRejectedValueOnce(cause);
      expect(
        (await rpc("tools/call", { name: "note_get" })).payload,
      ).toMatchObject({
        error: { code: -32603, message: "transport failed" },
      });
    }
    callTool.mockRestore();
    await manager.detachEmbed(parent.sessionId, { embedId: handle.embedId });
    await expect(rpc("tools/list")).rejects.toMatchObject({
      code: "EMBED_REVOKED",
    });
    await expect(
      manager.pollEmbedEvents(parent.sessionId, {
        embedId: handle.embedId,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
    await expect(
      manager.detachEmbed(parent.sessionId, { embedId: handle.embedId }),
    ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
  });

  it("TC-11: blocks App recursion and session cycles, not nested or composite subtrees", async () => {
    const dir = await createWorkDir("tc-e13");
    const consoleCid = await fakeCid("console");
    const appACid = await fakeCid("app-a");
    const appBCid = await fakeCid("app-b");
    const appCCid = await fakeCid("app-c");
    const bundleCid = await fakeCid("target-c");

    const buildRegistry = async (embedLimits?: Partial<EmbedLimitsConfig>) => {
      const mocks: ManagedDaemonApp[] = [];
      for (let i = 0; i < 8; i++) {
        mocks.push((await createMockChannelApp()).managed);
      }
      let idx = 0;
      let runSeq = 0;
      const reg = new SessionRegistry({
        stateDir: dir,
        ...(embedLimits ? { embedLimits } : {}),
        getDaemonPort: () => 41234,
        getConfiguredConsoleCid: () => consoleCid,
        isProcessAlive: () => true,
        runHost: {
          resolveOpenTarget: (params) =>
            Promise.resolve({
              reuseKey: `${params.target}::${params.appCid ?? appCCid}`,
              kind: "uri",
              targetLabel: params.target,
              normalizedTarget: params.target,
              bundleCid,
              appCid: params.appCid ?? appCCid,
              swarmUrl: null,
              openTarget: null,
            }),
          prepareRun: (params) => {
            const runId = `run-${String(++runSeq)}`;
            return Promise.resolve(
              makePreparedRun({
                runId,
                origin: params.origin,
                appCid: params.preResolved?.appCid ?? params.appCid ?? appCCid,
                dir,
                targetCid: bundleCid,
              }),
            );
          },
          runIpc: () => Promise.resolve(null),
          finishRun: () =>
            Promise.resolve({ exitCode: 0, record: {} as never }),
          cancelRun: () =>
            Promise.resolve({ exitCode: 1, record: {} as never }),
        },
        startManagedApp: () => mocks[idx++]!,
      });
      cleanups.push(async () => {
        await reg.shutdown();
      });
      return reg;
    };

    const reg = await buildRegistry();
    const console1 = (await reg.execSession({ app: consoleCid })).session;
    const console2 = (await reg.execSession({ app: consoleCid })).session;
    const appA = (await reg.execSession({ app: appACid })).session;
    const appB = (await reg.execSession({ app: appBCid })).session;

    // 1. Direct self-embed
    await expect(
      reg.embedManager.openEmbed(
        console1.sessionId,
        { kind: "session", sessionId: console1.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });

    // 2. Console self-recursion (Attach & Target)
    await expect(
      reg.embedManager.openEmbed(
        console1.sessionId,
        { kind: "session", sessionId: console2.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_SELF_APP_FORBIDDEN" });
    await expect(
      reg.embedManager.openEmbed(
        console1.sessionId,
        { kind: "target", target: consoleCid },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_SELF_APP_FORBIDDEN" });

    // Legacy maxEmbedDepth no longer prevents B from embedding C.
    const hConsoleB = await reg.embedManager.openEmbed(
      console1.sessionId,
      { kind: "session", sessionId: appB.sessionId },
      { kind: "privileged-console" },
    );
    expect(
      reg.getEmbedSessionRecord(appB.sessionId)?.embeddedViewports.size,
    ).toBe(1);
    await expect(
      reg.embedManager.openEmbed(
        appB.sessionId,
        { kind: "target", target: "ipab://local/target-c" },
        {
          kind: "scoped-app",
          resolveTarget: async (spec) =>
            (await reg.resolveOpenTargetForEmbed(spec))!,
        },
      ),
    ).resolves.toMatchObject({ uiKind: "mcp-app" });

    // A separate branch may share C.
    await reg.embedManager.openEmbed(
      appA.sessionId,
      { kind: "target", target: "ipab://local/target-c" },
      {
        kind: "scoped-app",
        resolveTarget: async (spec) =>
          (await reg.resolveOpenTargetForEmbed(spec))!,
      },
    );
    await expect(
      reg.embedManager.openEmbed(
        console1.sessionId,
        { kind: "session", sessionId: appA.sessionId },
        { kind: "privileged-console" },
      ),
    ).resolves.toMatchObject({ uiKind: "mcp-app" });
    await expect(
      reg.embedManager.openEmbed(
        appA.sessionId,
        {
          kind: "target",
          target: bundleCid,
          appCid: appACid,
          newSession: true,
        },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_SELF_APP_FORBIDDEN" });

    // 6. Detaching console1 -> appB restores appB effective depth to 0 so appB can embed
    await reg.embedManager.detachEmbed(console1.sessionId, {
      embedId: hConsoleB.embedId,
    });
    expect(
      reg.getEmbedSessionRecord(appB.sessionId)?.embeddedViewports.size,
    ).toBe(0);
    const hBC = await reg.embedManager.openEmbed(
      appB.sessionId,
      { kind: "target", target: "ipab://local/target-c2" },
      {
        kind: "scoped-app",
        resolveTarget: async (spec) =>
          (await reg.resolveOpenTargetForEmbed(spec))!,
      },
    );
    expect(hBC.uiKind).toBe("mcp-app");

    // Indirect cycle (appA -> appB -> appC -> appA).
    const regDeep = await buildRegistry();
    const dA = (await regDeep.execSession({ app: appACid })).session;
    const dB = (await regDeep.execSession({ app: appBCid })).session;
    const dC = (await regDeep.execSession({ app: appCCid })).session;
    await regDeep.embedManager.openEmbed(
      dA.sessionId,
      { kind: "session", sessionId: dB.sessionId },
      { kind: "privileged-console" },
    );
    await regDeep.embedManager.openEmbed(
      dB.sessionId,
      { kind: "session", sessionId: dC.sessionId },
      { kind: "privileged-console" },
    );
    await expect(
      regDeep.embedManager.openEmbed(
        dC.sessionId,
        { kind: "session", sessionId: dA.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });
    await expect(
      regDeep.embedManager.openEmbed(
        dC.sessionId,
        { kind: "session", sessionId: dB.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });
  });

  it("TC-E14: enforces per-parent maxEmbedsPerParent quota and global maxSessions capacity", async () => {
    const dir = await createWorkDir("tc-e14");
    const consoleCid = await fakeCid("console");
    const appCid = await fakeCid("child-app");
    const bundleCid = await fakeCid("bundle");

    // Instance A: maxEmbedsPerParent = 4, maxSessions = 8
    const mocksA: ManagedDaemonApp[] = [];
    for (let i = 0; i < 6; i++)
      mocksA.push((await createMockChannelApp()).managed);
    let idxA = 0;
    let seqA = 0;
    const regA = new SessionRegistry({
      stateDir: join(dir, "a"),
      maxSessions: 8,
      embedLimits: { maxEmbedsPerParent: 4 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-a-${String(++seqA)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocksA[idxA++]!,
    });
    cleanups.push(async () => {
      await regA.shutdown();
    });

    const parentA = (await regA.execSession({ app: consoleCid })).session;
    const s1 = (await regA.execSession({ app: appCid })).session;
    const s2 = (await regA.execSession({ app: appCid })).session;
    const s3 = (await regA.execSession({ app: appCid })).session;
    const s4 = (await regA.execSession({ app: appCid })).session;
    const s5 = (await regA.execSession({ app: appCid })).session;

    const h1 = await regA.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: s1.sessionId },
      { kind: "privileged-console" },
    );
    await regA.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: s2.sessionId },
      { kind: "privileged-console" },
    );
    await regA.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: s3.sessionId },
      { kind: "privileged-console" },
    );
    await regA.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: s4.sessionId },
      { kind: "privileged-console" },
    );

    await expect(
      regA.embedManager.openEmbed(
        parentA.sessionId,
        { kind: "session", sessionId: s5.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_QUOTA_EXCEEDED" });

    // Detaching s1 frees a slot for s5
    await regA.embedManager.detachEmbed(parentA.sessionId, {
      embedId: h1.embedId,
    });
    const h5 = await regA.embedManager.openEmbed(
      parentA.sessionId,
      { kind: "session", sessionId: s5.sessionId },
      { kind: "privileged-console" },
    );
    expect(h5.childSessionId).toBe(s5.sessionId);

    // Instance B: maxSessions = 3 (Console parent uses its 1 dedicated management slot,
    // so 3 normal spawned children fit and the 4th spawn is rejected with MAX_SESSIONS_REACHED)
    const mocksB: ManagedDaemonApp[] = [];
    for (let i = 0; i < 5; i++)
      mocksB.push((await createMockChannelApp()).managed);
    let idxB = 0;
    let seqB = 0;
    const regB = new SessionRegistry({
      stateDir: join(dir, "b"),
      maxSessions: 3,
      embedLimits: { maxEmbedsPerParent: 4 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${appCid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) => {
          const runId = `run-b-${String(++seqB)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.preResolved?.appCid ?? params.appCid ?? appCid,
              dir,
              targetCid: bundleCid,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocksB[idxB++]!,
    });
    cleanups.push(async () => {
      await regB.shutdown();
    });

    const parentB = (await regB.execSession({ app: consoleCid })).session;
    await regB.embedManager.openEmbed(
      parentB.sessionId,
      { kind: "target", target: "ipab://local/b1" },
      { kind: "privileged-console" },
    );
    await regB.embedManager.openEmbed(
      parentB.sessionId,
      { kind: "target", target: "ipab://local/b2" },
      { kind: "privileged-console" },
    );
    await regB.embedManager.openEmbed(
      parentB.sessionId,
      { kind: "target", target: "ipab://local/b3" },
      { kind: "privileged-console" },
    );
    await expect(
      regB.embedManager.openEmbed(
        parentB.sessionId,
        { kind: "target", target: "ipab://local/b4" },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "MAX_SESSIONS_REACHED" });
  });

  it("TC-E15: enforces readOnly=true in Daemon RPC layer without mutating the external session's writable state", async () => {
    const dir = await createWorkDir("tc-e15");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");

    const consoleMock = await createMockChannelApp();
    const noteMock = await createMockChannelApp({
      extraResources: { "ui://note/data": '{"hello":"world"}' },
    });
    let runSeq = 0;

    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) =>
        prepared.appCid === consoleCid ? consoleMock.managed : noteMock.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const consoleSession = (await registry.execSession({ app: consoleCid }))
      .session;
    const writableNote = (
      await registry.openSession({ target: "ipab://local/note", app: noteCid })
    ).session;
    expect(registry.snapshotSession(writableNote.sessionId)!.readOnly).toBe(
      false,
    );

    const roHandle = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: writableNote.sessionId, readOnly: true },
      { kind: "privileged-console" },
    );
    expect(roHandle.readOnly).toBe(true);
    // Original external session stays writable
    expect(registry.snapshotSession(writableNote.sessionId)!.readOnly).toBe(
      false,
    );

    // Allowed: readOnlyHint tool, resources/read, ui/update-model-context
    const rGet = await registry.embedManager.handleEmbedRpc(
      consoleSession.sessionId,
      {
        embedId: roHandle.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "note_get", arguments: {} },
        },
      },
    );
    expect("result" in rGet.payload).toBe(true);

    const rRes = await registry.embedManager.handleEmbedRpc(
      consoleSession.sessionId,
      {
        embedId: roHandle.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 2,
          method: "resources/read",
          params: { uri: "ui://note/data" },
        },
      },
    );
    expect("result" in rRes.payload).toBe(true);

    const rCtx = await registry.embedManager.handleEmbedRpc(
      consoleSession.sessionId,
      {
        embedId: roHandle.embedId,
        payload: {
          jsonrpc: "2.0",
          id: 3,
          method: "ui/update-model-context",
          params: { content: [] },
        },
      },
    );
    expect("result" in rCtx.payload).toBe(true);

    // Blocked: note_update, note_delete, open_save
    for (const blockedTool of ["note_update", "note_delete", "open_save"]) {
      const res = await registry.embedManager.handleEmbedRpc(
        consoleSession.sessionId,
        {
          embedId: roHandle.embedId,
          payload: {
            jsonrpc: "2.0",
            id: blockedTool,
            method: "tools/call",
            params: { name: blockedTool, arguments: {} },
          },
        },
      );
      expect("error" in res.payload).toBe(true);
      if ("error" in res.payload) {
        expect(res.payload.error.data?.errorCode).toBe("EMBED_READ_ONLY");
        expect(res.payload.error.message).toContain(blockedTool);
      }
    }

    // Downstream app NEVER received blocked tool calls
    expect(noteMock.receivedToolCalls).toEqual(["note_get"]);

    // Direct external client call to note_update still succeeds
    await registry.callTool(
      writableNote.sessionId,
      "note_update",
      {},
      { caller: "app" },
    );
    expect(noteMock.receivedToolCalls).toEqual(["note_get", "note_update"]);
  });

  it("Console session.embed permission grant, ContextHandler IPC dispatch, and bounded pollEmbedEvents superseding", async () => {
    const dir = await createWorkDir("console-ipc-events");
    const consoleCid = await fakeCid("console");
    const noteCid = await fakeCid("note-app");

    // 1. createConsoleGrant includes "session.embed" only for builtin://console
    const grant = createConsoleGrant({
      runId: "r-console",
      appCid: consoleCid,
      currentConfiguredConsoleCid: consoleCid,
      generation: "g1",
    });
    expect(grant).not.toBeNull();
    expect(grant!.permissions).toContain("session.embed");
    expect(
      createConsoleGrant({
        runId: "r-other",
        appCid: noteCid,
        currentConfiguredConsoleCid: consoleCid,
        generation: "g1",
      }),
    ).toBeNull();

    // 2. ContextHandler dispatches consoleEmbed* and rejects when handlers absent
    const signal = new AbortController().signal;
    const unprivHandler = new ContextHandler({
      store: {} as never,
      owner: {} as never,
      output: {} as never,
      appCid: noteCid,
    });
    await expect(
      unprivHandler.handle("consoleEmbedOpen", {}, signal),
    ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

    const embedOpen = vi.fn(() => Promise.resolve({ embedId: "emb_test" }));
    const embedDetach = vi.fn(() =>
      Promise.resolve({ outcome: { kind: "detached" } }),
    );
    const embedRpc = vi.fn(() =>
      Promise.resolve({ payload: { jsonrpc: "2.0", id: 1, result: {} } }),
    );
    const embedEvents = vi.fn(() => Promise.resolve({ seq: 1, events: [] }));
    const privHandler = new ContextHandler({
      store: {} as never,
      owner: {} as never,
      output: {} as never,
      appCid: consoleCid,
      consoleHandlers: {
        query: vi.fn(() => Promise.resolve({})),
        refresh: vi.fn(() => Promise.resolve({})),
        closePreview: vi.fn(() => Promise.resolve({})),
        closeCommit: vi.fn(() => Promise.resolve({})),
        embedOpen,
        embedDetach,
        embedRpc,
        embedEvents,
      },
    });
    await expect(
      privHandler.handle(
        "consoleEmbedOpen",
        { kind: "session", sessionId: "s2" },
        signal,
      ),
    ).resolves.toEqual({ embedId: "emb_test" });
    await expect(
      privHandler.handle("consoleEmbedDetach", { embedId: "emb_test" }, signal),
    ).resolves.toEqual({ outcome: { kind: "detached" } });
    await expect(
      privHandler.handle("consoleEmbedRpc", { embedId: "emb_test" }, signal),
    ).resolves.toEqual({ payload: { jsonrpc: "2.0", id: 1, result: {} } });
    await expect(
      privHandler.handle("consoleEmbedEvents", { embedId: "emb_test" }, signal),
    ).resolves.toEqual({ seq: 1, events: [] });

    // 3. pollEmbedEvents bounds discrete event buffer to 32 and supersedes prior in-flight poll
    const consoleMock = await createMockChannelApp();
    const noteMock = await createMockChannelApp();
    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      embedLimits: { maxDiscreteEventsPerEmbed: 32 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-${String(++runSeq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) =>
        prepared.appCid === consoleCid ? consoleMock.managed : noteMock.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const child = (
      await registry.openSession({ target: "ipab://local/note", app: noteCid })
    ).session;
    const handle = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );

    const startSeq = registry.getSessionEventSeq(child.sessionId);
    // Start a long poll; a second poll immediately supersedes it so the first resolves quickly
    const firstPoll = registry.embedManager.pollEmbedEvents(parent.sessionId, {
      embedId: handle.embedId,
      afterSeq: startSeq,
      timeoutMs: 10_000,
    });
    const secondPoll = registry.embedManager.pollEmbedEvents(parent.sessionId, {
      embedId: handle.embedId,
      afterSeq: startSeq,
      timeoutMs: 0,
    });
    const [r1, r2] = await Promise.all([firstPoll, secondPoll]);
    expect(r1.embedId).toBe(handle.embedId);
    expect(r2.embedId).toBe(handle.embedId);

    // Emit 40 updates -> discrete events capped at 32
    const runId = registry.snapshotSession(child.sessionId)!.runId!;
    const inputCid = await fakeCid("note-in");
    for (let i = 1; i <= 40; i++) {
      registry.reportOpenSessionMetadata(runId, {
        sequence: i,
        revision: i,
        status: "open",
        inputCid,
        dirty: i % 2 === 1,
        changedFromInput: true,
      });
    }
    const polled = await registry.embedManager.pollEmbedEvents(
      parent.sessionId,
      { embedId: handle.embedId, afterSeq: 0, timeoutMs: 0 },
    );
    expect(polled.events.length).toBeLessThanOrEqual(32);
    expect(polled.seq).toBeGreaterThan(startSeq);
    expect(polled.snapshot.sessionId).toBe(child.sessionId);
  });

  it("Issue #1: pollEmbedEvents delivers embed-revoked cleanly even when afterSeq === child.eventSeq", async () => {
    const dir = await createWorkDir("issue1-revoked");
    const consoleCid = await fakeCid("issue1-console");
    const noteCid = await fakeCid("issue1-note");
    const consoleMock = await createMockChannelApp();
    const noteMock = await createMockChannelApp({
      lifecycle: { kind: "open-v1" },
    });

    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 45181,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `run-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) =>
        prepared.appCid === consoleCid ? consoleMock.managed : noteMock.managed,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const child = (
      await registry.openSession({ target: "ipab://local/n1", app: noteCid })
    ).session;
    const handle = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );

    const exactSeq = registry.getSessionEventSeq(child.sessionId);
    const inFlightPoll = registry.embedManager.pollEmbedEvents(
      parent.sessionId,
      {
        embedId: handle.embedId,
        afterSeq: exactSeq,
        timeoutMs: 10_000,
      },
    );

    // Revoke without advancing child.eventSeq (simulating detachEmbed while long-poll is in-flight)
    await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: handle.embedId,
      graceMs: 0,
    });

    const pollResult = await inFlightPoll;
    const revokedEvent = pollResult.events.find(
      (ev) => ev.kind === "embed-revoked",
    );
    expect(revokedEvent).toBeDefined();
    expect(revokedEvent).toMatchObject({
      kind: "embed-revoked",
      reason: "detached",
    });
    expect(revokedEvent!.seq).toBeGreaterThan(exactSeq);
    expect(pollResult.seq).toBeGreaterThanOrEqual(revokedEvent!.seq);
  });

  it("Issue #2: external viewSession and callTool promote ephemeral embedded sessions and cancel grace timers", async () => {
    const dir = await createWorkDir("issue2-promote");
    const consoleCid = await fakeCid("issue2-console");
    const noteCid = await fakeCid("issue2-note");
    const consoleMock = await createMockChannelApp();
    const noteMocks = [
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
    ];
    let noteIdx = 0;

    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 45182,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `run-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) => {
        if (prepared.appCid === consoleCid) return consoleMock.managed;
        return noteMocks[noteIdx++]!.managed;
      },
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;

    // Case A: internal embed RPC (caller: "app", no viewportId) does NOT promote, whereas viewSession DOES
    const hA = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/doc-a",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    expect(hA.attachMode).toBe("ephemeral_spawn");
    await registry.embedManager.handleEmbedRpc(parent.sessionId, {
      embedId: hA.embedId,
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "note_get", arguments: {} },
      },
    });
    expect(
      registry.getEmbedSessionRecord(hA.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("ephemeral-active");

    await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: hA.embedId,
      graceMs: 120,
    });
    expect(
      registry.getEmbedSessionRecord(hA.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("ephemeral-grace-pending");

    await registry.viewSession(hA.childSessionId);
    expect(
      registry.getEmbedSessionRecord(hA.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("managed");
    await new Promise((r) => setTimeout(r, 180));
    expect(registry.snapshotSession(hA.childSessionId)?.status).toBe("active");

    // Case B: external callTool with caller: "model" promotes & cancels grace timer
    const hB = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/doc-b",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: hB.embedId,
      graceMs: 120,
    });
    expect(
      registry.getEmbedSessionRecord(hB.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("ephemeral-grace-pending");

    await registry.callTool(
      hB.childSessionId,
      "note_get",
      {},
      {
        caller: "model",
      },
    );
    expect(
      registry.getEmbedSessionRecord(hB.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("managed");
    await new Promise((r) => setTimeout(r, 180));
    expect(registry.snapshotSession(hB.childSessionId)?.status).toBe("active");

    // Case C: external callTool with viewportId (even caller: "app") promotes
    const hC = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/doc-c",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    await registry.callTool(
      hC.childSessionId,
      "note_get",
      {},
      { caller: "app", viewportId: "ext-vp-1" },
    );
    expect(
      registry.getEmbedSessionRecord(hC.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("managed");
    const detachC = await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: hC.embedId,
      graceMs: 0,
    });
    expect(detachC.outcome.kind).toBe("detached");
    expect(registry.snapshotSession(hC.childSessionId)?.status).toBe("active");
  });

  it("TC-19 & TC-15: embed_parent_cleanup promotes ephemeral child on rejected/timed_out without calling save or SIGKILL, and defers teardown until accepted", async () => {
    const dir = await createWorkDir("tc19-embed-negotiate");
    const consoleCid = await fakeCid("tc19-console");
    const rejectCid = await fakeCid("tc19-reject-app");
    const timeoutCid = await fakeCid("tc19-timeout-app");
    const inputCid = await fakeCid("tc19-input");
    const consoleMock = await createMockChannelApp();
    const rejectKillSpy = vi.fn().mockResolvedValue(undefined);
    const timeoutKillSpy = vi.fn().mockResolvedValue(undefined);
    let rejectClose = true;
    const rejectApp = await createMockChannelApp({
      lifecycle: { kind: "open-v1" },
      onShutdownRequest: ({ reason }) => {
        if (rejectClose) {
          return Promise.resolve({
            decision: "rejected",
            code: "DRAFT_SAVE_FAILED",
            reason: `rejected (${reason}): disk full`,
          });
        }
        return Promise.resolve({ decision: "accepted" });
      },
    });
    rejectApp.managed.kill = rejectKillSpy;
    const timeoutApp = await createMockChannelApp({
      lifecycle: { kind: "open-v1" },
      onShutdownRequest: () => new Promise(() => {}),
    });
    timeoutApp.managed.kill = timeoutKillSpy;

    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      shutdownNegotiationTimeoutMs: 120,
      graceMs: 120,
      getDaemonPort: () => 45183,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `run-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.appCid ?? rejectCid,
              dir,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) => {
        if (prepared.appCid === consoleCid) return consoleMock.managed;
        if (prepared.appCid === rejectCid) return rejectApp.managed;
        return timeoutApp.managed;
      },
    });
    cleanups.push(async () => {
      await registry.shutdown({ force: true });
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;

    // TC-15: When embedded child rejects direct user_close, its embed attachment stays 100% intact!
    const hA = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/reject-a",
        appCid: rejectCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    registry.reportOpenSessionMetadata(
      registry.snapshotSession(hA.childSessionId)!.runId!,
      {
        sequence: 1,
        revision: 1,
        status: "open",
        inputCid,
        dirty: true,
        changedFromInput: true,
      },
    );
    const directRejected = await registry.requestGracefulShutdown(
      hA.childSessionId,
      { reason: "user_close" },
    );
    expect(directRejected.negotiation.outcome).toBe("rejected");
    expect(registry.embedManager.getAttachment(hA.embedId)).toBeDefined();
    expect(registry.snapshotSession(hA.childSessionId)?.status).toBe("active");

    // TC-19 Case A: Detach ephemeral child that rejects embed_parent_cleanup -> managed + detached, zero save/SIGKILL
    const resA = await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: hA.embedId,
      graceMs: 0,
      dirtyPolicy: "negotiate-close",
    });
    expect(resA.outcome).toEqual({
      kind: "kept-dirty-detached",
      reason: "rejected (embed_parent_cleanup): disk full",
    });
    expect(registry.snapshotSession(hA.childSessionId)?.status).toBe(
      "detached",
    );
    expect(
      registry.getEmbedSessionRecord(hA.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("managed");
    expect(rejectApp.receivedToolCalls).not.toContain("save");
    expect(rejectApp.receivedToolCalls).not.toContain("open_save");
    expect(rejectKillSpy).not.toHaveBeenCalled();
    rejectClose = false;

    // TC-19 Case B: Ephemeral child times out during embed_parent_cleanup -> managed + detached, zero SIGKILL
    const hB = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/timeout-b",
        appCid: timeoutCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    const resB = await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: hB.embedId,
      graceMs: 0,
      dirtyPolicy: "negotiate-close",
    });
    expect(resB.outcome.kind).toBe("kept-dirty-detached");
    expect(registry.snapshotSession(hB.childSessionId)?.status).toBe(
      "detached",
    );
    expect(
      registry.getEmbedSessionRecord(hB.childSessionId)?.ephemeralLifecycle
        .kind,
    ).toBe("managed");
    expect(timeoutKillSpy).not.toHaveBeenCalled();
  });

  it("Issue #4: closeSessionVerified revokes child embeds, cascade-detaches parent embeds, resets assets, and emits finished state", async () => {
    const dir = await createWorkDir("issue4-verified-close");
    const consoleCid = await fakeCid("issue4-console");
    const noteCid = await fakeCid("issue4-note");
    const consoleMock = await createMockChannelApp();
    const noteMocks = [
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
    ];
    let noteIdx = 0;

    let runSeq = 0;
    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 45184,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `run-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.appCid ?? noteCid,
              dir,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared) => {
        if (prepared.appCid === consoleCid) return consoleMock.managed;
        return noteMocks[noteIdx++]!.managed;
      },
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const child = (
      await registry.openSession({ target: "ipab://local/v1", app: noteCid })
    ).session;
    const hChild = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );

    const childStatuses: string[] = [];
    const unsubChild = registry.subscribeSessionEvents(
      child.sessionId,
      (ev) => {
        childStatuses.push(ev.status);
      },
    );
    const childSeq = registry.getSessionEventSeq(child.sessionId);
    const pollBeforeDiscard = registry.embedManager.pollEmbedEvents(
      parent.sessionId,
      { embedId: hChild.embedId, afterSeq: childSeq, timeoutMs: 10_000 },
    );

    const discardRes = await registry.closeSessionVerified({
      sessionId: child.sessionId,
      action: "close",
    });
    unsubChild();
    expect(discardRes.status).toBe("completed");
    expect(registry.embedManager.getAttachment(hChild.embedId)).toBeUndefined();
    const pollRes = await pollBeforeDiscard;
    // Deferred teardown (TC-15): the initial closing state event arrives while the embed is
    // still attached during negotiation, and revocation occurs strictly after acceptance.
    expect(
      pollRes.events.some(
        (ev) => ev.kind === "embed-revoked" || ev.kind === "session-state",
      ),
    ).toBe(true);
    expect(childStatuses).toContain("closing");
    expect(childStatuses[childStatuses.length - 1]).toBe("finished");

    // Now spawn an ephemeral child under parent and close parent via closeSessionVerified(action: "close")
    const hEph = await registry.embedManager.openEmbed(
      parent.sessionId,
      {
        kind: "target",
        target: "ipab://local/v2",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    const parentStatuses: string[] = [];
    const unsubParent = registry.subscribeSessionEvents(
      parent.sessionId,
      (ev) => {
        parentStatuses.push(ev.status);
      },
    );
    const closeParentRes = await registry.closeSessionVerified({
      sessionId: parent.sessionId,
      action: "close",
    });
    unsubParent();
    expect(closeParentRes.status).toBe("completed");
    expect(registry.embedManager.getAttachment(hEph.embedId)).toBeUndefined();
    expect(registry.snapshotSession(hEph.childSessionId)?.status).toBe(
      "finished",
    );
    expect(parentStatuses).toContain("closing");
    expect(parentStatuses[parentStatuses.length - 1]).toBe("finished");
  });

  it("Issue #5: guards openEmbed against closing-parent and quota-race TOCTOU without leaking ephemeral children", async () => {
    const dir = await createWorkDir("issue5-toctou");
    const consoleCid = await fakeCid("issue5-console");
    const noteCid = await fakeCid("issue5-note");
    const consoleMock = await createMockChannelApp();
    const childMockA = await createMockChannelApp({
      lifecycle: { kind: "open-v1" },
    });

    let runSeq = 0;
    let releaseSpawnGate: (() => void) | null = null;
    let spawnedChildIdA: string | null = null;

    const registry = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 45185,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      embedLimits: { maxEmbedsPerParent: 1 },
      runHost: {
        prepareRun: async (params) => {
          const runId = `run-${String(++runSeq)}`;
          if (params.appCid !== consoleCid && releaseSpawnGate === null) {
            await new Promise<void>((res) => {
              releaseSpawnGate = res;
            });
          }
          return makePreparedRun({
            runId,
            origin: params.origin,
            appCid: params.appCid ?? noteCid,
            dir,
          });
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared, opts) => {
        if (prepared.appCid === consoleCid) return consoleMock.managed;
        spawnedChildIdA = opts.sessionId;
        return childMockA.managed;
      },
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    // Case A: Parent closes while ephemeral child spawn is in flight -> rejects & cleans up orphan child
    const parentA = (await registry.execSession({ app: consoleCid })).session;
    const racingOpenA = registry.embedManager.openEmbed(
      parentA.sessionId,
      {
        kind: "target",
        target: "ipab://local/race-close",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );

    // Wait until prepareRun is paused on the gate, then close parentA and release gate
    await new Promise((r) => setTimeout(r, 30));
    const closePromise = registry.closeSession({
      sessionId: parentA.sessionId,
    });
    const gateA = releaseSpawnGate as (() => void) | null;
    releaseSpawnGate = () => {};
    gateA?.();

    await expect(racingOpenA).rejects.toMatchObject({
      code: "EMBED_REVOKED",
    });
    await closePromise;

    await vi.waitFor(() => {
      expect(spawnedChildIdA).not.toBeNull();
      const snap = registry.snapshotSession(spawnedChildIdA!);
      expect(snap === null || snap.status === "finished").toBe(true);
    });
    expect(registry.embedManager.getActiveAttachmentCount()).toBe(0);

    // Case B: Two concurrent spawns racing on maxEmbedsPerParent=1 -> 1 succeeds, 1 fails with EMBED_QUOTA_EXCEEDED and cleans up its orphan
    const dir2 = await createWorkDir("issue5-quota");
    const consoleMock2 = await createMockChannelApp();
    const quotaChildMocks = [
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
      await createMockChannelApp({ lifecycle: { kind: "open-v1" } }),
    ];
    let quotaIdx = 0;
    const quotaSpawnedIds: string[] = [];
    const gates: Array<() => void> = [];

    const registry2 = new SessionRegistry({
      stateDir: dir2,
      getDaemonPort: () => 45186,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      embedLimits: { maxEmbedsPerParent: 1 },
      runHost: {
        prepareRun: async (params) => {
          const runId = `run-q-${String(++runSeq)}`;
          if (params.appCid !== consoleCid) {
            await new Promise<void>((res) => {
              gates.push(res);
            });
          }
          return makePreparedRun({
            runId,
            origin: params.origin,
            appCid: params.appCid ?? noteCid,
            dir: dir2,
          });
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: (prepared, opts) => {
        if (prepared.appCid === consoleCid) return consoleMock2.managed;
        quotaSpawnedIds.push(opts.sessionId);
        return quotaChildMocks[quotaIdx++]!.managed;
      },
    });
    cleanups.push(async () => {
      await registry2.shutdown();
    });

    const parentB = (await registry2.execSession({ app: consoleCid })).session;
    const p1 = registry2.embedManager.openEmbed(
      parentB.sessionId,
      {
        kind: "target",
        target: "ipab://local/q1",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    const p2 = registry2.embedManager.openEmbed(
      parentB.sessionId,
      {
        kind: "target",
        target: "ipab://local/q2",
        appCid: noteCid,
        newSession: true,
      },
      { kind: "privileged-console" },
    );
    const completed = Promise.allSettled([p1, p2]);
    await vi.waitFor(() => {
      expect(gates).toHaveLength(1);
    });
    for (const release of gates) release();

    const settled = await completed;
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "EMBED_QUOTA_EXCEEDED",
    });

    const winnerId = (
      fulfilled[0] as PromiseFulfilledResult<{ childSessionId: string }>
    ).value.childSessionId;
    expect(quotaSpawnedIds).toEqual([winnerId]);
    expect(registry2.embedManager.getActiveAttachmentCount()).toBe(1);
    expect(registry2.snapshotSession(winnerId)?.status).toBe("active");
  });

  it("TC-02: resolveEmbedLimitsConfig accepts 0 (unlimited) and rejects invalid values", () => {
    expect(resolveEmbedLimitsConfig().maxEmbedsPerParent).toBe(4);
    expect(
      resolveEmbedLimitsConfig({ maxEmbedsPerParent: 0 }).maxEmbedsPerParent,
    ).toBe(0);
    expect(
      resolveEmbedLimitsConfig({ maxEmbedsPerParent: 10 }).maxEmbedsPerParent,
    ).toBe(10);

    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ] as const) {
      let caught: unknown;
      try {
        resolveEmbedLimitsConfig({ maxEmbedsPerParent: bad });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EmbedSessionError);
      expect(caught).toMatchObject({
        code: "VALIDATION_ERROR",
        exitCode: 2,
      });
    }
  });

  it("TC-03: enforces custom positive maxEmbedsPerParent=2, reports actual limit, and frees slot on detach", async () => {
    const dir = await createWorkDir("tc-03-custom-limit");
    const consoleCid = await fakeCid("console-tc03");
    const appCid = await fakeCid("child-tc03");
    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 4; i++)
      mocks.push((await createMockChannelApp()).managed);
    let idx = 0;
    let seq = 0;
    const registry = new SessionRegistry({
      stateDir: join(dir, "state"),
      maxSessions: 8,
      embedLimits: { maxEmbedsPerParent: 2 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-tc03-${String(++seq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const s1 = (await registry.execSession({ app: appCid })).session;
    const s2 = (await registry.execSession({ app: appCid })).session;
    const s3 = (await registry.execSession({ app: appCid })).session;

    const h1 = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: s1.sessionId },
      { kind: "privileged-console" },
    );
    await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: s2.sessionId },
      { kind: "privileged-console" },
    );
    expect(
      registry.getEmbedSessionRecord(parent.sessionId)?.childEmbedIds.size,
    ).toBe(2);

    let caught: unknown;
    try {
      await registry.embedManager.openEmbed(
        parent.sessionId,
        { kind: "session", sessionId: s3.sessionId },
        { kind: "privileged-console" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EmbedSessionError);
    expect((caught as EmbedSessionError).code).toBe("EMBED_QUOTA_EXCEEDED");
    expect((caught as EmbedSessionError).message).toContain("(2)");
    expect((caught as EmbedSessionError).details).toMatchObject({
      parentSessionId: parent.sessionId,
      maxEmbedsPerParent: 2,
      activeEmbeds: 2,
    });

    await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: h1.embedId,
    });
    const h3 = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: s3.sessionId },
      { kind: "privileged-console" },
    );
    expect(h3.childSessionId).toBe(s3.sessionId);
  });

  it("TC-04: maxEmbedsPerParent=0 disables per-parent cap while preserving cycle detection, detach, and parent cleanup", async () => {
    const dir = await createWorkDir("tc-04-unlimited");
    const consoleCid = await fakeCid("console-tc04");
    const appCid = await fakeCid("child-tc04");
    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 8; i++)
      mocks.push((await createMockChannelApp()).managed);
    let idx = 0;
    let seq = 0;
    const registry = new SessionRegistry({
      stateDir: join(dir, "state"),
      maxSessions: 12,
      embedLimits: { maxEmbedsPerParent: 0 },
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-tc04-${String(++seq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          );
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const handles: Array<{ embedId: string; childSessionId: string }> = [];
    for (let i = 0; i < 6; i++) {
      const h = await registry.embedManager.openEmbed(
        parent.sessionId,
        {
          kind: "target",
          target: `ipab://local/unlimited-${String(i)}`,
          appCid,
          newSession: true,
        },
        { kind: "privileged-console" },
      );
      handles.push(h);
    }
    expect(
      registry.getEmbedSessionRecord(parent.sessionId)?.childEmbedIds.size,
    ).toBe(6);

    // Cycle detection still active when per-parent limit is disabled
    await expect(
      registry.embedManager.openEmbed(
        parent.sessionId,
        { kind: "session", sessionId: parent.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });

    // Detach one child
    await registry.embedManager.detachEmbed(parent.sessionId, {
      embedId: handles[0]!.embedId,
    });
    expect(
      registry.getEmbedSessionRecord(parent.sessionId)?.childEmbedIds.size,
    ).toBe(5);

    // Parent cleanup detaches all remaining attachments and reclaims ephemeral children
    await registry.embedManager.detachAllForParent(parent.sessionId, {
      graceMs: 0,
    });
    expect(
      registry.getEmbedSessionRecord(parent.sessionId)?.childEmbedIds.size,
    ).toBe(0);
    expect(registry.embedManager.getActiveAttachmentCount()).toBe(0);
  });

  it("CS-04 & CS-05: drops BUILTIN_CONSOLE_URI sentinel, blocks ordinary App from embedding configured Console CID, and blocks Console -> AppA -> Console indirect recursion", async () => {
    // CS-05: BUILTIN_CONSOLE_URI is no longer exported
    expect("BUILTIN_CONSOLE_URI" in embedModule).toBe(false);

    // CS-05: Console -> AppA -> Console indirect recursion blocked via CONFIGURED_CONSOLE_IDENTITY
    const dir = await mkdtemp(join(resolve("."), ".test-embed-cs05-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const consoleCid = await fakeCid("cs05-console");
    const appACid = await fakeCid("cs05-app-a");
    const bundleCid = await fakeCid("cs05-bundle");

    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 4; i++) {
      mocks.push((await createMockChannelApp()).managed);
    }
    let idx = 0;
    let runSeq = 0;
    const reg = new SessionRegistry({
      stateDir: dir,
      getDaemonPort: () => 41234,
      getConfiguredConsoleCid: () => consoleCid,
      isProcessAlive: () => true,
      runHost: {
        resolveOpenTarget: (params) =>
          Promise.resolve({
            reuseKey: `${params.target}::${params.appCid ?? appACid}`,
            kind: "uri",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid,
            appCid: params.appCid ?? appACid,
            swarmUrl: null,
            openTarget: null,
          }),
        prepareRun: (params) =>
          Promise.resolve(
            makePreparedRun({
              runId: `cs05-run-${String(++runSeq)}`,
              origin: params.origin,
              appCid: params.preResolved?.appCid ?? params.appCid ?? appACid,
              dir,
              targetCid: bundleCid,
            }),
          ),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await reg.shutdown();
    });

    const console1 = (await reg.execSession({ app: consoleCid })).session;
    const console2 = (await reg.execSession({ app: consoleCid })).session;
    const appA = (await reg.execSession({ app: appACid })).session;

    // Console -> AppA succeeds
    await expect(
      reg.embedManager.openEmbed(
        console1.sessionId,
        { kind: "session", sessionId: appA.sessionId },
        { kind: "privileged-console" },
      ),
    ).resolves.toMatchObject({ childSessionId: appA.sessionId });

    // Console -> AppA -> Console2 is blocked with EMBED_SELF_APP_FORBIDDEN (via CONFIGURED_CONSOLE_IDENTITY)
    await expect(
      reg.embedManager.openEmbed(
        appA.sessionId,
        { kind: "session", sessionId: console2.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_SELF_APP_FORBIDDEN" });

    // Console -> AppA -> Console1 (ancestor) is blocked with EMBED_CYCLE_DETECTED
    await expect(
      reg.embedManager.openEmbed(
        appA.sessionId,
        { kind: "session", sessionId: console1.sessionId },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });

    // CS-04: Ordinary App cannot embed configured Console CID via direct CID, ipab:// URI, or bare "console"
    const harness = await startHarness();
    cleanups.push(() => harness.close());
    const realConsoleCid = await consoleFixtureApp(harness.store, false);
    const target = await content(harness.store, "hello", { title: "Hello" });
    harness.service.state.setConfig("console.cid", realConsoleCid);
    await harness.client.swarms.fsSet({
      swarm: "local",
      path: "ipab/apps/console",
      cid: realConsoleCid,
    });
    await harness.client.swarms.fsSet({
      swarm: "local",
      path: "notes/hello",
      cid: target.root,
    });

    const activeRuns = (
      harness.service as unknown as {
        activeRuns: Map<string, Record<string, unknown>>;
      }
    ).activeRuns;
    activeRuns.set("run-ordinary-parent", {
      finished: false,
      selectedSwarm: "local",
      owner: null,
      openTarget: null,
      controller: new AbortController(),
      handler: {
        store: harness.store,
        grantedCapabilities: new Set([IPAB_EMBED_CAPABILITY]),
        resolveBundleReference: (ref: string) =>
          Promise.resolve({ cid: ref, swarm: null }),
      },
    });

    const resolveScopedTarget = (
      harness.service as unknown as {
        resolveScopedTarget: (
          runId: string,
          spec: { target: string; appCid?: string },
          signal: AbortSignal,
        ) => Promise<unknown>;
      }
    ).resolveScopedTarget.bind(harness.service);

    for (const spec of [
      { target: target.root, appCid: realConsoleCid },
      { target: "ipab://local/ipab/apps/console" },
      { target: "console" },
      { target: target.root, appCid: "console" },
    ]) {
      await expect(
        resolveScopedTarget(
          "run-ordinary-parent",
          spec,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });
    }
  }, 20_000);

  it("tracks and awaits cascade embed cleanup, sweeps expired embed tokens, and aligns embedToken/viewGrant sliding TTL (ARCH-038)", async () => {
    const dir = await createWorkDir("arch-038-lifecycle");
    const consoleCid = await fakeCid("console-arch038");
    const appCid = await fakeCid("child-arch038");
    const assetCid = await fakeCid("assets-arch038");
    const mocks: ManagedDaemonApp[] = [];
    for (let i = 0; i < 4; i++)
      mocks.push((await createMockChannelApp()).managed);
    let idx = 0;
    let seq = 0;
    const registry = new SessionRegistry({
      stateDir: join(dir, "state"),
      maxSessions: 8,
      embedLimits: { surfaceTokenTtlMs: 80 },
      getDaemonPort: () => 41235,
      getConfiguredConsoleCid: () => consoleCid,
      isRunEmbedCapable: () => true,
      isProcessAlive: () => true,
      runHost: {
        prepareRun: (params) => {
          const runId = `run-arch038-${String(++seq)}`;
          return Promise.resolve(
            makePreparedRun({
              runId,
              origin: params.origin,
              appCid: params.appCid ?? appCid,
              dir,
            }),
          );
        },
        resolveAppAssetsBundle: () =>
          Promise.resolve({
            assetsBundleCid: assetCid,
            htmlEntries: ["index.html"],
          }),
        runIpc: () => Promise.resolve(null),
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      },
      startManagedApp: () => mocks[idx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown({ force: true });
    });

    const parent = (await registry.execSession({ app: consoleCid })).session;
    const child = (await registry.execSession({ app: appCid })).session;
    const handle = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );

    // 1. Sliding TTL alignment: verifying embedToken renews viewGrant past initial 80ms TTL
    if (!("embedShellUrl" in handle)) {
      throw new Error("Expected mcp-app embed handle.");
    }
    const embedToken = new URL(handle.embedShellUrl).searchParams.get(
      "embedToken",
    );
    expect(embedToken).toBeTruthy();
    const initialFramePath = registry.resolveViewFramePath(
      child.sessionId,
      handle.viewUri,
      handle.embedId,
    );
    expect(initialFramePath).toContain("?viewGrant=");
    const [grantPath, grantQuery] = initialFramePath!.split("?");
    const grantKey = new URLSearchParams(grantQuery).get("viewGrant")!;

    await new Promise((r) => setTimeout(r, 45));
    const verifiedMid = registry.embedManager.verifyEmbedToken(
      child.sessionId,
      embedToken,
    );
    expect(verifiedMid.ok).toBe(true);

    // Cross the original 80ms deadline (45 + 50 = 95ms > 80ms); both embedToken & viewGrant remain valid!
    await new Promise((r) => setTimeout(r, 50));
    expect(registry.resolveViewGrant(grantKey, grantPath!)).not.toBeNull();

    // 2. After idling past the renewed TTL, sweepExpiredTokens proactively detaches expired attachments & clears viewGrants
    await new Promise((r) => setTimeout(r, 110));
    const swept = await registry.embedManager.sweepExpiredTokens();
    expect(swept).toBe(1);
    expect(registry.embedManager.getActiveAttachmentCount()).toBe(0);
    expect(registry.resolveViewGrant(grantKey, grantPath!)).toBeNull();

    // 3. Cascade embed cleanup triggered by endEmbedScope() / setStatus() is tracked and awaited
    const handle2 = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );
    expect(registry.embedManager.getActiveAttachmentCount()).toBe(1);
    let detachFinished = false;
    const origDetach = registry.embedManager.detachAllForParent.bind(
      registry.embedManager,
    );
    const detachSpy = vi
      .spyOn(registry.embedManager, "detachAllForParent")
      .mockImplementation(async (...args) => {
        await new Promise((r) => setTimeout(r, 30));
        await origDetach(...args);
        detachFinished = true;
      });
    try {
      await registry.endEmbedScope(parent.sessionId);
      expect(detachFinished).toBe(true);
      expect(registry.embedManager.getActiveAttachmentCount()).toBe(0);
      expect(handle2.embedId).toBeTruthy();
    } finally {
      detachSpy.mockRestore();
    }
  });
});
