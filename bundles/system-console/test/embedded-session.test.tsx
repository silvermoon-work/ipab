// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IpabChannel, JsonRpcMessage } from "@ipab/app-sdk";
import {
  createIpabChannelTransport,
  createMcpAppServer,
  IPAB_MCP_CHANNEL_NAME,
  type EmbedDetachRequest,
  type EmbedDetachResult,
  type EmbedEventsRequest,
  type EmbedEventsResponse,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionHandle,
  type EmbedSessionOpenRequest,
  type EmbedSessionSnapshot,
} from "@ipab/mcp-apps-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createConsoleService,
  createSystemConsoleMcpDefinition,
} from "../src/server/app.js";
import type { SystemConsoleHostPort } from "../src/server/host.js";
import { ConsoleApp } from "../src/shared/ConsoleApp.js";
import { EmbeddedSessionFrame } from "../src/shared/EmbeddedSessionFrame.js";
import { FileInspector } from "../src/shared/FileInspector.js";
import {
  ConsoleToolError,
  type ConsoleClientPort,
  type ConsoleEmbedClientPort,
  type ConsoleFsEntry,
  type InitialConsoleBootstrap,
  type RunEntry,
  type SessionDetailResponse,
  type SwarmsResponse,
} from "../src/shared/model.js";
import { createMcpConsoleClient } from "../src/web/mcp-view.js";

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function createPairedChannels(): {
  appChannel: IpabChannel;
  hostChannel: IpabChannel;
} {
  let closed = false;
  const appListeners = new Set<(message: JsonRpcMessage) => void>();
  const hostListeners = new Set<(message: JsonRpcMessage) => void>();
  const appClose = new Set<(reason?: string) => void>();
  const hostClose = new Set<(reason?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const l of [...appClose]) l(reason);
    for (const l of [...hostClose]) l(reason);
  };

  return {
    appChannel: {
      channelId: "ch-embed-test",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return closed;
      },
      send(message) {
        queueMicrotask(() => {
          if (!closed) {
            for (const l of [...hostListeners]) l(message);
          }
        });
        return Promise.resolve();
      },
      onMessage(listener) {
        appListeners.add(listener);
        return () => {
          appListeners.delete(listener);
        };
      },
      onClose(listener) {
        appClose.add(listener);
        return () => {
          appClose.delete(listener);
        };
      },
      close(reason) {
        closeBoth(reason);
        return Promise.resolve();
      },
    },
    hostChannel: {
      channelId: "ch-embed-test",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return closed;
      },
      send(message) {
        queueMicrotask(() => {
          if (!closed) {
            for (const l of [...appListeners]) l(message);
          }
        });
        return Promise.resolve();
      },
      onMessage(listener) {
        hostListeners.add(listener);
        return () => {
          hostListeners.delete(listener);
        };
      },
      onClose(listener) {
        hostClose.add(listener);
        return () => {
          hostClose.delete(listener);
        };
      },
      close(reason) {
        closeBoth(reason);
        return Promise.resolve();
      },
    },
  };
}

function makeMcpHandle(
  overrides: Partial<EmbedMcpAppSessionHandle> = {},
): EmbedMcpAppSessionHandle {
  const childSessionId = overrides.childSessionId ?? "s-open";
  const embedId = overrides.embedId ?? "emb_11111111111111111111111111111111";
  return {
    embedId,
    childSessionId,
    attachMode: overrides.attachMode ?? "attach",
    status: overrides.status ?? "active",
    readOnly: overrides.readOnly ?? false,
    uiKind: "mcp-app",
    viewUri: overrides.viewUri ?? "ui://app/main",
    frameUrl:
      overrides.frameUrl ??
      `http://127.0.0.1:41234/ui/r/bafy_${childSessionId}/index.html`,
    embedShellUrl:
      overrides.embedShellUrl ??
      `http://127.0.0.1:41234/ui/sessions/${childSessionId}/embed?embedToken=tok`,
    webUrl:
      overrides.webUrl ??
      `http://127.0.0.1:41234/ui/sessions/${childSessionId}`,
    prefersBorder: overrides.prefersBorder ?? false,
  };
}

function makeSnapshot(
  overrides: Partial<EmbedSessionSnapshot> = {},
): EmbedSessionSnapshot {
  const sessionId = overrides.sessionId ?? "s-open";
  return {
    sessionId,
    mode: overrides.mode ?? "open",
    status: overrides.status ?? "active",
    target: overrides.target ?? null,
    bundleCid: overrides.bundleCid ?? "bafy_v1",
    appCid: overrides.appCid ?? "bafy_app",
    readOnly: overrides.readOnly ?? false,
    confirmedCid:
      overrides.confirmedCid !== undefined ? overrides.confirmedCid : "bafy_v1",
    dirty: overrides.dirty ?? false,
    pendingDraft: overrides.pendingDraft ?? null,
    webUrl:
      overrides.webUrl ?? `http://127.0.0.1:41234/ui/sessions/${sessionId}`,
    viewUri: overrides.viewUri ?? "ui://app/main",
    preferredViewUri: overrides.preferredViewUri ?? "ui://app/main",
    views: overrides.views ?? [],
    updatedAt: overrides.updatedAt ?? "2026-12-14T01:00:00.000Z",
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
  };
}

