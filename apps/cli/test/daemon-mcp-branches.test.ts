import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  SESSION_HOST_URI,
  createSessionHostController,
  type PostMessageTargetLike,
  type SessionHostController,
  type SessionHostFallbackState,
  type SessionHostInnerFrameLike,
} from "../src/daemon-mcp-shell.js";
import {
  DaemonMcpServer,
  createDaemonMcpHandler,
  type DaemonMcpBackend,
} from "../src/daemon-mcp.js";
import {
  SessionRegistryError,
  type SessionRegistry,
} from "../src/daemon-session-registry.js";
import { HostError } from "../src/host-error.js";
import { EMPTY_UNIXFS_DIRECTORY_CID } from "../src/space-path.js";

const activeControllers: SessionHostController[] = [];
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeControllers.length > 0) {
    activeControllers.pop()?.dispose();
  }
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close();
  }
  vi.useRealTimers();
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface ShellRig {
  readonly controller: SessionHostController;
  readonly outerMessages: Record<string, unknown>[];
  readonly innerMessages: Record<string, unknown>[];
  readonly srcdocs: string[];
  readonly statuses: string[];
  readonly errors: string[];
  readonly fallbacks: SessionHostFallbackState[];
  readonly outerParent: PostMessageTargetLike;
  readonly innerWindow: PostMessageTargetLike;
  setInnerWindowPresent(present: boolean): void;
  setSrcdocThrows(shouldThrow: boolean): void;
}