function createEventQueue() {
  const queues = new Map<
    string,
    Array<{
      readonly res: EmbedEventsResponse;
    }>
  >();
  const waiters = new Map<
    string,
    Array<{
      readonly resolve: (value: EmbedEventsResponse) => void;
      readonly reject: (reason?: unknown) => void;
    }>
  >();

  return {
    push(embedId: string, res: EmbedEventsResponse) {
      const list = waiters.get(embedId);
      if (list && list.length > 0) {
        const waiter = list.shift()!;
        waiter.resolve(res);
        return;
      }
      const q = queues.get(embedId) ?? [];
      q.push({ res });
      queues.set(embedId, q);
    },
    poll(
      req: EmbedEventsRequest,
      signal?: AbortSignal,
    ): Promise<EmbedEventsResponse> {
      const q = queues.get(req.embedId);
      if (q && q.length > 0) {
        return Promise.resolve(q.shift()!.res);
      }
      return new Promise<EmbedEventsResponse>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const list = waiters.get(req.embedId) ?? [];
        const entry = { resolve, reject };
        list.push(entry);
        waiters.set(req.embedId, list);
        signal?.addEventListener(
          "abort",
          () => {
            const current = waiters.get(req.embedId);
            if (current) {
              const idx = current.indexOf(entry);
              if (idx !== -1) current.splice(idx, 1);
            }
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  };
}

function makeSwarmsResponse(): SwarmsResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-14T01:00:00.000Z",
    observedAt: "2026-12-14T01:00:00.000Z",
    items: [
      {
        identityKey: "local:builtin",
        transport: "local",
        alias: "local",
        displayName: "local",
        disambiguator: "本机空间",
        url: null,
        owner: null,
        swarmId: "local",
        availability: "available",
        reachability: "not-applicable",
        trust: "not-applicable",
        read: "ok",
        write: "ok",
        lastSeq: null,
        lastHeadCid: null,
        observedAt: "2026-12-14T01:00:00.000Z",
        lastSuccessAt: null,
        lastFailureAt: null,
        stale: false,
        errorCode: null,
        errorMessage: null,
      },
    ],
    defaultResolution: {
      status: "resolved",
      source: "config",
      rawValue: "local",
      identityKey: "local:builtin",
      reason: null,
    },
  };
}

function makeBootstrap(
  defaultTab: InitialConsoleBootstrap["config"]["defaultTab"],
): InitialConsoleBootstrap {
  return {
    config: {
      schemaVersion: 1,
      title: "IPAB System Console",
      defaultTab,
    },
    overview: {
      snapshotVersion: 1,
      sampledAt: "2026-12-14T01:00:00.000Z",
      generation: "gen-1",
      callerRunId: "run-self",
      coverage: {
        activeRuns: "current-daemon-only",
        sessions: "session-registry-snapshot",
        history: "local-state-sqlite",
        externalProcesses: "not-enumerated",
      },
      runs: {
        value: {
          activeCount: 2,
          historySampleCount: 0,
          sessionsCount: 3,
          closeOperationsCount: 0,
        },
        source: "test",
        observedAt: "2026-12-14T01:00:00.000Z",
        sampledAt: "2026-12-14T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      connections: {
        value: { total: 1, stale: 0, unhealthy: 0 },
        source: "test",
        observedAt: "2026-12-14T01:00:00.000Z",
        sampledAt: "2026-12-14T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      storage: {
        value: {
          cachedBytes: 1024,
          pinnedBytes: 512,
          protectedBytes: 512,
          reclaimableBytes: null,
          ownersCount: 1,
          complete: true,
        },
        source: "test",
        observedAt: "2026-12-14T01:00:00.000Z",
        sampledAt: "2026-12-14T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      diagnostics: {
        value: {
          totalRetained: 0,
          recentConflicts: 0,
          coverageStart: null,
        },
        source: "test",
        observedAt: "2026-12-14T01:00:00.000Z",
        sampledAt: "2026-12-14T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
    },
    swarms: makeSwarmsResponse(),
    profile: {
      snapshotVersion: 1,
      sampledAt: "2026-12-14T01:00:00.000Z",
      displayName: "Tester",
    },
    error: null,
  };
}

function makeBaseClient(
  overrides: Partial<ConsoleClientPort> = {},
): ConsoleClientPort {
  return {
    overview: vi.fn(() => Promise.resolve(makeBootstrap("runs").overview!)),
    swarms: vi.fn(() => Promise.resolve(makeSwarmsResponse())),
    profile: vi.fn(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        displayName: "Tester",
      }),
    ),
    fsLs: vi.fn<ConsoleClientPort["fsLs"]>((input) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        identityKey: input.identityKey,
        path: input.path ?? "",
        cid: "bafyroot",
        parentPath: null,
        isInsideBundle: false,
        entries: [],
        total: 0,
        truncated: false,
        nextCursor: null,
        source: "cache" as const,
      }),
    ),
    fsStat: vi.fn<ConsoleClientPort["fsStat"]>((input) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        identityKey: input.identityKey,
        entry: {
          name: input.path,
          path: input.path,
          kind: "bundle" as const,
          cid: "bafybundle",
          contentLink: "ipfs://bafybundle",
          title: input.path,
          description: null,
          schemaCid: null,
          size: null,
          entryCount: 1,
          available: true,
          unavailableReason: null,
        },
        source: "cache" as const,
      }),
    ),
    fsSearch: vi.fn<ConsoleClientPort["fsSearch"]>((input) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        identityKey: input.identityKey,
        query: input.q,
        scope: "entire-swarm" as const,
        indexedAt: null,
        offset: 0,
        limit: 30,
        total: 0,
        hasMore: false,
        nextOffset: null,
        matches: [],
      }),
    ),
    runs: vi.fn<ConsoleClientPort["runs"]>((input) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        scope: input.scope ?? "active",
        items: [],
        nextCursor: null,
      }),
    ),
    session: vi.fn<ConsoleClientPort["session"]>((sessionId) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        session: {
          sessionId,
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "r-1",
          appCid: "bafy_app",
          bundleCid: "bafy_v1",
          readOnly: false,
          webUrl: `http://127.0.0.1:41234/ui/sessions/${sessionId}`,
          viewUri: "ui://app/main",
          pid: 100,
          processAlive: true,
          revision: 1,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk",
          sdkMetadata: null,
          candidateOutputCid: null,
          controlVersion: "cv-1",
          isSelf: false,
          allowedCloseActions: [],
        },
        recentOperations: [],
      }),
    ),
    connections: vi.fn(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        observedAt: null,
        items: [],
        nextCursor: null,
      }),
    ),
    storage: vi.fn(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        observedAt: "2026-12-14T01:00:00.000Z",
        completeness: "complete" as const,
        storage: {
          cachedBytes: 0,
          pinnedBytes: 0,
          protectedBytes: 0,
          reclaimableBytes: null,
          complete: true,
          incompleteReason: null,
          truncated: false,
          overlapNote: "",
          reclaimableNote: "",
          tempProtection: {
            intentRoots: 0,
            directIntentRoots: 0,
            stagedBlocks: 0,
            uniqueLocalBytes: 0,
          },
          hostBuiltin: {
            count: 1,
            names: ["system-console"],
            totalBlockBytes: 0,
            note: "",
          },
          owners: [],
          nextCursor: null,
        },
      }),
    ),
    diagnostics: vi.fn(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        coverageStart: null,
        totalRetained: 0,
        items: [],
        nextCursor: null,
      }),
    ),
    log: vi.fn<ConsoleClientPort["log"]>((input) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-14T01:00:00.000Z",
        runId: input.runId,
        stream: input.stream,
        page: {
          state: "ok" as const,
          text: "sample log output",
          offsetBytes: 0,
          nextOffsetBytes: null,
          totalBytes: 17,
          truncated: false,
          error: null,
        },
      }),
    ),
    refresh: vi.fn(() =>
      Promise.resolve({
        sampledAt: "2026-12-14T01:00:00.000Z",
        refreshed: 0,
        failed: 0,
        connections: [],
      }),
    ),
    closePreview: vi.fn(),
    closeCommit: vi.fn(),
    closeStatus: vi.fn(),
    ...overrides,
  };
}

function makeRunEntry(
  sessionId: string,
  overrides: Partial<RunEntry> = {},
): RunEntry {
  return {
    key: `run:${sessionId}`,
    runId: `run-${sessionId}`,
    sessionId,
    origin: "daemon",
    appCid: "bafy_app",
    inputCid: "bafy_v1",
    outputCid: null,
    candidateOutputCid: null,
    phase: "running",
    sessionStatus: "active",
    readOnly: false,
    startedAt: "2026-12-14T01:00:00.000Z",
    endedAt: null,
    revision: 1,
    dirty: false,
    submitted: false,
    changedFromInput: false,
    checkpointsCount: 0,
    metadataSource: "sdk",
    metadataObservedAt: "2026-12-14T01:00:00.000Z",
    webUrl: `http://127.0.0.1:41234/ui/sessions/${sessionId}`,
    viewUri: "ui://app/main",
    pid: 123,
    processAlive: true,
    historyEnabled: true,
    logState: "ok",
    retentionState: "active",
    error: null,
    ...overrides,
  };
}

function makeSessionDetail(
  sessionId: string,
  overrides: Partial<SessionDetailResponse["session"]> = {},
): SessionDetailResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-14T01:00:00.000Z",
    session: {
      sessionId,
      mode: "open",
      origin: "daemon",
      status: "active",
      runId: `run-${sessionId}`,
      appCid: "bafy_app",
      bundleCid: "bafy_v1",
      readOnly: false,
      webUrl: `http://127.0.0.1:41234/ui/sessions/${sessionId}`,
      viewUri: "ui://app/main",
      pid: 123,
      processAlive: true,
      revision: 1,
      checkpoints: [],
      attachedViewports: [],
      metadataSource: "sdk",
      sdkMetadata: null,
      candidateOutputCid: null,
      controlVersion: "cv-1",
      isSelf: false,
      allowedCloseActions: [],
      ...overrides,
    },
    recentOperations: [],
  };
}

function makeBundleEntry(
  name: string,
  overrides: Partial<ConsoleFsEntry> = {},
): ConsoleFsEntry {
  return {
    name,
    path: name,
    kind: "bundle",
    cid: `bafy_${name}`,
    contentLink: `ipfs://bafy_${name}`,
    title: name,
    description: `${name} bundle`,
    schemaCid: null,
    size: null,
    entryCount: 2,
    available: true,
    unavailableReason: null,
    ...overrides,
  };
}

function makeTaggedEmbedError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Error & { code: string; details?: Record<string, unknown> } {
  const err = new Error(message) as Error & {
    code: string;
    details?: Record<string, unknown>;
  };
  err.code = code;
  if (details) err.details = details;
  return err;
}

describe(
  "TC-E26: Console server 4 console_embed_* app-only tools and HostPort delegation",
  { tags: ["mock"] },
  () => {
    it("registers exactly 4 app-only console_embed_* tools (no fetch_html), delegates with signal, and preserves EmbedErrorCode", async () => {
      const openHandle = makeMcpHandle({
        embedId: "emb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        childSessionId: "s-child",
      });
      const detachResult: EmbedDetachResult = {
        embedId: openHandle.embedId,
        childSessionId: "s-child",
        outcome: { kind: "detached" },
      };
      const rpcResult: EmbedRpcResponse = {
        embedId: openHandle.embedId,
        payload: { jsonrpc: "2.0", id: 7, result: { content: [] } },
      };
      const eventsResult: EmbedEventsResponse = {
        embedId: openHandle.embedId,
        seq: 3,
        snapshot: makeSnapshot({ sessionId: "s-child" }),
        events: [{ kind: "session-state", seq: 3, status: "active" }],
      };

      const port: SystemConsoleHostPort = {
        query: vi.fn(() => Promise.resolve({})),
        refresh: vi.fn(() => Promise.resolve({})),
        closePreview: vi.fn(() => Promise.resolve({})),
        closeCommit: vi.fn(() => Promise.resolve({})),
        embedOpen: vi.fn(() => Promise.resolve(openHandle)),
        embedDetach: vi.fn(() => Promise.resolve(detachResult)),
        embedRpc: vi.fn(() => Promise.resolve(rpcResult)),
        embedEvents: vi.fn(() => Promise.resolve(eventsResult)),
      };

      const service = createConsoleService(port);
      const readAsset = vi.fn(() =>
        Promise.resolve(new TextEncoder().encode("<html></html>")),
      );
      const def = createSystemConsoleMcpDefinition(service, readAsset);
      const server = createMcpAppServer(def, { readAppAsset: readAsset });
      const { appChannel, hostChannel } = createPairedChannels();
      const transport = createIpabChannelTransport(appChannel);
      await server.connect(transport);

      const pending = new Map<number, (msg: Record<string, unknown>) => void>();
      const unsub = hostChannel.onMessage((msg) => {
        const id = msg["id"];
        if (typeof id === "number" && pending.has(id)) {
          const resolve = pending.get(id)!;
          pending.delete(id);
          resolve(msg);
        }
      });

      const rpc = (method: string, params: unknown, id: number) =>
        new Promise<{ result?: Record<string, unknown>; error?: unknown }>(
          (resolve) => {
            pending.set(id, (msg) => {
              resolve(msg);
            });
            void hostChannel.send({ jsonrpc: "2.0", id, method, params });
          },
        );

      try {
        await rpc(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
          1,
        );
        await hostChannel.send({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });

        const listRes = await rpc("tools/list", {}, 2);
        const tools =
          (listRes.result?.["tools"] as
            | Array<{
                name: string;
                _meta?: { ui?: { visibility?: string[] } };
              }>
            | undefined) ?? [];

        const embedTools = tools.filter((t) =>
          t.name.startsWith("console_embed_"),
        );
        expect(embedTools.map((t) => t.name).sort()).toEqual([
          "console_embed_detach",
          "console_embed_events",
          "console_embed_open",
          "console_embed_rpc",
        ]);
        expect(tools.some((t) => t.name.includes("fetch_html"))).toBe(false);

        // Strictly app-only: never visible to LLM model
        for (const tool of embedTools) {
          expect(tool._meta?.ui?.visibility).toEqual(["app"]);
        }

        // Delegate console_embed_open (session & target), detach, rpc, events
        const openSessionRes = await rpc(
          "tools/call",
          {
            name: "console_embed_open",
            arguments: {
              kind: "session",
              sessionId: "s-child",
              readOnly: true,
            },
          },
          10,
        );
        expect(openSessionRes.result?.["isError"]).not.toBe(true);
        expect(openSessionRes.result?.["structuredContent"]).toEqual(
          openHandle,
        );
        const openSessionCall = vi.mocked(port.embedOpen).mock.lastCall;
        expect(openSessionCall?.[0]).toEqual({
          kind: "session",
          sessionId: "s-child",
          readOnly: true,
        });
        expect(openSessionCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

        const openTargetRes = await rpc(
          "tools/call",
          {
            name: "console_embed_open",
            arguments: {
              kind: "target",
              target: "ipab://local/notes",
              swarm: "local",
            },
          },
          11,
        );
        expect(openTargetRes.result?.["isError"]).not.toBe(true);
        const openTargetCall = vi.mocked(port.embedOpen).mock.lastCall;
        expect(openTargetCall?.[0]).toEqual({
          kind: "target",
          target: "ipab://local/notes",
          swarm: "local",
        });
        expect(openTargetCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

        const detachRes = await rpc(
          "tools/call",
          {
            name: "console_embed_detach",
            arguments: {
              embedId: openHandle.embedId,
              dirtyPolicy: "save",
              graceMs: 0,
            },
          },
          12,
        );
        expect(detachRes.result?.["structuredContent"]).toEqual(detachResult);
        const detachCall = vi.mocked(port.embedDetach).mock.lastCall;
        expect(detachCall?.[0]).toEqual({
          embedId: openHandle.embedId,
          dirtyPolicy: "save",
          graceMs: 0,
        });
        expect(detachCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

        const rpcRes = await rpc(
          "tools/call",
          {
            name: "console_embed_rpc",
            arguments: {
              embedId: openHandle.embedId,
              payload: {
                jsonrpc: "2.0",
                id: 7,
                method: "tools/call",
                params: {},
              },
            },
          },
          13,
        );
        expect(rpcRes.result?.["structuredContent"]).toEqual(rpcResult);
        const rpcCall = vi.mocked(port.embedRpc).mock.lastCall;
        expect(rpcCall?.[0]).toEqual({
          embedId: openHandle.embedId,
          payload: {
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: {},
          },
        });
        expect(rpcCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

        const eventsRes = await rpc(
          "tools/call",
          {
            name: "console_embed_events",
            arguments: {
              embedId: openHandle.embedId,
              afterSeq: 1,
              timeoutMs: 5000,
            },
          },
          14,
        );
        expect(eventsRes.result?.["structuredContent"]).toEqual(eventsResult);
        const eventsCall = vi.mocked(port.embedEvents).mock.lastCall;
        expect(eventsCall?.[0]).toEqual({
          embedId: openHandle.embedId,
          afterSeq: 1,
          timeoutMs: 5000,
        });
        expect(eventsCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

        // Structured EmbedErrorCode preservation
        vi.mocked(port.embedOpen).mockRejectedValueOnce(
          makeTaggedEmbedError(
            "EMBED_NO_APP_BOUND",
            "Bundle has no default Open App.",
            { schemaCid: "bafy_schema" },
          ),
        );
        const errRes = await rpc(
          "tools/call",
          {
            name: "console_embed_open",
            arguments: { kind: "target", target: "ipab://local/raw" },
          },
          15,
        );
        expect(errRes.result?.["isError"]).toBe(true);
        expect(errRes.result?.["structuredContent"]).toMatchObject({
          code: "EMBED_NO_APP_BOUND",
          error: {
            code: "EMBED_NO_APP_BOUND",
            details: { schemaCid: "bafy_schema" },
          },
        });
        for (const [index, cause] of [
          new Error("Host disconnected"),
          "Host disconnected",
          { code: " ", details: [] },
        ].entries()) {
          vi.mocked(port.embedOpen).mockRejectedValueOnce(cause);
          const failure = await rpc(
            "tools/call",
            {
              name: "console_embed_open",
              arguments: { kind: "session", sessionId: "s-child" },
            },
            20 + index,
          );
          const message =
            cause instanceof Error ? cause.message : String(cause);
          expect(failure.result).toMatchObject({
            isError: true,
            content: [{ type: "text", text: message }],
            structuredContent: { message, error: { message } },
          });
          expect(failure.result?.["structuredContent"]).not.toHaveProperty(
            "code",
          );
          expect(failure.result?.["structuredContent"]).not.toHaveProperty(
            "details",
          );
        }

        // Verify createMcpConsoleClient propagates ConsoleToolError with code
        const mcpClient = createMcpConsoleClient(async (name, args) => {
          const callRes = await rpc(
            "tools/call",
            { name, arguments: args },
            99,
          );
          return callRes.result;
        });
        vi.mocked(port.embedOpen).mockRejectedValueOnce(
          makeTaggedEmbedError("EMBED_NO_APP_BOUND", "Unbound bundle"),
        );
        await expect(
          mcpClient.embedOpen!({ kind: "target", target: "ipab://local/raw" }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ConsoleToolError &&
            err.code === "EMBED_NO_APP_BOUND",
        );
      } finally {
        unsub();
        await server.close();
        await appChannel.close();
      }
    });
  },
);

describe(
  "TC-E27: Active Sessions detail drawer embed, Open snapshot badges, and stale-open guard",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(() => {
      document.body.replaceChildren();
      vi.unstubAllGlobals();
    });

    it("mounts embedded session in drawer, derives Open badges from snapshot/events, detaches without closing, and guards stale opens", async () => {
      const eventQueue = createEventQueue();
      const openHandle = makeMcpHandle({
        embedId: "emb_open_1",
        childSessionId: "s-open",
        attachMode: "attach",
      });
      const execHandle = makeMcpHandle({
        embedId: "emb_exec_1",
        childSessionId: "s-exec",
        attachMode: "attach",
      });
      const handleB = makeMcpHandle({
        embedId: "emb_b_1",
        childSessionId: "s-b",
        attachMode: "attach",
      });
      const staleHandleA = makeMcpHandle({
        embedId: "emb_stale_a",
        childSessionId: "s-a",
        attachMode: "attach",
      });

      let resolveStaleA!: (handle: EmbedSessionHandle) => void;

      const embedOpen = vi.fn(
        (req: EmbedSessionOpenRequest): Promise<EmbedSessionHandle> => {
          if (req.kind === "session") {
            if (req.sessionId === "s-open") return Promise.resolve(openHandle);
            if (req.sessionId === "s-exec") return Promise.resolve(execHandle);
            if (req.sessionId === "s-b") return Promise.resolve(handleB);
            if (req.sessionId === "s-a") {
              return new Promise<EmbedSessionHandle>((resolve) => {
                resolveStaleA = resolve;
              });
            }
          }
          return Promise.resolve(openHandle);
        },
      );
      const embedDetach = vi.fn((req: EmbedDetachRequest) =>
        Promise.resolve({
          embedId: req.embedId,
          childSessionId: "s-open",
          outcome: { kind: "detached" as const },
        }),
      );
      const embedRpc = vi.fn((req: EmbedRpcRequest) =>
        Promise.resolve({
          embedId: req.embedId,
          payload: {
            jsonrpc: "2.0" as const,
            id: req.payload.id ?? 1,
            result: { ok: true },
          },
        }),
      );
      const embedEvents = vi.fn(
        (req: EmbedEventsRequest, signal?: AbortSignal) =>
          eventQueue.poll(req, signal),
      );

      const detailsById: Record<string, SessionDetailResponse> = {
        "s-open": makeSessionDetail("s-open", {
          mode: "open",
          supportsOpenSave: true,
          dirty: false,
          confirmedCid: "bafy_v1",
          bundleCid: "bafy_v1",
        }),
        "s-exec": makeSessionDetail("s-exec", {
          mode: "exec",
          supportsOpenSave: false,
          dirty: null,
          confirmedCid: null,
          bundleCid: null,
        }),
        "s-self": makeSessionDetail("s-self", {
          mode: "exec",
          isSelf: true,
          supportsOpenSave: false,
        }),
        "s-a": makeSessionDetail("s-a", {
          mode: "open",
          supportsOpenSave: true,
        }),
        "s-b": makeSessionDetail("s-b", {
          mode: "open",
          supportsOpenSave: true,
        }),
      };

      const client = makeBaseClient({
        runs: vi.fn(() =>
          Promise.resolve({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T01:00:00.000Z",
            scope: "active" as const,
            items: [
              makeRunEntry("s-open"),
              makeRunEntry("s-exec"),
              makeRunEntry("s-self"),
              makeRunEntry("s-a"),
              makeRunEntry("s-b"),
            ],
            nextCursor: null,
          }),
        ),
        session: vi.fn<ConsoleClientPort["session"]>((id) =>
          Promise.resolve(detailsById[id]!),
        ),
        embedOpen,
        embedDetach,
        embedRpc,
        embedEvents,
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const clickInspect = async (sessionId: string) => {
        const row = container.querySelector<HTMLButtonElement>(
          `[data-session-key="run:${sessionId}"]`,
        );
        if (!row) throw new Error(`Missing row for ${sessionId}`);
        await act(async () => {
          row.click();
          await flush();
        });
      };

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeBootstrap("runs"),
              client,
              theme: "light",
            }),
          );
          await flush();
        });

        // 1. Inspect openSession
        await clickInspect("s-open");
        expect(embedOpen).toHaveBeenCalledWith(
          { kind: "session", sessionId: "s-open" },
          expect.any(AbortSignal),
        );

        const drawer = container.querySelector(
          '[data-testid="session-inspector"]',
        )!;
        expect(drawer.textContent).toContain("已附着 · 关闭面板不终止原会话");
        expect(drawer.textContent).toContain("刷新");
        expect(drawer.textContent).toContain("全屏展开");
        expect(drawer.textContent).toContain("独立窗口打开");
        expect(
          drawer.querySelector('[data-testid="embed-confirmed-cid"]')
            ?.textContent,
        ).toBe("bafy_v1");
        expect(
          drawer.querySelector('[data-testid="embed-dirty-badge"]'),
        ).toBeNull();

        const iframe = drawer.querySelector<HTMLIFrameElement>(
          '[data-testid="embed-iframe"]',
        )!;
        expect(iframe).toBeTruthy();
        expect(iframe.getAttribute("sandbox")).toBe(
          "allow-scripts allow-forms",
        );
        expect(iframe.getAttribute("srcdoc")).toBeNull();
        expect(iframe.src).toBe(openHandle.frameUrl);

        // Verify live theme + fullscreen propagation via postMessage
        const postedMessages: unknown[] = [];
        const fakeChildWindow = {
          postMessage: vi.fn((msg: unknown) => {
            postedMessages.push(msg);
          }),
        };
        Object.defineProperty(iframe, "contentWindow", {
          configurable: true,
          value: fakeChildWindow,
        });
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: fakeChildWindow as unknown as Window,
              data: {
                jsonrpc: "2.0",
                id: 1,
                method: "ui/initialize",
                params: { protocolVersion: "2026-01-26" },
              },
            }),
          );
          await flush();
        });
        expect(
          postedMessages.some(
            (m) =>
              typeof m === "object" &&
              m !== null &&
              (m as { id?: number }).id === 1,
          ),
        ).toBe(true);

        // Toggle fullscreen -> pushes displayMode: "fullscreen"
        const fsBtn = [...drawer.querySelectorAll("button")].find((b) =>
          b.textContent.includes("全屏展开"),
        )!;
        await act(async () => {
          fsBtn.click();
          await flush();
        });
        expect(
          postedMessages.some((m) => {
            if (!m || typeof m !== "object") return false;
            const rec = m as {
              method?: string;
              params?: { displayMode?: string; theme?: string };
            };
            return (
              rec.method === "ui/notifications/host-context-changed" &&
              rec.params?.displayMode === "fullscreen" &&
              rec.params.theme === "light"
            );
          }),
        ).toBe(true);

        // Live theme switch -> pushes theme: "dark"
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeBootstrap("runs"),
              client,
              theme: "dark",
            }),
          );
          await flush();
        });
        expect(
          postedMessages.some((m) => {
            if (!m || typeof m !== "object") return false;
            const rec = m as {
              method?: string;
              params?: { theme?: string };
            };
            return (
              rec.method === "ui/notifications/host-context-changed" &&
              rec.params?.theme === "dark"
            );
          }),
        ).toBe(true);

        // 2. Push embed_events dirty=true then saved confirmedCid=bafy_v2
        await act(async () => {
          eventQueue.push("emb_open_1", {
            embedId: "emb_open_1",
            seq: 1,
            snapshot: makeSnapshot({
              sessionId: "s-open",
              mode: "open",
              dirty: true,
              confirmedCid: "bafy_v1",
            }),
            events: [{ kind: "session-state", seq: 1, status: "active" }],
          });
          await flush();
        });
        expect(
          drawer.querySelector('[data-testid="embed-dirty-badge"]')
            ?.textContent,
        ).toBe("Unsaved");
        expect(
          drawer.querySelector('[data-testid="drawer-dirty-badge"]')
            ?.textContent,
        ).toBe("Unsaved");

        await act(async () => {
          eventQueue.push("emb_open_1", {
            embedId: "emb_open_1",
            seq: 2,
            snapshot: makeSnapshot({
              sessionId: "s-open",
              mode: "open",
              dirty: false,
              confirmedCid: "bafy_v2",
            }),
            events: [{ kind: "session-state", seq: 2, status: "active" }],
          });
          await flush();
        });
        expect(
          drawer.querySelector('[data-testid="embed-dirty-badge"]'),
        ).toBeNull();
        expect(
          drawer.querySelector('[data-testid="embed-confirmed-cid"]')
            ?.textContent,
        ).toBe("bafy_v2");

        // 3. Switch to execSession: detaches openSession without closing; no Open badges
        await clickInspect("s-exec");
        expect(embedDetach).toHaveBeenCalledWith({ embedId: "emb_open_1" });
        expect(client.closePreview).not.toHaveBeenCalled();
        expect(client.closeCommit).not.toHaveBeenCalled();

        const execDrawer = container.querySelector(
          '[data-testid="session-inspector"]',
        )!;
        expect(
          execDrawer.querySelector('[data-testid="embed-dirty-badge"]'),
        ).toBeNull();
        expect(
          execDrawer.querySelector('[data-testid="embed-confirmed-cid"]'),
        ).toBeNull();

        // 4. Stale-open protection: s-a slow, switch to s-b fast, then s-a resolves late
        await clickInspect("s-a");
        await clickInspect("s-b");
        const activeIframe = container.querySelector<HTMLIFrameElement>(
          '[data-testid="embed-iframe"]',
        )!;
        expect(activeIframe.src).toBe(handleB.frameUrl);

        await act(async () => {
          resolveStaleA(staleHandleA);
          await flush();
        });
        // s-b remains displayed; stale s-a is immediately detached
        expect(
          container.querySelector<HTMLIFrameElement>(
            '[data-testid="embed-iframe"]',
          )?.src,
        ).toBe(handleB.frameUrl);
        expect(embedDetach).toHaveBeenCalledWith({ embedId: "emb_stale_a" });

        // 5. Inspect Console self -> never calls embedOpen for s-self
        const openCountBeforeSelf = embedOpen.mock.calls.length;
        await clickInspect("s-self");
        expect(embedOpen.mock.calls.length).toBe(openCountBeforeSelf);
        expect(
          container.querySelector('[data-testid="session-self-embed-note"]'),
        ).toBeTruthy();

        // 6. Re-open s-open and close drawer -> detaches immediately without closing session
        await clickInspect("s-open");
        embedDetach.mockClear();
        const closePanelBtn = container.querySelector<HTMLButtonElement>(
          '[aria-label="Close panel"]',
        )!;
        await act(async () => {
          closePanelBtn.click();
          await flush();
        });
        expect(embedDetach).toHaveBeenCalledWith({ embedId: "emb_open_1" });
        expect(client.closePreview).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });
  },
);