function createShellRig(options?: {
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly teardownTimeoutMs?: number;
  readonly mountTimeoutMs?: number;
  readonly useDefaults?: boolean;
  readonly onOuterMessage?: (
    msg: Record<string, unknown>,
    rig: ShellRig,
  ) => void;
}): ShellRig {
  const outerMessages: Record<string, unknown>[] = [];
  const innerMessages: Record<string, unknown>[] = [];
  const srcdocs: string[] = [];
  const statuses: string[] = [];
  const errors: string[] = [];
  const fallbacks: SessionHostFallbackState[] = [];
  let innerPresent = true;
  let srcdocThrows = false;

  const innerWindow: PostMessageTargetLike = {
    postMessage: (message: unknown) => {
      innerMessages.push(message as Record<string, unknown>);
    },
  };

  const innerFrame: SessionHostInnerFrameLike = {
    get contentWindow() {
      return innerPresent ? innerWindow : null;
    },
    setSrcdoc: (html: string) => {
      if (srcdocThrows) {
        throw new Error("srcdoc assignment failed");
      }
      srcdocs.push(html);
    },
  };

  const rigBox: { current?: ShellRig } = {};
  const outerParent: PostMessageTargetLike = {
    postMessage: (message: unknown) => {
      const record = message as Record<string, unknown>;
      outerMessages.push(record);
      if (rigBox.current && options?.onOuterMessage) {
        options.onOuterMessage(record, rigBox.current);
      }
    },
  };

  const controller = options?.useDefaults
    ? createSessionHostController({
        outerParent,
        innerFrame,
      })
    : createSessionHostController({
        outerParent,
        innerFrame,
        ...(options?.targetOrigin !== undefined
          ? { targetOrigin: options.targetOrigin }
          : {}),
        ...(options?.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
        ...(options?.teardownTimeoutMs !== undefined
          ? { teardownTimeoutMs: options.teardownTimeoutMs }
          : {}),
        ...(options?.mountTimeoutMs !== undefined
          ? { mountTimeoutMs: options.mountTimeoutMs }
          : {}),
        onStatus: (s) => statuses.push(s),
        onError: (e) => errors.push(e),
        onFallback: (f) => fallbacks.push(f),
      });
  activeControllers.push(controller);

  const rig: ShellRig = {
    controller,
    outerMessages,
    innerMessages,
    srcdocs,
    statuses,
    errors,
    fallbacks,
    outerParent,
    innerWindow,
    setInnerWindowPresent: (present: boolean) => {
      innerPresent = present;
    },
    setSrcdocThrows: (shouldThrow: boolean) => {
      srcdocThrows = shouldThrow;
    },
  };
  rigBox.current = rig;
  return rig;
}

function createStubBackend(overrides?: {
  readonly sessionRegistry?: Partial<Record<string, unknown>>;
  readonly backend?: Partial<DaemonMcpBackend>;
}): {
  readonly backend: DaemonMcpBackend;
  readonly calls: Array<{ readonly method: string; readonly args: unknown[] }>;
  readonly disconnectedViewports: string[];
} {
  const calls: Array<{ readonly method: string; readonly args: unknown[] }> =
    [];
  const disconnectedViewports: string[] = [];

  const record =
    <T>(method: string, result: T) =>
    (...args: unknown[]): Promise<T> => {
      calls.push({ method, args });
      return Promise.resolve(result);
    };

  const defaultSession = {
    sessionId: "s1",
    mode: "open",
    status: "active",
    origin: "mcp",
    target: "ipab://local/doc",
    bundleCid: "bafybundle",
    appCid: "bafyapp",
    readOnly: false,
    webUrl: "http://127.0.0.1:9999/s1",
    viewUri: "ui://app/main",
  };

  const registryStub = {
    openSession: vi.fn((params: unknown, viewportId?: string) => {
      calls.push({ method: "openSession", args: [params, viewportId] });
      return Promise.resolve({
        session: defaultSession,
        tools: [{ name: "edit", description: "Edit", inputSchema: {} }],
      });
    }),
    execSession: vi.fn((params: unknown, viewportId?: string) => {
      calls.push({ method: "execSession", args: [params, viewportId] });
      return Promise.resolve({
        session: { ...defaultSession, mode: "exec", readOnly: true },
        tools: [{ name: "run", description: "Run", inputSchema: {} }],
      });
    }),
    listSessions: vi.fn((params?: unknown) => {
      calls.push({ method: "listSessions", args: [params] });
      return [defaultSession];
    }),
    inspectSession: vi.fn((sessionId: string) => {
      calls.push({ method: "inspectSession", args: [sessionId] });
      return Promise.resolve({
        session: defaultSession,
        tools: [{ name: "edit", description: "Edit", inputSchema: {} }],
        views: [{ uri: "ui://app/main" }],
      });
    }),
    callTool: vi.fn(
      (
        sessionId: string,
        tool: string,
        toolArgs: Record<string, unknown>,
        opts?: unknown,
      ) => {
        calls.push({
          method: "callTool",
          args: [sessionId, tool, toolArgs, opts],
        });
        return Promise.resolve({
          result: {
            content: [{ type: "text", text: "ok-text" }],
            structuredContent: { ok: true },
            isError: false,
          },
        });
      },
    ),
    viewSession: vi.fn(
      (sessionId: string, viewUri?: string, viewportId?: string) => {
        calls.push({
          method: "viewSession",
          args: [sessionId, viewUri, viewportId],
        });
        return Promise.resolve({
          sessionId,
          mode: "open",
          status: "active",
          webUrl: "http://127.0.0.1:9999/s1",
          viewUri: viewUri ?? "ui://app/main",
          summary: "Viewing session s1",
        });
      },
    ),
    closeSession: vi.fn((params: unknown) => {
      calls.push({ method: "closeSession", args: [params] });
      return Promise.resolve({
        sessionId: "s1",
        status: "finished",
        saved: true,
        outputCid: "bafyout",
        published: { target: "ipab://local/doc", cid: "bafyout" },
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
      });
    }),
    requestGracefulShutdown: vi.fn((sessionId: string, options?: unknown) => {
      calls.push({
        method: "requestGracefulShutdown",
        args: [sessionId, options],
      });
      return Promise.resolve({
        sessionId,
        status: "finished",
        saved: true,
        outputCid: "bafyout",
        published: { target: "ipab://local/doc", cid: "bafyout" },
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
      });
    }),
    fetchViewHtml: vi.fn((sessionId: string, viewUri?: string) => {
      calls.push({ method: "fetchViewHtml", args: [sessionId, viewUri] });
      return Promise.resolve({
        sessionId,
        viewUri: viewUri ?? "ui://app/main",
        webUrl: "http://127.0.0.1:9999/s1",
        mimeType: MCP_APPS_MIME_TYPE,
        html: "<html>ok</html>",
      });
    }),
    resolveViewFrameUrl: vi.fn(() => null),
    counts: vi.fn(() => ({
      activeSessions: 1,
      detachedSessions: 2,
      crashedSessions: 0,
      disconnectedSessions: 0,
      interruptedSessions: 0,
    })),
    getPressureSnapshot: vi.fn(() => {
      calls.push({ method: "getPressureSnapshot", args: [] });
      return Promise.resolve({
        sampledAt: "2026-01-01T00:00:00.000Z",
        maxSessions: 8,
        activeSlots: 3,
        normalActiveSlots: 3,
        consoleReservedActive: false,
        tierCounts: {
          foreground: 1,
          backgroundRetained: 0,
          backgroundReclaimable: 2,
        },
        blockedSummary: {
          foregroundCount: 1,
          retainedCount: 0,
          consoleProtectedCount: 0,
          cliCount: 0,
          startingOrClosingCount: 0,
          disconnectedOwnedCount: 0,
        },
        memoryPressure: {
          state: "normal",
          budgetState: "normal",
          hostState: "normal",
          sampledAt: "2026-01-01T00:00:00.000Z",
          daemonRssBytes: 64 * 1024 * 1024,
          managedSessionsMemoryBytes: 0,
          knownMemorySessions: 0,
          unknownMemorySessions: 3,
          hostMemoryTotalBytes: null,
          hostMemoryAvailableBytes: null,
          hostMemoryUsedPercent: null,
          hostMemorySource: "unavailable",
          memoryLimitMb: null,
          memoryPressureHighPercent: null,
          memoryPressureLowPercent: null,
        },
        quotaCandidates: [],
        memoryCandidates: [],
        recentReclaims: [],
      });
    }),
    setSessionRetention: vi.fn((sessionId: string, params: unknown) => {
      calls.push({ method: "setSessionRetention", args: [sessionId, params] });
      const opts = params as { reason: string; ttlSeconds?: number };
      const ttlMs = (opts.ttlSeconds ?? 3600) * 1000;
      return {
        sessionId,
        retention: {
          active: true,
          reason: opts.reason,
          owner: "operator" as const,
          grantedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-01T01:00:00.000Z",
          ttlMs,
        },
        lifecycleTier: "background_retained" as const,
      };
    }),
    releaseSessionRetention: vi.fn((sessionId: string, params?: unknown) => {
      calls.push({
        method: "releaseSessionRetention",
        args: [sessionId, params],
      });
      return {
        sessionId,
        released: true,
        lifecycleTier: "background_reclaimable" as const,
      };
    }),
    onViewportDisconnected: vi.fn((viewportId: string) => {
      disconnectedViewports.push(viewportId);
      return Promise.resolve();
    }),
    ...overrides?.sessionRegistry,
  } as unknown as SessionRegistry;

  const backend: DaemonMcpBackend = {
    stateDir: "/tmp/state",
    startedAt: "2026-01-01T00:00:00.000Z",
    sessionRegistry: registryStub,
    swarmList: record("swarmList", {
      swarms: [{ name: "local" }],
      defaultSwarm: "local",
    }),
    swarmStatus: record("swarmStatus", {
      swarm: "local",
      reachable: true,
      headCid: "bafyhead",
    }),
    swarmMembers: record("swarmMembers", {
      swarm: "local",
      members: [{ id: "m1" }],
    }),
    swarmMeta: record("swarmMeta", {
      swarm: "local",
      title: "Local",
      headCid: "bafyhead",
    }),
    swarmSync: record("swarmSync", {
      swarm: "local",
      updated: true,
      headCid: "bafyhead",
    }),
    swarmJoin: record("swarmJoin", {
      alias: "work",
      url: "https://hub.example.com",
      requestId: "req-1",
    }),
    swarmConnect: record("swarmConnect", {
      alias: "work",
      url: "https://hub.example.com",
      seq: 1,
      headCid: "bafyhead",
    }),
    swarmRm: record("swarmRm", {
      removed: "work",
      localRegistrationOnly: true,
    }),
    swarmProfileUpdate: record("swarmProfileUpdate", {
      alias: "work",
      seq: 2,
      headCid: "bafyhead2",
      updated: true,
    }),
    fsLs: record("fsLs", {
      swarm: "local",
      path: "/",
      entries: [{ name: "a" }],
    }),
    fsStat: record("fsStat", {
      target: "ipab://local/a",
      exists: true,
      cid: "bafya",
    }),
    fsCat: record("fsCat", {
      cid: "bafya",
      path: "a",
      swarm: "local",
      kind: "file",
      size: 5,
      offset: 0,
      bytesRead: 5,
      truncated: false,
      encoding: "utf8",
      content: "hello",
    }),
    bundleInspect: record("bundleInspect", { cid: "bafya", files: [] }),
    fsSet: record("fsSet", { target: "ipab://local/a", cid: "bafya" }),
    fsRm: record("fsRm", { target: "ipab://local/a", removedCid: "bafya" }),
    fsSearch: record("fsSearch", { items: [{ path: "/a" }] }),
    historyList: record("historyList", { runs: [{ id: "r1" }] }),
    profileGet: record("profileGet", {
      identityId: "id-1",
      name: "Alice",
      description: "",
    }),
    profileUpdate: record("profileUpdate", { identityId: "id-1" }),
    configGet: record("configGet", { items: [{ key: "k", value: "v" }] }),
    appList: record("appList", { apps: [{ cid: "bafyapp" }] }),
    appInspect: record("appInspect", {
      swarm: "local",
      alias: "local",
      app: { name: "app", cid: "bafyapp" },
    }),
    appSet: record("appSet", {
      swarm: "local",
      name: "app",
      path: "ipab/apps/app",
      cid: "bafyapp",
      updated: true,
    }),
    appRm: record("appRm", {
      swarm: "local",
      name: "app",
      path: "ipab/apps/app",
      removedCid: "bafyapp",
      referencedByBindings: [],
      warning: null,
    }),
    bindingList: record("bindingList", {
      swarm: "local",
      alias: "local",
      bindingPath: "ipab/bindings",
      appPath: "ipab/apps",
      items: [],
    }),
    bindingInspect: record("bindingInspect", {
      swarm: "local",
      alias: "local",
      schemaCid: "bafyschema",
      schemaTitle: "Schema",
    }),
    bindingResolve: record("bindingResolve", {
      appCid: "bafyapp",
      schemaCid: "bafyschema",
    }),
    bindingSet: record("bindingSet", { ok: true }),
    bindingRm: record("bindingRm", { ok: true }),
    templateList: record("templateList", { templates: [{ name: "t1" }] }),
    templateInspect: record("templateInspect", { name: "t1", cid: "bafyt1" }),
    templateSet: record("templateSet", { ok: true }),
    templateRm: record("templateRm", { ok: true }),
    skillList: record("skillList", { skills: [{ name: "sk1" }] }),
    skillGet: record("skillGet", { name: "sk1", cid: "bafysk1" }),
    skillSet: record("skillSet", { ok: true }),
    skillRm: record("skillRm", { ok: true }),
    skillSync: record("skillSync", { synced: ["sk1"] }),
    ...overrides?.backend,
  };

  return { backend, calls, disconnectedViewports };
}

async function startHttpServer(
  mcpServer: DaemonMcpServer,
): Promise<{ readonly baseUrl: string; readonly server: HttpServer }> {
  const handler = createDaemonMcpHandler(mcpServer);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  activeClosers.push(async () => {
    await mcpServer.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  return { baseUrl: `http://127.0.0.1:${port}/mcp`, server };
}

describe("daemon-mcp-shell branch coverage", { tags: ["unit"] }, () => {
  it("handles default options, start without hostContext, and disposed start/reportFrameError", async () => {
    const rig = createShellRig({ useDefaults: true });
    const startPromise = rig.controller.start();
    const initReq = rig.outerMessages[0]!;
    expect(initReq.method).toBe("ui/initialize");

    // Reply with non-record result (no hostContext)
    rig.controller.handleMessage(
      { jsonrpc: "2.0", id: initReq.id, result: "ok" },
      rig.outerParent,
    );
    await startPromise;
    expect(rig.controller.getState().initialized).toBe(true);
    expect(rig.controller.getState().hostContext).toEqual({});

    // Dispose twice (idempotent), then reportFrameError & start after dispose
    rig.controller.dispose();
    rig.controller.dispose();
    rig.controller.reportFrameError();
    await expect(rig.controller.start()).rejects.toThrow("disposed");

    // Ignored messages after dispose or malformed messages
    rig.controller.handleMessage(null, rig.outerParent);
    rig.controller.handleMessage({ jsonrpc: "1.0" }, rig.outerParent);
    rig.controller.handleMessage(
      { jsonrpc: "2.0", method: "ui/notifications/tool-input" },
      {},
    );
  });

  it("extracts HTML from top-level html, text content arrays, and handles non-record/missing/error fetch results", async () => {
    const responses: unknown[] = [
      // 1) non-record result -> HTML null
      null,
      // 2) content array with non-text item then text item
      {
        content: [
          { type: "image", data: "abc" },
          { type: "text", text: "<html>from-content</html>" },
        ],
      },
      // 3) top-level html string + webUrl validation (invalid URL, non-loopback, credentials, valid)
      { html: "<html>top-level</html>" },
      // 4) isError with no text content -> fallback error message
      {
        isError: true,
        structuredContent: { webUrl: "http://127.0.0.1:4321/ui" },
        content: [{ type: "image" }],
      },
      // 5) isError with text message
      {
        isError: true,
        content: [{ type: "text", text: "Session crashed" }],
      },
    ];

    const rig = createShellRig({
      onOuterMessage: (msg, r) => {
        if (msg.method === "tools/call" && msg.id !== undefined) {
          const next = responses.shift();
          queueMicrotask(() => {
            r.controller.handleMessage(
              { jsonrpc: "2.0", id: msg.id, result: next },
              r.outerParent,
            );
          });
        }
      },
    });

    // Trigger 1: non-record fetch result + invalid webUrl (catch branch)
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-null",
          webUrl: "not a url",
        },
      },
      rig.outerParent,
    );
    await flushMicrotasks();
    expect(rig.errors.at(-1)).toContain("did not return HTML");

    // Trigger 2: content array with non-text then text + non-loopback webUrl
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-content",
          viewUri: "  ui://v1  ",
          webUrl: "https://example.com/ui",
        },
      },
      rig.outerParent,
    );
    await flushMicrotasks();
    expect(rig.srcdocs.at(-1)).toBe("<html>from-content</html>");

    // Trigger 3: top-level html + webUrl with credentials (rejected)
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-top",
          webUrl: "http://user:pass@127.0.0.1:8080/ui",
        },
      },
      rig.outerParent,
    );
    await flushMicrotasks();
    expect(rig.srcdocs.at(-1)).toBe("<html>top-level</html>");

    // Trigger 4: isError without text content + valid structuredContent webUrl
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-err1",
        },
      },
      rig.outerParent,
    );
    await flushMicrotasks();
    expect(rig.errors.at(-1)).toContain("Failed to load UI for session s-err1");
    expect(rig.fallbacks.at(-1)).toEqual({
      visible: true,
      webUrl: "http://127.0.0.1:4321/ui",
      degraded: true,
    });

    // Trigger 5: isError with text content
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-err2",
        },
      },
      rig.outerParent,
    );
    await flushMicrotasks();
    expect(rig.errors.at(-1)).toBe("Session crashed");
  });

  it("handles setSrcdoc failure, mount timeout, stale generation, and fetch rejection", async () => {
    vi.useFakeTimers();

    // Case A: setSrcdoc throws -> reportFrameError
    const rigA = createShellRig({ mountTimeoutMs: 100 });
    rigA.setSrcdocThrows(true);
    rigA.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-throw",
        },
      },
      rigA.outerParent,
    );
    const reqA = rigA.outerMessages[0]!;
    rigA.controller.handleMessage(
      { jsonrpc: "2.0", id: reqA.id, result: { html: "<html>x</html>" } },
      rigA.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rigA.errors.at(-1)).toContain("Embedded App UI is unavailable");

    // Case B: stale generation when second mount starts before first resolves/rejects
    const rigB = createShellRig({ mountTimeoutMs: 50 });
    rigB.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-first",
        },
      },
      rigB.outerParent,
    );
    const firstId = rigB.outerMessages[0]!.id;
    rigB.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-second",
        },
      },
      rigB.outerParent,
    );
    const secondId = rigB.outerMessages[1]!.id;

    // Resolve stale first request -> ignored
    rigB.controller.handleMessage(
      { jsonrpc: "2.0", id: firstId, result: { html: "<html>stale</html>" } },
      rigB.outerParent,
    );
    await Promise.resolve();
    expect(rigB.srcdocs).toEqual([]);

    // Reject second request with outer JSON-RPC error missing code/message (defaults)
    rigB.controller.handleMessage(
      { jsonrpc: "2.0", id: secondId, error: {} },
      rigB.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rigB.errors.at(-1)).toBe("JSON-RPC error");

    // Case C: stale rejection ignored when disposed while pending
    const rigC = createShellRig({ requestTimeoutMs: 50 });
    rigC.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-disposed",
        },
      },
      rigC.outerParent,
    );
    rigC.controller.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(rigC.errors).toEqual([]);
  });

  it("handles outer/inner edge messages, teardown timeout, inner RPC errors with and without data, and missing innerWindow", async () => {
    vi.useFakeTimers();
    const rig = createShellRig({
      requestTimeoutMs: 80,
      teardownTimeoutMs: 40,
      mountTimeoutMs: 100,
    });

    // Outer invalid/unmatched messages
    rig.controller.handleMessage({ jsonrpc: "2.0", id: {} }, rig.outerParent);
    rig.controller.handleMessage({ jsonrpc: "2.0", id: 999 }, rig.outerParent);
    rig.controller.handleMessage({ jsonrpc: "2.0" }, rig.outerParent);
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: {},
        method: "ui/resource-teardown",
        params: "not-obj",
      },
      rig.outerParent,
    );

    // Notifications before mounted: host-context-changed, tool-input, tool-result without sessionId
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark" },
      },
      rig.outerParent,
    );
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { x: 1 },
      },
      rig.outerParent,
    );
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { foo: "bar" },
      },
      rig.outerParent,
    );
    expect(rig.innerMessages).toEqual([]);

    // Inner edge messages before mounted
    rig.controller.handleMessage({ jsonrpc: "2.0", id: {} }, rig.innerWindow);
    rig.controller.handleMessage(
      { jsonrpc: "2.0", id: "unknown-td" },
      rig.innerWindow,
    );
    rig.controller.handleMessage({ jsonrpc: "2.0" }, rig.innerWindow);
    rig.controller.handleMessage(
      { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      rig.innerWindow,
    );
    rig.controller.handleMessage(
      { jsonrpc: "2.0", id: {}, method: "ui/initialize" },
      rig.innerWindow,
    );
    // tools/call when no session bound -> -32000 error
    rig.controller.handleMessage(
      { jsonrpc: "2.0", id: "no-sess", method: "tools/call", params: {} },
      rig.innerWindow,
    );
    expect(rig.innerMessages.at(-1)).toMatchObject({
      id: "no-sess",
      error: { code: -32000 },
    });

    // Unknown method from inner -> -32601
    rig.controller.handleMessage(
      { jsonrpc: "2.0", id: "unk", method: "ui/nope" },
      rig.innerWindow,
    );
    expect(rig.innerMessages.at(-1)).toMatchObject({
      id: "unk",
      error: { code: -32601 },
    });

    // Mount a session
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          structuredContent: { sessionId: "s-live" },
        },
      },
      rig.outerParent,
    );
    const fetchReq = rig.outerMessages.at(-1)!;
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: fetchReq.id,
        result: {
          structuredContent: { html: "<html>live</html>", viewUri: "ui://v" },
        },
      },
      rig.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.controller.getState().mounted).toBe(true);

    // Inner initialized clears mount timer and hides fallback
    rig.controller.handleMessage(
      { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      rig.innerWindow,
    );
    expect(rig.fallbacks.at(-1)?.visible).toBe(false);

    // Forward notifications when mounted
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { a: 1 },
      },
      rig.outerParent,
    );
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { ok: true },
      },
      rig.outerParent,
    );
    // Same-session tool-result forwards without remounting
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-live",
        },
      },
      rig.outerParent,
    );
    expect(rig.srcdocs).toHaveLength(1);

    // Inner tools/call with non-string name and non-record arguments -> outer error with data
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "tc-err",
        method: "tools/call",
        params: { name: 123, arguments: "bad" },
      },
      rig.innerWindow,
    );
    const tcOuter = rig.outerMessages.at(-1)!;
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: tcOuter.id,
        error: { code: -32010, message: "boom", data: { detail: 1 } },
      },
      rig.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.innerMessages.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "tc-err",
      error: { code: -32010, message: "boom", data: { detail: 1 } },
    });

    // Inner ui/message -> outer error without data (ShellRpcError.toRpcError without data)
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "msg-err",
        method: "ui/message",
        params: { content: "hi" },
      },
      rig.innerWindow,
    );
    const msgOuter = rig.outerMessages.at(-1)!;
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: msgOuter.id,
        error: { code: -32020, message: "denied" },
      },
      rig.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.innerMessages.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "msg-err",
      error: { code: -32020, message: "denied" },
    });

    // Trigger ui/resource-teardown while mounted and let inner teardown time out
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "td-1",
        method: "ui/resource-teardown",
        params: {},
      },
      rig.outerParent,
    );
    vi.advanceTimersByTime(50);
    expect(rig.outerMessages.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "td-1",
      result: {},
    });

    // Second rig: teardown when innerWindow is null (immediate dispose) & postToInner returning false
    const rig2 = createShellRig({ teardownTimeoutMs: 40 });
    rig2.setInnerWindowPresent(false);
    rig2.controller.handleMessage(
      { jsonrpc: "2.0", id: "td-2", method: "ui/resource-teardown" },
      rig2.outerParent,
    );
    expect(rig2.outerMessages.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "td-2",
      result: {},
    });

    // Third rig: teardown where inner replies before timeout, plus dispose with pending teardown
    const rig3 = createShellRig({ teardownTimeoutMs: 100 });
    rig3.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "s-td3",
        },
      },
      rig3.outerParent,
    );
    const f3 = rig3.outerMessages.at(-1)!;
    rig3.controller.handleMessage(
      { jsonrpc: "2.0", id: f3.id, result: { html: "<html>3</html>" } },
      rig3.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();
    rig3.controller.handleMessage(
      { jsonrpc: "2.0", id: "td-3", method: "ui/resource-teardown" },
      rig3.outerParent,
    );
    rig3.controller.dispose();
    // No outer reply after manual dispose cleared pendingInnerTeardowns
    expect(
      rig3.outerMessages.find((m) => m.id === "td-3" && m.result !== undefined),
    ).toBeUndefined();
  });

  it("covers resources/read, raw tool results, and outer capability guards for update-model-context, message, and open-link", async () => {
    const rig = createShellRig({ teardownTimeoutMs: 50 });

    // Start with explicit empty capabilities so updateModelContext/message/openLinks are disallowed
    const startPromise = rig.controller.start();
    const initReq = rig.outerMessages.at(-1)!;
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: initReq.id,
        result: {
          hostCapabilities: {},
          hostContext: { theme: "light" },
        },
      },
      rig.outerParent,
    );
    await startPromise;

    // resources/read before mounted -> -32000
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "rr-unmounted",
        method: "resources/read",
        params: { uri: "ui://app/a" },
      },
      rig.innerWindow,
    );
    expect(rig.innerMessages.at(-1)).toMatchObject({
      id: "rr-unmounted",
      error: { code: -32000 },
    });

    // Disallowed outer capabilities -> -32601
    for (const [id, method] of [
      ["cap-umc", "ui/update-model-context"],
      ["cap-msg", "ui/message"],
      ["cap-link", "ui/open-link"],
    ] as const) {
      rig.controller.handleMessage(
        { jsonrpc: "2.0", id, method, params: {} },
        rig.innerWindow,
      );
      expect(rig.innerMessages.at(-1)).toMatchObject({
        id,
        error: { code: -32601 },
      });
    }

    // Mount session s-rr
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          structuredContent: { sessionId: "s-rr" },
        },
      },
      rig.outerParent,
    );
    const fetchReq = rig.outerMessages.at(-1)!;
    rig.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: fetchReq.id,
        result: { structuredContent: { html: "<html>rr</html>" } },
      },
      rig.outerParent,
    );
    await Promise.resolve();
    await Promise.resolve();

    // Business fields are not routing or unwrapping contracts.
    for (const params of [
      {
        structuredContent: {
          result: { content: [{ type: "text", text: "inner" }] },
        },
      },
      {
        content: [{ type: "text", text: "outer" }],
        structuredContent: { result: { value: 1 }, isError: true },
        _meta: { trace: "t1" },
      },
      {
        structuredContent: {
          result: [{ type: "text", text: "arr" }],
          isError: true,
        },
      },
      { sessionId: "s-rr", tool: "ping", result: { ok: true } },
      {
        sessionId: "s-rr",
        tool: "ping",
        result: [{ type: "text", text: "a" }],
      },
    ]) {
      rig.controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params,
        },
        rig.outerParent,
      );
    }

    // resources/read: isError with structuredContent.error.message, isError fallback, unwrapped contents+_meta, raw passthrough, and outer RPC rejection
    const runRead = async (
      id: string,
      uri: unknown,
      reply: { result?: unknown; error?: { code: number; message: string } },
    ) => {
      rig.controller.handleMessage(
        { jsonrpc: "2.0", id, method: "resources/read", params: { uri } },
        rig.innerWindow,
      );
      const outer = rig.outerMessages.at(-1)!;
      rig.controller.handleMessage(
        { jsonrpc: "2.0", id: outer.id, ...reply },
        rig.outerParent,
      );
      await Promise.resolve();
      await Promise.resolve();
      return rig.innerMessages.at(-1);
    };

    expect(
      await runRead("rr-err-struct", "ui://a", {
        result: {
          isError: true,
          structuredContent: { error: { message: "bad resource" } },
        },
      }),
    ).toMatchObject({
      id: "rr-err-struct",
      error: { code: -32002, message: "bad resource" },
    });

    expect(
      await runRead("rr-err-fallback", 42, {
        result: { isError: true },
      }),
    ).toMatchObject({
      id: "rr-err-fallback",
      error: { code: -32002 },
    });

    expect(
      await runRead("rr-unwrapped", "ui://b", {
        result: {
          structuredContent: {
            contents: [{ uri: "ui://b", text: "ok" }],
            _meta: { v: 1 },
          },
        },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: "rr-unwrapped",
      result: {
        contents: [{ uri: "ui://b", text: "ok" }],
        _meta: { v: 1 },
      },
    });

    expect(
      await runRead("rr-raw", "ui://c", {
        result: { custom: true },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: "rr-raw",
      result: { custom: true },
    });

    expect(
      await runRead("rr-reject", "ui://d", {
        error: { code: -32050, message: "upstream failed" },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: "rr-reject",
      error: { code: -32050, message: "upstream failed" },
    });

    // Allowed capabilities on second rig: ui/update-model-context and ui/open-link success & error paths
    const rigAllowed = createShellRig({ teardownTimeoutMs: 50 });
    const start2 = rigAllowed.controller.start();
    const init2 = rigAllowed.outerMessages.at(-1)!;
    rigAllowed.controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: init2.id,
        result: {
          hostCapabilities: {
            updateModelContext: {},
            message: {},
            openLinks: {},
          },
        },
      },
      rigAllowed.outerParent,
    );
    await start2;

    for (const [id, method, reply] of [
      ["umc-ok", "ui/update-model-context", { result: { ok: true } }],
      [
        "umc-err",
        "ui/update-model-context",
        { error: { code: -32030, message: "umc fail" } },
      ],
      ["link-ok", "ui/open-link", { result: { opened: true } }],
      [
        "link-err",
        "ui/open-link",
        { error: { code: -32031, message: "link fail" } },
      ],
    ] as const) {
      rigAllowed.controller.handleMessage(
        { jsonrpc: "2.0", id, method, params: {} },
        rigAllowed.innerWindow,
      );
      const outer = rigAllowed.outerMessages.at(-1)!;
      rigAllowed.controller.handleMessage(
        { jsonrpc: "2.0", id: outer.id, ...reply },
        rigAllowed.outerParent,
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(rigAllowed.innerMessages.at(-1)).toMatchObject({ id, ...reply });
    }
  });
});