describe(
  "TC-E28: Files/Bundles Attach-or-Spawn embed, dirty-close confirmation, and EMBED_NO_APP_BOUND",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(() => {
      document.body.replaceChildren();
      vi.unstubAllGlobals();
    });

    it("opens bundles via button and onOpenEmbeddedBundle, enforces dirty-close policies, skips confirm on exec, and guides unbound bundles", async () => {
      const eventQueue = createEventQueue();
      const reusedBundle = makeBundleEntry("reused-bundle");
      const ephemeralOpenBundle = makeBundleEntry("ephemeral-open");
      const ephemeralExecBundle = makeBundleEntry("ephemeral-exec");
      const unboundBundle = makeBundleEntry("unbound-bundle");
      const plainFile: ConsoleFsEntry = {
        name: "readme.md",
        path: "readme.md",
        kind: "file",
        cid: "bafy_readme",
        contentLink: "ipfs://bafy_readme",
        title: null,
        description: null,
        schemaCid: null,
        size: 120,
        entryCount: null,
        available: true,
        unavailableReason: null,
      };

      const entriesByPath: Record<string, ConsoleFsEntry> = {
        "reused-bundle": reusedBundle,
        "ephemeral-open": ephemeralOpenBundle,
        "ephemeral-exec": ephemeralExecBundle,
        "unbound-bundle": unboundBundle,
        "readme.md": plainFile,
      };

      let ephemeralOpenSeq = 0;
      const embedOpen = vi.fn((req: EmbedSessionOpenRequest) => {
        if (req.kind !== "target") {
          return Promise.reject(new Error("expected target"));
        }
        if (req.target.includes("reused-bundle")) {
          return Promise.resolve(
            makeMcpHandle({
              embedId: "emb_reused",
              childSessionId: "s-reused",
              attachMode: "attach",
            }),
          );
        }
        if (req.target.includes("ephemeral-open")) {
          ephemeralOpenSeq += 1;
          return Promise.resolve(
            makeMcpHandle({
              embedId: `emb_eph_open_${String(ephemeralOpenSeq)}`,
              childSessionId: "s-eph-open",
              attachMode: "ephemeral_spawn",
            }),
          );
        }
        if (req.target.includes("ephemeral-exec")) {
          return Promise.resolve(
            makeMcpHandle({
              embedId: "emb_eph_exec",
              childSessionId: "s-eph-exec",
              attachMode: "ephemeral_spawn",
            }),
          );
        }
        if (req.target.includes("unbound-bundle")) {
          return Promise.reject(
            makeTaggedEmbedError(
              "EMBED_NO_APP_BOUND",
              "No Open App bound for this bundle.",
            ),
          );
        }
        return Promise.reject(new Error(`Unexpected target: ${req.target}`));
      });

      const embedDetach = vi.fn((req: EmbedDetachRequest) =>
        Promise.resolve({
          embedId: req.embedId,
          childSessionId: "s-child",
          outcome: { kind: "detached" as const },
        }),
      );
      const embedRpc = vi.fn((req: EmbedRpcRequest) =>
        Promise.resolve({
          embedId: req.embedId,
          payload: {
            jsonrpc: "2.0" as const,
            id: req.payload.id ?? 1,
            result: {},
          },
        }),
      );
      const embedEvents = vi.fn(
        (req: EmbedEventsRequest, signal?: AbortSignal) =>
          eventQueue.poll(req, signal),
      );

      const fsLs = vi.fn((input: { identityKey: string; path?: string }) => {
        if (input.path === "unbound-bundle") {
          return Promise.resolve({
            snapshotVersion: 2,
            sampledAt: "2026-12-14T01:00:00.000Z",
            identityKey: input.identityKey,
            path: "unbound-bundle",
            cid: "bafy_unbound-bundle",
            parentPath: "",
            isInsideBundle: true,
            entries: [plainFile],
            total: 1,
            truncated: false,
            nextCursor: null,
            source: "cache" as const,
          });
        }
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-14T01:00:00.000Z",
          identityKey: input.identityKey,
          path: input.path ?? "",
          cid: "bafyroot",
          parentPath: null,
          isInsideBundle: false,
          entries: [
            reusedBundle,
            ephemeralOpenBundle,
            ephemeralExecBundle,
            unboundBundle,
            plainFile,
          ],
          total: 5,
          truncated: false,
          nextCursor: null,
          source: "cache" as const,
        });
      });

      const client = makeBaseClient({
        fsLs,
        fsStat: vi.fn<ConsoleClientPort["fsStat"]>((input) =>
          Promise.resolve({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T01:00:00.000Z",
            identityKey: input.identityKey,
            entry: entriesByPath[input.path]!,
            source: "cache" as const,
          }),
        ),
        embedOpen,
        embedDetach,
        embedRpc,
        embedEvents,
      });

      const onOpenEmbeddedBundle = vi.fn();

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const selectRow = async (path: string) => {
        const row = container.querySelector<HTMLElement>(
          `[data-entry-path="${path}"]`,
        )!;
        await act(async () => {
          row.click();
          await flush();
        });
      };

      const clickOpenBundleBtn = async () => {
        const btn = container.querySelector<HTMLButtonElement>(
          '[data-testid="open-embedded-bundle-btn"]',
        )!;
        await act(async () => {
          btn.click();
          await flush();
        });
      };

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeBootstrap("files"),
              client,
              onOpenEmbeddedBundle,
            }),
          );
          await flush();
        });

        // 1. reusedBundle -> attach mode badge & callback fired
        await selectRow("reused-bundle");
        await clickOpenBundleBtn();
        expect(onOpenEmbeddedBundle).toHaveBeenCalledWith(reusedBundle);
        expect(embedOpen).toHaveBeenCalledWith(
          {
            kind: "target",
            target: "ipab://local/reused-bundle",
            swarm: "local",
          },
          expect.any(AbortSignal),
        );
        expect(
          container.querySelector('[data-testid="embed-mode-badge"]')
            ?.textContent,
        ).toBe("已复用运行中会话 · 关闭面板不影响原会话");

        // Verify standalone FileInspector invokes onOpenEmbeddedBundle on click
        const standaloneSpy = vi.fn();
        const mini = document.createElement("div");
        document.body.appendChild(mini);
        const miniRoot = createRoot(mini);
        await act(async () => {
          miniRoot.render(
            createElement(FileInspector, {
              swarmName: "local",
              entry: reusedBundle,
              statResponse: null,
              statLoading: false,
              statError: null,
              onRetryStat: vi.fn(),
              onEnterBundle: vi.fn(),
              onOpenEmbeddedBundle: standaloneSpy,
              isNarrow: false,
            }),
          );
          await flush();
        });
        mini
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-embedded-bundle-btn"]',
          )!
          .click();
        expect(standaloneSpy).toHaveBeenCalledWith(reusedBundle);
        act(() => {
          miniRoot.unmount();
        });
        mini.remove();

        // 2 & 3. ephemeralOpenBundle -> dirty=true -> test save, discard, keep-detached
        for (const [idx, choice] of (
          [
            ["保存并关闭", "save"],
            ["丢弃修改并关闭", "discard"],
            ["保留在后台", "keep-detached"],
          ] as const
        ).entries()) {
          const [buttonText, expectedPolicy] = choice;
          await selectRow("ephemeral-open");
          await clickOpenBundleBtn();
          const expectedEmbedId = `emb_eph_open_${String(idx + 1)}`;
          expect(
            container.querySelector('[data-testid="embed-mode-badge"]')
              ?.textContent,
          ).toBe("临时会话 · 关闭面板自动回收");

          await act(async () => {
            eventQueue.push(expectedEmbedId, {
              embedId: expectedEmbedId,
              seq: 1,
              snapshot: makeSnapshot({
                sessionId: "s-eph-open",
                mode: "open",
                dirty: true,
              }),
              events: [{ kind: "session-state", seq: 1, status: "active" }],
            });
            await flush();
          });

          embedDetach.mockClear();
          if (idx === 0) {
            // Trigger via Close panel button
            const closeBtn = container.querySelector<HTMLButtonElement>(
              '[aria-label="关闭嵌入面板"]',
            )!;
            await act(async () => {
              closeBtn.click();
              await flush();
            });
          } else {
            // Trigger by switching to another file entry
            await selectRow("readme.md");
          }

          const confirmBar = container.querySelector(
            '[data-testid="embed-dirty-confirm"]',
          )!;
          expect(confirmBar).toBeTruthy();
          const actionBtn = [...confirmBar.querySelectorAll("button")].find(
            (b) => b.textContent.trim() === buttonText,
          )!;
          await act(async () => {
            actionBtn.click();
            await flush();
          });
          expect(embedDetach).toHaveBeenCalledWith({
            embedId: expectedEmbedId,
            dirtyPolicy: expectedPolicy,
            graceMs: 0,
          });
          expect(
            container.querySelector('[data-testid="bundle-embedded-frame"]'),
          ).toBeNull();
        }

        // 4. Non-Open / exec ephemeral session closes cleanly without Open confirm bar
        await selectRow("ephemeral-exec");
        await clickOpenBundleBtn();
        await act(async () => {
          eventQueue.push("emb_eph_exec", {
            embedId: "emb_eph_exec",
            seq: 1,
            snapshot: makeSnapshot({
              sessionId: "s-eph-exec",
              mode: "exec",
              dirty: false,
              confirmedCid: null,
            }),
            events: [{ kind: "session-state", seq: 1, status: "active" }],
          });
          await flush();
        });
        embedDetach.mockClear();
        const closeExecBtn = container.querySelector<HTMLButtonElement>(
          '[aria-label="关闭嵌入面板"]',
        )!;
        await act(async () => {
          closeExecBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="embed-dirty-confirm"]'),
        ).toBeNull();
        expect(embedDetach).toHaveBeenCalledWith({ embedId: "emb_eph_exec" });

        // 5. unboundBundle -> EMBED_NO_APP_BOUND card + "进入内部文件" works
        await selectRow("unbound-bundle");
        await clickOpenBundleBtn();
        const unboundCard = container.querySelector(
          '[data-testid="embed-error-no-app-bound"]',
        )!;
        expect(unboundCard).toBeTruthy();
        expect(unboundCard.textContent).toContain("尚未绑定默认应用");
        expect(unboundCard.textContent).toContain("ipab app associate");

        const enterBtn = [...unboundCard.querySelectorAll("button")].find((b) =>
          b.textContent.includes("进入内部文件"),
        )!;
        await act(async () => {
          enterBtn.click();
          await flush();
        });
        expect(fsLs).toHaveBeenCalledWith(
          expect.objectContaining({ path: "unbound-bundle" }),
          expect.any(AbortSignal),
        );
        expect(container.textContent).toContain("Bundle 内部");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("passes graceMs: 0 on dirty save-and-close, keeps panel open with error on save failure, and lets user pick another option", async () => {
      const eventQueue = createEventQueue();
      const handle = makeMcpHandle({
        embedId: "emb_save_fail",
        childSessionId: "s-eph-save-fail",
        attachMode: "ephemeral_spawn",
      });

      let rejectFirstDetach: ((cause: Error) => void) | null = null;
      const embedDetach = vi
        .fn<ConsoleEmbedClientPort["embedDetach"]>()
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirstDetach = reject;
            }),
        )
        .mockImplementationOnce((req) =>
          Promise.resolve({
            embedId: req.embedId,
            childSessionId: "s-eph-save-fail",
            outcome: { kind: "detached" as const },
          }),
        );

      const client: ConsoleEmbedClientPort = {
        embedOpen: vi.fn<ConsoleEmbedClientPort["embedOpen"]>(() =>
          Promise.resolve(handle),
        ),
        embedDetach,
        embedRpc: vi.fn<ConsoleEmbedClientPort["embedRpc"]>((req) =>
          Promise.resolve({
            embedId: req.embedId,
            payload: {
              jsonrpc: "2.0" as const,
              id: req.payload.id ?? 1,
              result: {},
            },
          }),
        ),
        embedEvents: vi.fn<ConsoleEmbedClientPort["embedEvents"]>(
          (req, signal) => eventQueue.poll(req, signal),
        ),
      };

      const onCloseRequest = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: {
                kind: "target",
                target: "ipab://local/ephemeral-open",
              },
              client,
              title: "ephemeral-open",
              onCloseRequest,
            }),
          );
          await flush();
        });

        await act(async () => {
          eventQueue.push("emb_save_fail", {
            embedId: "emb_save_fail",
            seq: 1,
            snapshot: makeSnapshot({
              sessionId: "s-eph-save-fail",
              mode: "open",
              dirty: true,
            }),
            events: [{ kind: "session-state", seq: 1, status: "active" }],
          });
          await flush();
        });

        const closeBtn = container.querySelector<HTMLButtonElement>(
          '[aria-label="关闭嵌入面板"]',
        )!;
        await act(async () => {
          closeBtn.click();
          await flush();
        });

        const confirmBar = container.querySelector(
          '[data-testid="embed-dirty-confirm"]',
        )!;
        expect(confirmBar).toBeTruthy();

        const saveBtn = [...confirmBar.querySelectorAll("button")].find(
          (b) => b.textContent.trim() === "保存并关闭",
        )!;
        await act(async () => {
          saveBtn.click();
          await flush();
        });

        expect(embedDetach).toHaveBeenCalledTimes(1);
        expect(embedDetach).toHaveBeenNthCalledWith(1, {
          embedId: "emb_save_fail",
          dirtyPolicy: "save",
          graceMs: 0,
        });
        expect(saveBtn.disabled).toBe(true);
        expect(saveBtn.textContent.trim()).toBe("正在保存…");
        expect(onCloseRequest).not.toHaveBeenCalled();

        await act(async () => {
          rejectFirstDetach?.(new Error("CAS conflict: target changed"));
          await flush();
        });

        // Confirmation bar remains visible with clear error; session stays open
        const confirmAfterFail = container.querySelector(
          '[data-testid="embed-dirty-confirm"]',
        )!;
        expect(confirmAfterFail).toBeTruthy();
        const errorEl = confirmAfterFail.querySelector(
          '[data-testid="embed-dirty-error"]',
        )!;
        expect(errorEl).toBeTruthy();
        expect(errorEl.textContent).toContain("CAS conflict: target changed");
        expect(onCloseRequest).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-testid="embed-iframe"]'),
        ).toBeTruthy();

        // User can now choose another option and complete close cleanly
        const keepBtn = [...confirmAfterFail.querySelectorAll("button")].find(
          (b) => b.textContent.trim() === "保留在后台",
        )!;
        expect(keepBtn.disabled).toBe(false);
        await act(async () => {
          keepBtn.click();
          await flush();
        });

        expect(embedDetach).toHaveBeenCalledTimes(2);
        expect(embedDetach).toHaveBeenNthCalledWith(2, {
          embedId: "emb_save_fail",
          dirtyPolicy: "keep-detached",
          graceMs: 0,
        });
        expect(onCloseRequest).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }

      // Already marked detached after clean resolution — unmount must not detach again
      expect(embedDetach).toHaveBeenCalledTimes(2);
    });
  },
);