describe("daemon-mcp dispatchTool branch coverage", { tags: ["unit"] }, () => {
  it("dispatches all tool families with optional arguments omitted and present, and handles non-array fallback fields", async () => {
    const { backend } = createStubBackend();
    const server = new DaemonMcpServer({ backend });

    // 1. Swarms (with and without swarm param)
    for (const tool of [
      "swarm_status",
      "swarm_members",
      "swarm_meta",
      "swarm_sync",
    ] as const) {
      expect((await server.dispatchTool(tool, {})).isError).toBeFalsy();
      expect(
        (await server.dispatchTool(tool, { swarm: "local" })).isError,
      ).toBeFalsy();
    }
    expect((await server.dispatchTool("swarm_list", {})).isError).toBeFalsy();

    // 2. File System
    expect((await server.dispatchTool("fs_ls", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("fs_ls", { swarm: "local", path: "/sub" }))
        .isError,
    ).toBeFalsy();
    expect((await server.dispatchTool("fs_stat", {})).isError).toBeFalsy();
    expect(
      (
        await server.dispatchTool("fs_stat", {
          target: "ipab://local/a",
          swarm: "local",
          path: "/a",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("bundle_inspect", { target: "bafya" }))
        .isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("bundle_inspect", {
          target: "bafya",
          filePath: "README.md",
          maxBytes: 100,
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("fs_set", {
          target: "ipab://local/a",
          cid: "bafya",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("fs_set", {
          target: "ipab://local/a",
          cid: "bafya",
          expectedCid: "bafyold",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("fs_rm", { target: "ipab://local/a" }))
        .isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("fs_rm", {
          target: "ipab://local/a",
          expectedCid: "bafya",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("fs_search", { query: "hello" })).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("fs_search", {
          query: "hello",
          swarm: "local",
          limit: 5,
        })
      ).isError,
    ).toBeFalsy();
    await expect(
      server.dispatchTool("fs_pin", { action: "list" }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
    expect((await server.dispatchTool("history_list", {})).isError).toBeFalsy();
    expect(
      (
        await server.dispatchTool("history_list", {
          limit: 10,
          target: "bafya",
          status: "ok",
        })
      ).isError,
    ).toBeFalsy();

    // 3. Sessions
    expect(
      (
        await server.dispatchTool(
          "session_open",
          {
            target: "ipab://local/doc",
            swarm: "local",
            app: "bafyapp",
            refresh: true,
            openBrowser: false,
          },
          "vp-1",
        )
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool(
          "session_exec",
          {
            app: "bafyapp",
            swarm: "local",
            argv: ["--flag", "1"],
            refresh: true,
            openBrowser: false,
          },
          "vp-1",
        )
      ).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("session_exec", { app: "bafyapp" })).isError,
    ).toBeFalsy();
    expect((await server.dispatchTool("session_list", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("session_list", { includeCrashed: false }))
        .isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("session_inspect", { sessionId: "s1" }))
        .isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool(
          "session_call",
          { sessionId: "s1", tool: "edit", arguments: { a: 1 } },
          "vp-1",
        )
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("session_view", {
          sessionId: "s1",
          viewUri: "ui://app/v2",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("session_close", {
          sessionId: "s1",
          publishTarget: "ipab://local/doc",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("session_ui_fetch", {
          sessionId: "s1",
          viewUri: "ui://app/v2",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool(
          "session_ui_call",
          { sessionId: "s1", tool: "edit", arguments: { x: 1 } },
          "vp-1",
        )
      ).isError,
    ).toBeFalsy();

    // 4. Profile & Config & Daemon status
    expect((await server.dispatchTool("profile_get", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("profile_update", {})).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("profile_update", {
          name: "Bob",
          description: "hi",
        })
      ).isError,
    ).toBeFalsy();
    expect((await server.dispatchTool("config_get", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("config_get", { key: "defaultSwarm" }))
        .isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("daemon_status", {})).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("session_retention_set", {
          sessionId: "s1",
          reason: "background sync",
          ttlSeconds: 300,
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("session_retention_set", {
          sessionId: "s1",
          reason: null,
        })
      ).isError,
    ).toBeFalsy();

    // 5. Apps & Bindings
    expect((await server.dispatchTool("app_list", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("app_list", { swarm: "local" })).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("binding_resolve", {})).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("binding_resolve", {
          target: "bafya",
          schemaCid: "bafys",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("binding_set", {
          schemaCid: "bafys",
          appRef: "bafya",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("binding_rm", {
          schemaCid: "bafys",
        })
      ).isError,
    ).toBeFalsy();

    // 6. Templates
    expect(
      (await server.dispatchTool("template_list", {})).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("template_list", { swarm: "local" })).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("template_inspect", { template: "t1" }))
        .isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("template_inspect", {
          template: "t1",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("template_set", {
          name: "t1",
          cid: "bafyt1",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("template_rm", {
          name: "t1",
        })
      ).isError,
    ).toBeFalsy();

    // 7. Skills
    expect((await server.dispatchTool("skill_list", {})).isError).toBeFalsy();
    expect(
      (
        await server.dispatchTool("skill_list", {
          swarm: "local",
          schemaCid: "bafys",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await server.dispatchTool("skill_get", { skill: "sk1" })).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("skill_get", {
          skill: "sk1",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("skill_set", {
          name: "sk1",
          cid: "bafysk1",
          schemaCid: "bafys",
          swarm: "local",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await server.dispatchTool("skill_rm", {
          name: "sk1",
        })
      ).isError,
    ).toBeFalsy();
    expect((await server.dispatchTool("skill_sync", {})).isError).toBeFalsy();
    expect(
      (await server.dispatchTool("skill_sync", { swarm: "local" })).isError,
    ).toBeFalsy();
  });

  it("covers fallback summary branches when arrays/fields are missing or downstream returns errors", async () => {
    const emptyStub = createStubBackend({
      sessionRegistry: {
        openSession: vi.fn(() =>
          Promise.resolve({
            session: {
              sessionId: "s-ro",
              mode: "open",
              status: "active",
              origin: "mcp",
              target: "t",
              bundleCid: "b",
              appCid: "a",
              readOnly: true,
              webUrl: null,
              viewUri: null,
            },
            tools: [],
          }),
        ),
        execSession: vi.fn(() =>
          Promise.resolve({
            session: {
              sessionId: "s-ex",
              mode: "exec",
              status: "active",
              origin: "mcp",
              appCid: null,
              readOnly: true,
              webUrl: null,
              viewUri: null,
            },
            tools: [],
          }),
        ),
        listSessions: vi.fn(() => []),
        callTool: vi.fn(() =>
          Promise.resolve({
            result: {
              content: [],
              isError: true,
            },
          }),
        ),
        closeSession: vi.fn(() =>
          Promise.resolve({
            sessionId: "s-ro",
            status: "finished",
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: null,
              appCode: null,
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
          }),
        ),
        requestGracefulShutdown: vi.fn((sessionId: string) =>
          Promise.resolve({
            sessionId,
            status: "finished",
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: null,
              appCode: null,
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
          }),
        ),
      },
      backend: {
        swarmList: () =>
          Promise.resolve({ swarms: "not-array", defaultSwarm: 42 }),
        swarmMembers: () => Promise.resolve({ swarm: "s", members: null }),
        fsLs: () => Promise.resolve({ swarm: "s", entries: null }),
        fsSearch: () => Promise.resolve({ items: null }),
        historyList: () => Promise.resolve({ runs: null }),
        configGet: () => Promise.resolve({ items: null }),
        appList: () => Promise.resolve({ apps: null }),
        templateList: () => Promise.resolve({ templates: null }),
        skillList: () => Promise.resolve({ skills: null }),
        skillSync: () => Promise.resolve({ synced: null }),
      },
    });

    const server = new DaemonMcpServer({ backend: emptyStub.backend });

    const opened = await server.dispatchTool("session_open", { target: "t" });
    expect((opened.content[0] as { text: string }).text).toContain("read-only");
    expect((opened.content[0] as { text: string }).text).toContain("(none)");

    const execed = await server.dispatchTool("session_exec", { app: "my-app" });
    expect((execed.content[0] as { text: string }).text).toContain("my-app");
    expect((execed.content[0] as { text: string }).text).toContain("(none)");

    const listed = await server.dispatchTool("session_list", {});
    expect((listed.content[0] as { text: string }).text).toContain(
      "No matching sessions",
    );

    await expect(
      server.dispatchTool("session_call", {
        sessionId: "s-ro",
        tool: "fail",
        arguments: "not-a-record",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const called = await server.dispatchTool("session_call", {
      sessionId: "s-ro",
      tool: "fail",
    });
    expect(called.isError).toBe(true);
    expect(called).toEqual({
      content: [],
      isError: true,
      _meta: {
        "io.ipab/session-call": { version: 1, sessionId: "s-ro", tool: "fail" },
      },
    });

    await expect(
      server.dispatchTool("session_ui_call", {
        sessionId: "s-ro",
        tool: "fail",
        arguments: "not-a-record",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const uiCalled = await server.dispatchTool("session_ui_call", {
      sessionId: "s-ro",
      tool: "fail",
    });
    expect(uiCalled.isError).toBe(true);

    const closed = await server.dispatchTool("session_close", {
      sessionId: "s-ro",
    });
    expect((closed.content[0] as { text: string }).text).toBe(
      "Closed session s-ro.",
    );

    vi.spyOn(
      emptyStub.backend.sessionRegistry,
      "requestGracefulShutdown",
    ).mockResolvedValueOnce({
      sessionId: "s-exec-empty",
      status: "finished",
      saved: false,
      outputCid: EMPTY_UNIXFS_DIRECTORY_CID,
      negotiation: {
        outcome: "exited_gracefully",
        decision: "accepted",
        appReason: null,
        appCode: null,
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: 0,
        signal: null,
      },
    });
    const closedEmptyExec = await server.dispatchTool("session_close", {
      sessionId: "s-exec-empty",
    });
    expect((closedEmptyExec.content[0] as { text: string }).text).toBe(
      "Closed session s-exec-empty.",
    );
    expect(closedEmptyExec.structuredContent).toMatchObject({
      sessionId: "s-exec-empty",
      outputCid: EMPTY_UNIXFS_DIRECTORY_CID,
    });

    vi.spyOn(
      emptyStub.backend.sessionRegistry,
      "requestGracefulShutdown",
    ).mockResolvedValueOnce({
      sessionId: "s-exec-out",
      status: "finished",
      saved: false,
      outputCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      negotiation: {
        outcome: "exited_gracefully",
        decision: "accepted",
        appReason: null,
        appCode: null,
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: 0,
        signal: null,
      },
    });
    const closedWithOutput = await server.dispatchTool("session_close", {
      sessionId: "s-exec-out",
    });
    expect((closedWithOutput.content[0] as { text: string }).text).toBe(
      "Closed session s-exec-out (outputCid=bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi).",
    );

    // Non-array fallbacks & displayVal(number)
    const sl = await server.dispatchTool("swarm_list", {});
    expect((sl.content[0] as { text: string }).text).toContain("Default: 42");
    await server.dispatchTool("swarm_members", {});
    await server.dispatchTool("fs_ls", {});
    await server.dispatchTool("fs_search", { query: "q" });
    await server.dispatchTool("history_list", {});
    await server.dispatchTool("config_get", {});
    await server.dispatchTool("app_list", {});
    await server.dispatchTool("template_list", {});
    await server.dispatchTool("skill_list", {});
    await server.dispatchTool("skill_sync", {});
  });

  it.each([
    {
      outcome: "rejected" as const,
      message:
        "Session s-no-diagnostics rejected graceful shutdown: Application declined to close. (session remains running; use session_kill to force terminate).",
    },
    {
      outcome: "timed_out" as const,
      message:
        "Session s-no-diagnostics timed out during graceful shutdown (unknown); host did not force kill. Retry or call session_kill to force terminate.",
    },
  ])(
    "keeps $outcome shutdown errors actionable when optional diagnostic metadata is absent",
    async ({ outcome, message }) => {
      const { backend } = createStubBackend();
      const negotiation = {
        outcome,
        decision:
          outcome === "rejected"
            ? ("rejected" as const)
            : ("no_response" as const),
        appReason: null,
        appCode: null,
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: null,
        signal: null,
      };
      const shutdown = vi
        .spyOn(backend.sessionRegistry, "requestGracefulShutdown")
        .mockResolvedValueOnce({
          sessionId: "s-no-diagnostics",
          status: "active",
          saved: false,
          outputCid: null,
          negotiation,
        });
      const server = new DaemonMcpServer({ backend });
      const result = await server.dispatchTool("session_close", {
        sessionId: "s-no-diagnostics",
      });
      expect(shutdown).toHaveBeenCalledExactlyOnceWith("s-no-diagnostics", {
        reason: "user_close",
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text: message,
        },
      ]);
      expect(result.structuredContent).toMatchObject({
        sessionId: "s-no-diagnostics",
        status: "active",
        outcome,
        canForceKill: true,
        negotiation,
      });
    },
  );

  it("validates arguments and rejects invalid enum/type values and unknown tools", async () => {
    const { backend } = createStubBackend();
    const server = new DaemonMcpServer({ backend });

    await expect(
      server.dispatchTool("bundle_inspect", {}),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(
      server.dispatchTool("bundle_inspect", { target: "   " }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("fs_ls", { swarm: 123 }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_list", { includeCrashed: "yes" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("history_list", { limit: Number.NaN }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_exec", { app: "a", argv: "not-array" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_exec", { app: "a", argv: [123] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("fs_pin", { action: "invalid" }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
    await expect(
      server.dispatchTool("binding_set", { schemaCid: "s" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("template_set", { name: "t" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("skill_set", { name: "k" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_retention_set", { sessionId: "s1" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_retention_set", {
        sessionId: "s1",
        reason: 123,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      server.dispatchTool("session_retention_set", {
        sessionId: "s1",
        reason: "ok",
        ttlSeconds: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(server.dispatchTool("no_such_tool", {})).rejects.toMatchObject(
      { code: "TOOL_NOT_FOUND" },
    );

    // Cover session_retention_set release when released=false & daemon_status without getPressureSnapshot
    const noPressureStub = createStubBackend({
      sessionRegistry: {
        getPressureSnapshot: undefined,
        releaseSessionRetention: vi.fn((sessionId: string) => ({
          sessionId,
          released: false,
          lifecycleTier: null,
        })),
      },
    });
    const noPressureServer = new DaemonMcpServer({
      backend: noPressureStub.backend,
    });
    const releaseNone = await noPressureServer.dispatchTool(
      "session_retention_set",
      { sessionId: "s1", reason: null },
    );
    expect(releaseNone.isError).toBeFalsy();
    expect((releaseNone.content[0] as { text: string }).text).toContain(
      "had no active background retention",
    );
    const statusNoPressure = await noPressureServer.dispatchTool(
      "daemon_status",
      {},
    );
    expect(statusNoPressure.isError).toBeFalsy();
    expect(statusNoPressure.structuredContent).not.toHaveProperty(
      "memoryPressure",
    );
  });
});

describe(
  "daemon-mcp HTTP transport and error normalization",
  { tags: ["unit"] },
  () => {
    it("handles HTTP errors (405, 404, 400, 413), initialize lifecycle, resources/read, error normalization, DELETE, and close()", async () => {
      let nextSwarmError: unknown = null;
      const { backend, disconnectedViewports } = createStubBackend({
        backend: {
          swarmList: () => {
            if (nextSwarmError !== null) {
              const err = nextSwarmError;
              nextSwarmError = null;
              return Promise.resolve().then(() => {
                // eslint-disable-next-line @typescript-eslint/only-throw-error
                throw err;
              });
            }
            return Promise.resolve({ swarms: [], defaultSwarm: "local" });
          },
        },
      });
      const mcpServer = new DaemonMcpServer({
        backend,
        maxBodyBytes: 512,
        enableJsonResponse: true,
      });
      expect(mcpServer.hasActiveViewports()).toBe(false);
      expect(mcpServer.activeViewportCount()).toBe(0);

      const { baseUrl } = await startHttpServer(mcpServer);

      // 1. 405 Method Not Allowed
      const putRes = await fetch(baseUrl, { method: "PUT" });
      expect(putRes.status).toBe(405);

      // 2. 400 missing Mcp-Session-Id on GET
      const getNoSession = await fetch(baseUrl, { method: "GET" });
      expect(getNoSession.status).toBe(400);

      // 3. 404 unknown Mcp-Session-Id
      const unknownSid = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "does-not-exist",
        },
        body: "{}",
      });
      expect(unknownSid.status).toBe(404);

      // 4. 400 invalid JSON without session id
      const badJson = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      });
      expect(badJson.status).toBe(400);

      // 5. 413 payload too large without session id
      const tooBig = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(600),
      });
      expect(tooBig.status).toBe(413);

      // 6. 400 empty body & non-initialize JSON without session id
      const emptyBody = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      });
      expect(emptyBody.status).toBe(400);

      const nonInit = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(nonInit.status).toBe(400);

      // 7. Valid initialize
      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get("mcp-session-id");
      expect(sid).toBeTruthy();
      expect(mcpServer.hasActiveViewports()).toBe(true);
      expect(mcpServer.activeViewportCount()).toBe(1);

      const rpc = async (body: unknown) => {
        const res = await fetch(baseUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sid!,
          },
          body: JSON.stringify(body),
        });
        return {
          status: res.status,
          json: (await res.json()) as Record<string, unknown>,
        };
      };

      // 8. Valid session + invalid JSON (400) and too large body (413)
      const sessBadJson = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": sid!,
        },
        body: "{oops",
      });
      expect(sessBadJson.status).toBe(400);

      const sessTooBig = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": sid!,
        },
        body: "y".repeat(600),
      });
      expect(sessTooBig.status).toBe(413);

      // 9. resources/read valid URI and invalid URI
      const readOk = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: SESSION_HOST_URI },
      });
      expect(readOk.status).toBe(200);
      expect(
        (readOk.json.result as { contents: Array<{ uri: string }> }).contents[0]
          ?.uri,
      ).toBe(SESSION_HOST_URI);

      const readBad = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://ipab/unknown" },
      });
      expect(readBad.json.error).toBeDefined();

      // 10. tools/call with missing arguments + error normalization variants
      const callNoArgs = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "swarm_list" },
      });
      expect(
        (callNoArgs.json.result as { isError?: boolean }).isError,
      ).toBeFalsy();

      const errorCases: Array<{
        readonly err: unknown;
        readonly code: string;
      }> = [
        {
          err: new SessionRegistryError("SESSION_NOT_FOUND", "missing"),
          code: "SESSION_NOT_FOUND",
        },
        {
          err: new HostError("cas", 2, "CAS_CONFLICT", "daemon"),
          code: "PATH_CONFLICT",
        },
        {
          err: new HostError("syn", 2, "SYNTAX", "daemon"),
          code: "VALIDATION_ERROR",
        },
        {
          err: new HostError("other", 2, "CUSTOM_HOST", "daemon"),
          code: "CUSTOM_HOST",
        },
        { err: new Error("plain error"), code: "INTERNAL_ERROR" },
        { err: "string-throw", code: "INTERNAL_ERROR" },
      ];

      for (let i = 0; i < errorCases.length; i++) {
        const tc = errorCases[i]!;
        nextSwarmError = tc.err;
        const res = await rpc({
          jsonrpc: "2.0",
          id: 10 + i,
          method: "tools/call",
          params: { name: "swarm_list", arguments: {} },
        });
        const result = res.json.result as {
          isError?: boolean;
          structuredContent?: { code?: string };
        };
        expect(result.isError).toBe(true);
        expect(result.structuredContent?.code).toBe(tc.code);
      }

      // 11. DELETE closes viewport and notifies registry
      const delRes = await fetch(baseUrl, {
        method: "DELETE",
        headers: { "mcp-session-id": sid! },
      });
      expect(delRes.status).toBe(200);
      expect(mcpServer.hasActiveViewports()).toBe(false);
      expect(disconnectedViewports).toContain(sid);

      // 12. Open a second session and verify mcpServer.close() cleans it up
      const initRes2 = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "initialize",
          params: {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "test-2", version: "1.0.0" },
          },
        }),
      });
      expect(initRes2.status).toBe(200);
      expect(mcpServer.activeViewportCount()).toBe(1);
      await mcpServer.close();
      expect(mcpServer.activeViewportCount()).toBe(0);
    });

    it("covers session_ui_wait, session_list status filters, session_kill already-terminated, swarm_join/connect/profile optional params, and HostError details", async () => {
      const { backend } = createStubBackend({
        sessionRegistry: {
          openSession: vi.fn(() =>
            Promise.resolve({
              reused: true,
              session: {
                sessionId: "s-reused",
                mode: "open",
                status: "active",
                origin: "mcp",
                target: "ipab://local/doc",
                bundleCid: "bafyb",
                appCid: "bafya",
                readOnly: false,
                webUrl: "http://127.0.0.1:9/",
                viewUri: "ui://app/v",
              },
              tools: [],
            }),
          ),
          listSessions: vi.fn(() => []),
          killSession: vi.fn(() =>
            Promise.resolve({
              sessionId: "s-dead",
              status: "finished",
              pid: null,
              killed: false,
              reason: null,
            }),
          ),
          waitForSessionEvent: vi.fn((sessionId: string, afterSeq: number) =>
            Promise.resolve({
              changed: afterSeq === 0,
              event: {
                sessionId,
                eventSeq: afterSeq + 1,
                status: "active",
                revision: 1,
                targetBaseCid: null,
                saved: false,
                outputCid: null,
                error: null,
              },
            }),
          ),
          readSessionResource: vi.fn(() =>
            Promise.resolve({
              contents: [{ uri: "ui://a/r", text: "ok" }],
              _meta: { origin: "stub" },
            }),
          ),
        },
        backend: {
          swarmJoin: vi.fn(() => Promise.resolve({ ok: true })),
          swarmConnect: vi.fn(() => Promise.resolve({ ok: true })),
          swarmProfileUpdate: vi.fn(() => Promise.resolve({ ok: true })),
          sessionInspectUnified: vi.fn(() =>
            Promise.resolve({
              session: {
                sessionId: "s-u",
                mode: "open",
                status: "finished",
                appCid: "bafya",
              },
              tools: [],
              views: [],
              run: { id: "r1", status: "succeeded" },
            }),
          ),
        },
      });

      const server = new DaemonMcpServer({ backend });

      // session_open with newSession: true and reused: true summary
      const opened = await server.dispatchTool("session_open", {
        target: "ipab://local/doc",
        newSession: true,
      });
      expect((opened.content[0] as { text: string }).text).toContain(
        "(reused)",
      );

      // session_list invalid status -> VALIDATION_ERROR; valid status matching 0 -> "No matching sessions."
      await expect(
        server.dispatchTool("session_list", { status: "bogus" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      const listed = await server.dispatchTool("session_list", {
        status: "active",
      });
      expect((listed.content[0] as { text: string }).text).toContain(
        "No matching sessions.",
      );

      // session_inspect with detail.run present
      const insp = await server.dispatchTool("session_inspect", {
        sessionId: "s-u",
      });
      expect(insp.isError).toBeFalsy();

      // session_kill already terminated
      const killed = await server.dispatchTool("session_kill", {
        sessionId: "s-dead",
      });
      expect((killed.content[0] as { text: string }).text).toContain(
        "already terminated",
      );

      // session_ui_wait with default & explicit afterSeq / timeoutMs
      const w1 = await server.dispatchTool("session_ui_wait", {
        sessionId: "s-reused",
      });
      expect((w1.content[0] as { text: string }).text).toContain("updated");
      const w2 = await server.dispatchTool("session_ui_wait", {
        sessionId: "s-reused",
        afterSeq: 5,
        timeoutMs: 100,
      });
      expect((w2.content[0] as { text: string }).text).toContain(
        "status=active",
      );

      // session_ui_read_resource with _meta
      const rr = await server.dispatchTool("session_ui_read_resource", {
        sessionId: "s-reused",
        uri: "ui://a/r",
      });
      expect(rr._meta).toEqual({ origin: "stub" });

      // swarm_join / swarm_connect / swarm_profile_update with all optional fields omitted AND present
      expect(
        (
          await server.dispatchTool("swarm_join", {
            url: "http://127.0.0.1:8787",
            owner: "A".repeat(43),
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await server.dispatchTool("swarm_join", {
            url: "http://127.0.0.1:8787",
            owner: "A".repeat(43),
            name: "Alice",
            note: "hello",
            joinCode: "CODE1",
            alias: "h1",
            swarmId: "sw-1",
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await server.dispatchTool("swarm_connect", {
            url: "http://127.0.0.1:8787",
            owner: "A".repeat(43),
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await server.dispatchTool("swarm_connect", {
            url: "http://127.0.0.1:8787",
            owner: "A".repeat(43),
            alias: "h2",
            swarmId: "sw-2",
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await server.dispatchTool("swarm_profile_update", {
            swarm: "h1",
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await server.dispatchTool("swarm_profile_update", {
            swarm: "h1",
            name: "Alice",
            description: "Engineer",
          })
        ).isError,
      ).toBeFalsy();

      // HostError with details (L1259) and trailing CLI help text stripping
      const { backend: errDetailsBackend } = createStubBackend({
        backend: {
          swarmList: () =>
            Promise.reject(
              new HostError(
                "with details Run ipab --help.",
                1,
                "CONFLICT",
                "hub",
                {
                  field: "x",
                },
              ),
            ),
          fsLs: () =>
            Promise.resolve({ swarm: "local", path: "", entries: [] }),
        },
      });
      const errDetailsServer = new DaemonMcpServer({
        backend: errDetailsBackend,
        enableJsonResponse: true,
      });
      const rootLsEmpty = await errDetailsServer.dispatchTool("fs_ls", {});
      expect((rootLsEmpty.content[0] as { text?: string }).text).toContain(
        "at / in local",
      );
      expect((rootLsEmpty.content[0] as { text?: string }).text).not.toContain(
        "at  in",
      );
      await expect(
        errDetailsServer.dispatchTool("swarm_list", {}),
      ).rejects.toThrow("with details");
      const { baseUrl: errBaseUrl } = await startHttpServer(errDetailsServer);
      const errInit = await fetch(errBaseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 300,
          method: "initialize",
          params: {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "err-details", version: "1.0.0" },
          },
        }),
      });
      const errSid = errInit.headers.get("mcp-session-id")!;
      const errCall = await fetch(errBaseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": errSid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 301,
          method: "tools/call",
          params: { name: "swarm_list", arguments: {} },
        }),
      });
      expect(errCall.status).toBe(200);
      const errCallText = await errCall.text();
      expect(errCallText).toContain("with details");
      expect(errCallText).not.toContain("Run ipab --help.");
      await errDetailsServer.close();

      // HTTP batch array initialize (L1290 Array.isArray(body))
      const mcpHttp = new DaemonMcpServer({
        backend,
        enableJsonResponse: true,
      });
      const { baseUrl } = await startHttpServer(mcpHttp);
      const batchRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 200,
            method: "initialize",
            params: {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: "batch", version: "1.0.0" },
            },
          },
        ]),
      });
      expect([200, 400]).toContain(batchRes.status);
      await mcpHttp.close();
    });

    it("reaps idle MCP viewports after TTL, disconnects them, and enforces maxViewports capacity", async () => {
      const { backend, disconnectedViewports } = createStubBackend();
      const mcpServer = new DaemonMcpServer({
        backend,
        enableJsonResponse: true,
        viewportIdleTimeoutMs: 60,
        viewportSweepIntervalMs: 25,
        maxViewports: 2,
      });
      const { baseUrl } = await startHttpServer(mcpServer);

      const initClient = (id: number) =>
        fetch(baseUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "initialize",
            params: {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: `client-${id}`, version: "1.0.0" },
            },
          }),
        });

      const r1 = await initClient(1);
      const r2 = await initClient(2);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      const sid1 = r1.headers.get("mcp-session-id")!;
      const sid2 = r2.headers.get("mcp-session-id")!;
      expect(mcpServer.activeViewportCount()).toBe(2);

      // Third client is rejected with 429 while both viewports are fresh.
      const r3 = await initClient(3);
      expect(r3.status).toBe(429);

      // Wait beyond idle TTL so both viewports expire and get reaped.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(mcpServer.hasActiveViewports()).toBe(false);
      expect(mcpServer.activeViewportCount()).toBe(0);
      expect(disconnectedViewports).toContain(sid1);
      expect(disconnectedViewports).toContain(sid2);

      // Expired session ID now returns 404.
      const staleReq = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sid1,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      });
      expect(staleReq.status).toBe(404);

      // New client succeeds once stale slots are reaped.
      const r4 = await initClient(4);
      expect(r4.status).toBe(200);
      expect(mcpServer.activeViewportCount()).toBe(1);
      await mcpServer.close();
    });

    it("forwards AbortSignal from session_ui_wait to registry.waitForSessionEvent (ARCH-037)", async () => {
      const waitForSessionEvent = vi.fn(
        (
          sessionId: string,
          _afterSeq?: number,
          _timeoutMs?: number,
          signal?: AbortSignal,
        ) =>
          Promise.resolve({
            event: {
              sessionId,
              eventSeq: 1,
              status: "active" as const,
              revision: 0,
              targetBaseCid: null,
              saved: false,
              outputCid: null,
              error: null,
              updatedAt: "2026-12-17T00:00:00.000Z",
            },
            changed: Boolean(signal?.aborted),
          }),
      );
      const { backend } = createStubBackend({
        sessionRegistry: { waitForSessionEvent },
      });
      const mcpServer = new DaemonMcpServer({ backend });
      const abortController = new AbortController();
      await mcpServer.dispatchTool(
        "session_ui_wait",
        { sessionId: "s-wait", afterSeq: 0, timeoutMs: 5_000 },
        "vp-1",
        abortController.signal,
      );
      expect(waitForSessionEvent).toHaveBeenCalledExactlyOnceWith(
        "s-wait",
        0,
        5_000,
        abortController.signal,
      );
    });
  },
);