describe(
  "TC-E29: Degraded cards (CSP, mount-timeout, init-timeout, web-app-only, no-ui, child-crashed) and local isolation",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(() => {
      vi.useRealTimers();
      document.body.replaceChildren();
      vi.unstubAllGlobals();
    });

    function makeStandaloneEmbedClient(
      overrides: Partial<ConsoleEmbedClientPort> = {},
    ): ConsoleEmbedClientPort {
      return {
        embedOpen: vi.fn<ConsoleEmbedClientPort["embedOpen"]>(() =>
          Promise.resolve(makeMcpHandle()),
        ),
        embedDetach: vi.fn<ConsoleEmbedClientPort["embedDetach"]>((req) =>
          Promise.resolve({
            embedId: req.embedId,
            childSessionId: "s-open",
            outcome: { kind: "detached" as const },
          }),
        ),
        embedRpc: vi.fn<ConsoleEmbedClientPort["embedRpc"]>((req) =>
          Promise.resolve({
            embedId: req.embedId,
            payload: {
              jsonrpc: "2.0" as const,
              id: req.payload.id ?? 1,
              result: {},
            },
          }),
        ),
        embedEvents: vi.fn<ConsoleEmbedClientPort["embedEvents"]>(
          (_req, signal) =>
            new Promise<EmbedEventsResponse>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
        ),
        ...overrides,
      };
    }

    it.each([
      {
        policy: "discard" as const,
        label: "丢弃修改并关闭",
        errorLabel: "丢弃修改并关闭失败",
      },
      {
        policy: "keep-detached" as const,
        label: "保留在后台",
        errorLabel: "保留在后台失败",
      },
    ])(
      "preserves the dirty session when $policy fails and lets the user cancel",
      async ({ policy, label, errorLabel }) => {
        const handle = makeMcpHandle({ attachMode: "ephemeral_spawn" });
        const client = makeStandaloneEmbedClient({
          embedOpen: vi.fn(() => Promise.resolve(handle)),
          embedDetach: vi.fn(() =>
            Promise.reject(new Error("Host disconnected")),
          ),
        });
        const onCloseRequest = vi.fn();
        const onCancelCloseConfirm = vi.fn();
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        const props = {
          request: {
            kind: "target" as const,
            target: "ipab://local/dirty",
          },
          client,
          onCloseRequest,
          onCancelCloseConfirm,
          initialOpenMetadata: {
            supportsOpenSave: true,
            dirty: true,
            confirmedCid: "bafy_confirmed",
          },
        };
        try {
          await act(async () => {
            root.render(
              createElement(EmbeddedSessionFrame, {
                ...props,
                confirmCloseRequested: true,
              }),
            );
            await flush();
          });
          const choice = [...container.querySelectorAll("button")].find(
            (button) => button.textContent.trim() === label,
          )!;
          await act(async () => {
            choice.click();
            await flush();
          });
          expect(client.embedDetach).toHaveBeenCalledWith({
            embedId: handle.embedId,
            dirtyPolicy: policy,
            graceMs: 0,
          });
          expect(
            container.querySelector('[data-testid="embed-dirty-error"]')
              ?.textContent,
          ).toContain(errorLabel);
          expect(onCloseRequest).not.toHaveBeenCalled();
          expect(
            container.querySelector('[data-testid="embed-iframe"]'),
          ).toBeTruthy();
          const cancel = [...container.querySelectorAll("button")].find(
            (button) => button.textContent.trim() === "取消",
          )!;
          await act(async () => {
            cancel.click();
            root.render(
              createElement(EmbeddedSessionFrame, {
                ...props,
                confirmCloseRequested: false,
              }),
            );
            await flush();
          });
          expect(onCancelCloseConfirm).toHaveBeenCalledOnce();
          expect(
            container.querySelector('[data-testid="embed-dirty-confirm"]'),
          ).toBeNull();
          expect(client.embedDetach).toHaveBeenCalledOnce();
        } finally {
          await act(async () => {
            root.unmount();
            await flush();
          });
          container.remove();
        }
      },
    );

    it.each([
      {
        cause: new Error("EMBED_NO_UI: headless session"),
        testId: "embed-error-no-ui",
        message: "无可视化 UI",
      },
      {
        cause: "EMBED_FORBIDDEN: host denied access",
        testId: "embed-error-EMBED_FORBIDDEN",
        message: "host denied access",
      },
      {
        cause: new Error("Host disconnected"),
        testId: "embed-error-EMBED_SESSION_UNAVAILABLE",
        message: "Host disconnected",
      },
    ])(
      "reports unavailable embedded sessions honestly: $testId",
      async ({ cause, testId, message }) => {
        const onViewLogs = vi.fn();
        const client = makeStandaloneEmbedClient({
          embedOpen: vi.fn(() => Promise.reject(cause)),
        });
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(EmbeddedSessionFrame, {
                request: { kind: "session", sessionId: "s-unavailable" },
                client,
                onViewLogs,
              }),
            );
            await flush();
          });
          const card = container.querySelector(`[data-testid="${testId}"]`)!;
          expect(card.textContent).toContain(message);
          expect(
            container.querySelector('[data-testid="embed-iframe"]'),
          ).toBeNull();
          if (testId === "embed-error-no-ui") {
            await act(async () => {
              card.querySelector("button")!.click();
              await flush();
            });
            expect(onViewLogs).toHaveBeenCalledOnce();
          } else {
            await act(async () => {
              card.querySelector("button")!.click();
              await flush();
            });
            expect(client.embedOpen).toHaveBeenCalledTimes(2);
          }
        } finally {
          act(() => root.unmount());
          container.remove();
        }
      },
    );

    it("keeps fullscreen local and copies only the safe fallback Web UI URL", async () => {
      vi.useFakeTimers();
      const writeText = vi.fn(() => Promise.resolve());
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const webUrl = "http://127.0.0.1:41234/ui/sessions/s-web";
      const client = makeStandaloneEmbedClient({
        embedOpen: vi.fn<ConsoleEmbedClientPort["embedOpen"]>(() =>
          Promise.resolve({
            embedId: "emb_web_actions",
            childSessionId: "s-web",
            attachMode: "attach",
            status: "active",
            readOnly: false,
            uiKind: "web-app",
            webUrl,
          }),
        ),
      });
      const onOpenExternal = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "target", target: "ipab://local/web" },
              client,
              onOpenExternal,
            }),
          );
          await flush();
        });
        const frame = container.querySelector("section")!;
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[aria-label="全屏展开"]')!
            .click();
          await flush();
        });
        expect(frame.classList.contains("embed-frame-fullscreen")).toBe(true);
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
          await flush();
        });
        expect(frame.classList.contains("embed-frame-fullscreen")).toBe(true);
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await flush();
        });
        expect(frame.classList.contains("embed-frame-fullscreen")).toBe(false);
        for (const link of container.querySelectorAll("a")) {
          link.addEventListener("click", (event) => event.preventDefault());
          await act(async () => {
            link.click();
            await flush();
          });
        }
        expect(onOpenExternal).toHaveBeenCalledTimes(2);
        expect(onOpenExternal).toHaveBeenCalledWith(webUrl);
        const copy = [...container.querySelectorAll("button")].find((button) =>
          button.textContent.includes("复制链接"),
        )!;
        for (let count = 0; count < 2; count++) {
          await act(async () => {
            copy.click();
            await flush();
          });
          expect(copy.textContent).toContain("已复制链接");
        }
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(writeText).toHaveBeenCalledWith(webUrl);
        writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
        await act(async () => {
          copy.click();
          await flush();
        });
        expect(copy.textContent).not.toContain("已复制链接");
        await act(async () => {
          vi.advanceTimersByTime(2200);
          await flush();
        });
        expect(copy.textContent).not.toContain("已复制链接");
        expect(client.embedOpen).toHaveBeenCalledOnce();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    });

    it("does not apply an old dirty-close failure to a newly opened child session", async () => {
      let rejectDetach: ((cause: Error) => void) | undefined;
      const oldHandle = makeMcpHandle({
        embedId: "emb_old_dirty",
        attachMode: "ephemeral_spawn",
      });
      const newHandle = makeMcpHandle({
        embedId: "emb_new_clean",
        childSessionId: "s-new",
      });
      const client = makeStandaloneEmbedClient({
        embedOpen: vi
          .fn<ConsoleEmbedClientPort["embedOpen"]>()
          .mockResolvedValueOnce(oldHandle)
          .mockResolvedValueOnce(newHandle),
        embedDetach: vi
          .fn<ConsoleEmbedClientPort["embedDetach"]>()
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectDetach = reject;
              }),
          )
          .mockImplementation((request) =>
            Promise.resolve({
              embedId: request.embedId,
              childSessionId: "s-new",
              outcome: { kind: "detached" },
            }),
          ),
      });
      const onCloseRequest = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "target", target: "ipab://local/old" },
              client,
              onCloseRequest,
              confirmCloseRequested: true,
              initialOpenMetadata: {
                supportsOpenSave: true,
                dirty: true,
                confirmedCid: "bafy_old",
              },
            }),
          );
          await flush();
        });
        const discard = [...container.querySelectorAll("button")].find(
          (button) => button.textContent.trim() === "丢弃修改并关闭",
        )!;
        await act(async () => {
          discard.click();
          await flush();
        });
        expect(discard.disabled).toBe(true);
        expect(discard.textContent).toBe("正在关闭…");
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-new" },
              client,
              onCloseRequest,
            }),
          );
          await flush();
          rejectDetach?.(new Error("Old child disconnected"));
          await flush();
        });
        expect(container.textContent).toContain("Session s-new");
        expect(container.textContent).not.toContain("Old child disconnected");
        expect(
          container.querySelector('[data-testid="embed-dirty-confirm"]'),
        ).toBeNull();
        expect(container.querySelector("iframe")).toBeTruthy();
        expect(onCloseRequest).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("reports bridge failures locally and replaces a revoked child frame with an explicit error", async () => {
      const handle = makeMcpHandle();
      const eventQueue = createEventQueue();
      const client = makeStandaloneEmbedClient({
        embedOpen: vi.fn(() => Promise.resolve(handle)),
        embedEvents: vi.fn<ConsoleEmbedClientPort["embedEvents"]>(
          (request, signal) => eventQueue.poll(request, signal),
        ),
        embedRpc: vi.fn(() =>
          Promise.reject(new Error("Child transport disconnected")),
        ),
      });
      const onReady = vi.fn();
      const onSnapshot = vi.fn();
      const onStatusChanged = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: handle.childSessionId },
              client,
              onReady,
              onSnapshot,
              onStatusChanged,
            }),
          );
          await flush();
        });
        const iframe = container.querySelector("iframe")!;
        const childWindow = { postMessage: vi.fn() };
        Object.defineProperty(iframe, "contentWindow", {
          configurable: true,
          value: childWindow,
        });
        await act(async () => {
          iframe.dispatchEvent(new Event("load"));
          window.dispatchEvent(
            new MessageEvent("message", {
              source: childWindow as unknown as Window,
              data: {
                jsonrpc: "2.0",
                id: 1,
                method: "ui/initialize",
                params: { protocolVersion: "2026-01-26" },
              },
            }),
          );
          await flush();
        });
        expect(onReady).toHaveBeenCalledOnce();
        const snapshot = makeSnapshot({ dirty: true });
        await act(async () => {
          eventQueue.push(handle.embedId, {
            embedId: handle.embedId,
            seq: 1,
            snapshot,
            events: [{ kind: "session-state", seq: 1, status: "active" }],
          });
          await flush();
        });
        expect(onSnapshot).toHaveBeenCalledWith(snapshot);
        expect(onStatusChanged).toHaveBeenCalledWith(snapshot);
        expect(
          container.querySelector('[data-testid="embed-dirty-badge"]')
            ?.textContent,
        ).toBe("Unsaved");
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: childWindow as unknown as Window,
              data: {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "read_document", arguments: {} },
              },
            }),
          );
          await flush();
        });
        expect(
          container.querySelector(".embed-inline-notice")?.textContent,
        ).toContain("Child transport disconnected");
        expect(container.querySelector("iframe")).toBeTruthy();
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!
            .click();
          await flush();
        });
        expect(container.querySelector(".embed-inline-notice")).toBeNull();
        await act(async () => {
          eventQueue.push(handle.embedId, {
            embedId: handle.embedId,
            seq: 2,
            snapshot,
            events: [
              {
                kind: "embed-revoked",
                seq: 2,
                reason: "Parent no longer has access",
              },
            ],
          });
          await flush();
        });
        expect(
          container.querySelector('[data-testid="embed-error-EMBED_REVOKED"]')
            ?.textContent,
        ).toContain("Parent no longer has access");
        expect(container.querySelector("iframe")).toBeNull();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("renders blocked-by-host-csp card with Web UI link and Copy link", async () => {
      const handle = makeMcpHandle();
      const client = makeStandaloneEmbedClient({
        embedOpen: vi.fn(() => Promise.resolve(handle)),
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-open" },
              client,
            }),
          );
          await flush();
        });

        await act(async () => {
          const cspEvent = new Event("securitypolicyviolation");
          Object.assign(cspEvent, {
            effectiveDirective: "frame-src",
            violatedDirective: "frame-src 'none'",
            blockedURI: handle.frameUrl,
          });
          document.dispatchEvent(cspEvent);
          await flush();
        });

        const card = container.querySelector(
          '[data-testid="embed-degraded-blocked-by-host-csp"]',
        )!;
        expect(card).toBeTruthy();
        expect(card.textContent).toContain("CSP");
        const webLink = card.querySelector<HTMLAnchorElement>("a");
        expect(webLink?.href).toBe(handle.webUrl);
        expect(card.textContent).toContain("在 Daemon Web UI 中打开");
        expect(card.textContent).toContain("复制链接");
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("renders objective mount-timeout (never blaming CSP) and recovers to ready on Retry", async () => {
      vi.useFakeTimers();
      let openCount = 0;
      const client = makeStandaloneEmbedClient({
        embedOpen: vi.fn(() => {
          openCount += 1;
          return Promise.resolve(
            makeMcpHandle({
              embedId: `emb_retry_${String(openCount)}`,
            }),
          );
        }),
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-open" },
              client,
              limits: { httpMountTimeoutMs: 3_000 },
            }),
          );
          await flush();
        });

        await act(async () => {
          vi.advanceTimersByTime(3_050);
          await flush();
        });

        const card = container.querySelector(
          '[data-testid="embed-degraded-mount-timeout"]',
        )!;
        expect(card).toBeTruthy();
        expect(card.textContent).toContain("3 秒");
        // Must NEVER misattribute mount-timeout to CSP!
        expect(card.textContent).not.toContain("CSP");
        expect(card.textContent).not.toContain("安全策略");
        expect(card.querySelector<HTMLAnchorElement>("a")?.href).toBe(
          "http://127.0.0.1:41234/ui/sessions/s-open",
        );

        // Click "重试嵌入" -> triggers new open and transitions to ready after handshake
        const retryBtn = [...card.querySelectorAll("button")].find((b) =>
          b.textContent.includes("重试嵌入"),
        )!;
        await act(async () => {
          retryBtn.click();
          await flush();
        });
        expect(openCount).toBe(2);

        const iframe = container.querySelector<HTMLIFrameElement>(
          '[data-testid="embed-iframe"]',
        )!;
        const fakeChildWindow = { postMessage: vi.fn() };
        Object.defineProperty(iframe, "contentWindow", {
          configurable: true,
          value: fakeChildWindow,
        });
        await act(async () => {
          iframe.dispatchEvent(new Event("load"));
          window.dispatchEvent(
            new MessageEvent("message", {
              source: fakeChildWindow as unknown as Window,
              data: {
                jsonrpc: "2.0",
                id: 1,
                method: "ui/initialize",
                params: { protocolVersion: "2026-01-26" },
              },
            }),
          );
          await flush();
        });

        expect(
          container
            .querySelector('[data-testid="embedded-session-frame"]')
            ?.getAttribute("data-embed-phase"),
        ).toBe("ready");
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("renders init-timeout, web-app-only, and no-ui degraded cards accurately", async () => {
      vi.useFakeTimers();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        // 1. init-timeout
        const initClient = makeStandaloneEmbedClient();
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-init" },
              client: initClient,
              limits: { initHandshakeTimeoutMs: 8_000 },
            }),
          );
          await flush();
        });
        const iframe = container.querySelector<HTMLIFrameElement>(
          '[data-testid="embed-iframe"]',
        )!;
        await act(async () => {
          iframe.dispatchEvent(new Event("load"));
          vi.advanceTimersByTime(8_050);
          await flush();
        });
        const initCard = container.querySelector(
          '[data-testid="embed-degraded-init-timeout"]',
        )!;
        expect(initCard).toBeTruthy();
        expect(initCard.textContent).toContain("8 秒");
        expect(initCard.textContent).toContain("重试嵌入");
        expect(initCard.textContent).toContain("在 Daemon Web UI 中打开");

        // 2. web-app-only
        const webAppClient = makeStandaloneEmbedClient({
          embedOpen: vi.fn(() =>
            Promise.resolve({
              embedId: "emb_web_app",
              childSessionId: "s-web",
              attachMode: "attach" as const,
              status: "active" as const,
              readOnly: false,
              uiKind: "web-app" as const,
              webUrl: "http://127.0.0.1:41234/ui/sessions/s-web",
            }),
          ),
        });
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-web" },
              client: webAppClient,
            }),
          );
          await flush();
        });
        const webCard = container.querySelector(
          '[data-testid="embed-degraded-web-app-only"]',
        )!;
        expect(webCard).toBeTruthy();
        expect(webCard.querySelector<HTMLAnchorElement>("a")?.href).toBe(
          "http://127.0.0.1:41234/ui/sessions/s-web",
        );
        expect(
          container.querySelector('[data-testid="embed-iframe"]'),
        ).toBeNull();

        // 3. no-ui
        const headlessClient = makeStandaloneEmbedClient({
          embedOpen: vi.fn(() =>
            Promise.resolve({
              embedId: "emb_headless",
              childSessionId: "s-cli",
              attachMode: "attach" as const,
              status: "active" as const,
              readOnly: false,
              uiKind: "none" as const,
            }),
          ),
        });
        await act(async () => {
          root.render(
            createElement(EmbeddedSessionFrame, {
              request: { kind: "session", sessionId: "s-cli" },
              client: headlessClient,
            }),
          );
          await flush();
        });
        const noUiCard = container.querySelector(
          '[data-testid="embed-degraded-no-ui"]',
        )!;
        expect(noUiCard).toBeTruthy();
        expect(noUiCard.textContent).toContain("无可视化 UI");
        expect(
          container.querySelector('[data-testid="embed-iframe"]'),
        ).toBeNull();
      } finally {
        act(() => {
          root.unmount();
        });
        container.remove();
      }
    });

    it("isolates child-crashed inside EmbeddedSessionFrame while keeping System Console tabs fully responsive", async () => {
      const eventQueue = createEventQueue();
      const crashHandle = makeMcpHandle({
        embedId: "emb_crash",
        childSessionId: "s-crash",
      });
      const client = makeBaseClient({
        runs: vi.fn(() =>
          Promise.resolve({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T01:00:00.000Z",
            scope: "active" as const,
            items: [makeRunEntry("s-crash")],
            nextCursor: null,
          }),
        ),
        session: vi.fn(() =>
          Promise.resolve(makeSessionDetail("s-crash", { mode: "open" })),
        ),
        embedOpen: vi.fn<ConsoleEmbedClientPort["embedOpen"]>(() =>
          Promise.resolve(crashHandle),
        ),
        embedDetach: vi.fn<ConsoleEmbedClientPort["embedDetach"]>((req) =>
          Promise.resolve({
            embedId: req.embedId,
            childSessionId: "s-crash",
            outcome: { kind: "detached" as const },
          }),
        ),
        embedRpc: vi.fn<ConsoleEmbedClientPort["embedRpc"]>((req) =>
          Promise.resolve({
            embedId: req.embedId,
            payload: {
              jsonrpc: "2.0" as const,
              id: req.payload.id ?? 1,
              result: {},
            },
          }),
        ),
        embedEvents: vi.fn<ConsoleEmbedClientPort["embedEvents"]>(
          (req, signal) => eventQueue.poll(req, signal),
        ),
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: makeBootstrap("runs"),
              client,
            }),
          );
          await flush();
        });

        const crashRow = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:s-crash"]',
        )!;
        await act(async () => {
          crashRow.click();
          await flush();
        });

        await act(async () => {
          eventQueue.push("emb_crash", {
            embedId: "emb_crash",
            seq: 1,
            snapshot: makeSnapshot({
              sessionId: "s-crash",
              status: "crashed",
              reason: {
                code: "app_exit_nonzero",
                source: "app_exit",
                observedAt: "2026-12-14T01:00:05.000Z",
                exitCode: 137,
              },
            }),
            events: [{ kind: "session-state", seq: 1, status: "crashed" }],
          });
          await flush();
        });

        const crashCard = container.querySelector(
          '[data-testid="embed-degraded-child-crashed"]',
        )!;
        expect(crashCard).toBeTruthy();
        expect(crashCard.textContent).toContain("app_exit_nonzero");
        expect(crashCard.textContent).toContain("137");
        expect(crashCard.textContent).toContain("重新打开");
        expect(crashCard.textContent).toContain("查看日志");

        // Console tabs remain 100% responsive despite crashed child app
        const storageTab = [...container.querySelectorAll('[role="tab"]')].find(
          (el) => el.textContent.trim() === "Storage",
        ) as HTMLElement;
        await act(async () => {
          storageTab.click();
          await flush();
        });
        expect(client.storage).toHaveBeenCalled();

        const diagTab = [...container.querySelectorAll('[role="tab"]')].find(
          (el) => el.textContent.trim() === "Diagnostics",
        ) as HTMLElement;
        await act(async () => {
          diagTab.click();
          await flush();
        });
        expect(client.diagnostics).toHaveBeenCalled();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });
  },
);
