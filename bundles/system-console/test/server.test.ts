import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { IPAB_MCP_CHANNEL_NAME } from "@ipab/mcp-apps-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  createConsoleService,
  formatOverviewSummary,
  loadConsoleConfig,
  startSystemConsole,
} from "../src/server/app.js";
import {
  requireSystemConsolePort,
  type SystemConsoleHostContext,
  type SystemConsoleHostPort,
} from "../src/server/host.js";
import {
  formatBytes,
  safeLoopbackHref,
  shortCid,
  type OverviewResponse,
} from "../src/shared/model.js";

function createPairedChannels(): {
  appChannel: IpabChannel;
  hostChannel: IpabChannel;
} {
  let closed = false;
  const appMessageListeners = new Set<(message: JsonRpcMessage) => void>();
  const hostMessageListeners = new Set<(message: JsonRpcMessage) => void>();
  const appCloseListeners = new Set<(reason?: string) => void>();
  const hostCloseListeners = new Set<(reason?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of [...appCloseListeners]) listener(reason);
    for (const listener of [...hostCloseListeners]) listener(reason);
  };

  const appChannel: IpabChannel = {
    channelId: "ch-console-1",
    name: IPAB_MCP_CHANNEL_NAME,
    get closed() {
      return closed;
    },
    send(message) {
      queueMicrotask(() => {
        if (!closed) {
          for (const listener of [...hostMessageListeners]) listener(message);
        }
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      appMessageListeners.add(listener);
      return () => {
        appMessageListeners.delete(listener);
      };
    },
    onClose(listener) {
      appCloseListeners.add(listener);
      return () => {
        appCloseListeners.delete(listener);
      };
    },
    close(reason) {
      closeBoth(reason);
      return Promise.resolve();
    },
  };

  const hostChannel: IpabChannel = {
    channelId: "ch-console-1",
    name: IPAB_MCP_CHANNEL_NAME,
    get closed() {
      return closed;
    },
    send(message) {
      queueMicrotask(() => {
        if (!closed) {
          for (const listener of [...appMessageListeners]) listener(message);
        }
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      hostMessageListeners.add(listener);
      return () => {
        hostMessageListeners.delete(listener);
      };
    },
    onClose(listener) {
      hostCloseListeners.add(listener);
      return () => {
        hostCloseListeners.delete(listener);
      };
    },
    close(reason) {
      closeBoth(reason);
      return Promise.resolve();
    },
  };

  return { appChannel, hostChannel };
}

function makeFileNode(cid: string, bytes: Uint8Array): VfsNode {
  return {
    type: "file",
    cid,
    content: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

function sampleOverview(): OverviewResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-08T01:00:00.000Z",
    generation: "gen-1",
    callerRunId: "run-console",
    coverage: {
      activeRuns: "current-daemon-only",
      sessions: "session-registry-snapshot",
      history: "local-state-sqlite",
      externalProcesses: "not-enumerated",
    },
    runs: {
      value: {
        activeCount: 2,
        historySampleCount: 5,
        sessionsCount: 1,
        closeOperationsCount: 0,
      },
      source: "daemon+registry+history",
      observedAt: "2026-12-08T01:00:00.000Z",
      sampledAt: "2026-12-08T01:00:00.000Z",
      completeness: "complete",
      stale: false,
      error: null,
    },
    connections: {
      value: { total: 2, stale: 1, unhealthy: 0 },
      source: "state+hub-registry",
      observedAt: "2026-12-08T00:59:00.000Z",
      sampledAt: "2026-12-08T01:00:00.000Z",
      completeness: "complete",
      stale: true,
      error: null,
    },
    storage: {
      value: {
        cachedBytes: 2048,
        pinnedBytes: 512,
        protectedBytes: 1536,
        reclaimableBytes: null,
        ownersCount: 2,
        complete: true,
      },
      source: "ipfs-store-retention",
      observedAt: "2026-12-08T01:00:00.000Z",
      sampledAt: "2026-12-08T01:00:00.000Z",
      completeness: "complete",
      stale: false,
      error: null,
    },
    diagnostics: {
      value: {
        totalRetained: 3,
        recentConflicts: 1,
        coverageStart: "2026-12-08T00:00:00.000Z",
      },
      source: "console-diagnostics-journal",
      observedAt: "2026-12-08T00:55:00.000Z",
      sampledAt: "2026-12-08T01:00:00.000Z",
      completeness: "complete",
      stale: false,
      error: null,
    },
  };
}

function makeMockPort(): SystemConsoleHostPort {
  return {
    query: vi.fn((req: unknown) => {
      const obj = req as {
        kind: string;
        sessionId?: string;
        operationId?: string;
      };
      if (obj.kind === "overview") return Promise.resolve(sampleOverview());
      if (obj.kind === "profile") {
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          displayName: "Wei",
        });
      }
      if (obj.kind === "fsLs") {
        const fsReq = req as { identityKey?: string; path?: string };
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: fsReq.identityKey ?? "local:builtin",
          path: fsReq.path ?? "",
          cid: "bafyroot1",
          parentPath: null,
          isInsideBundle: false,
          entries: [
            {
              name: "notes-app",
              path: "notes-app",
              kind: "bundle",
              cid: "bafynotes1",
              contentLink: "ipfs://bafynotes1",
              title: "Notes App",
              description: "Markdown notes bundle",
              schemaCid: null,
              size: null,
              entryCount: 3,
              available: true,
              unavailableReason: null,
            },
          ],
          total: 1,
          truncated: false,
          nextCursor: null,
          source: "cache",
        });
      }
      if (obj.kind === "fsStat") {
        const fsReq = req as { identityKey?: string; path?: string };
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: fsReq.identityKey ?? "local:builtin",
          entry: {
            name: "notes-app",
            path: fsReq.path ?? "notes-app",
            kind: "bundle",
            cid: "bafynotes1",
            contentLink: "ipfs://bafynotes1",
            title: "Notes App",
            description: "Markdown notes bundle",
            schemaCid: null,
            size: null,
            entryCount: 3,
            available: true,
            unavailableReason: null,
          },
          source: "cache",
        });
      }
      if (obj.kind === "fsSearch") {
        const fsReq = req as {
          identityKey?: string;
          q?: string;
          limit?: number;
          offset?: number;
        };
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: fsReq.identityKey ?? "local:builtin",
          query: fsReq.q ?? "",
          scope: "entire-swarm",
          indexedAt: "2026-12-08T01:00:00.000Z",
          offset: fsReq.offset ?? 0,
          limit: fsReq.limit ?? 30,
          total: 1,
          hasMore: false,
          nextOffset: null,
          matches: [
            {
              name: "notes-app",
              path: "notes-app",
              kind: "bundle",
              cid: "bafynotes1",
              contentLink: "ipfs://bafynotes1",
              title: "Notes App",
              description: "Markdown notes bundle",
              schemaCid: null,
              size: null,
              entryCount: 3,
              available: true,
              unavailableReason: null,
            },
          ],
        });
      }
      if (obj.kind === "swarms") {
        return Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          observedAt: "2026-12-08T01:00:00.000Z",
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
              observedAt: "2026-12-08T01:00:00.000Z",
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
        });
      }
      if (obj.kind === "runs") {
        return Promise.resolve({
          snapshotVersion: 2,
          sampledAt: "2026-12-08T01:00:00.000Z",
          scope: "active",
          items: [],
          nextCursor: null,
        });
      }
      if (obj.kind === "session") {
        return Promise.resolve({
          snapshotVersion: 3,
          sampledAt: "2026-12-08T01:00:00.000Z",
          session: {
            sessionId: obj.sessionId ?? "s1",
            mode: "open",
            origin: "daemon",
            status: "active",
            runId: "r1",
            appCid: "cid-a",
            bundleCid: "cid-b",
            readOnly: false,
            webUrl: "http://127.0.0.1:4000/",
            viewUri: null,
            pid: 100,
            processAlive: true,
            revision: 1,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "sdk-report",
            sdkMetadata: null,
            candidateOutputCid: null,
            controlVersion: "cv-1",
            isSelf: false,
            allowedCloseActions: [],
          },
          recentOperations: [],
        });
      }
      if (obj.kind === "connections") {
        return Promise.resolve({
          snapshotVersion: 4,
          sampledAt: "2026-12-08T01:00:00.000Z",
          observedAt: null,
          items: [],
          nextCursor: null,
        });
      }
      if (obj.kind === "storage") {
        return Promise.resolve({
          snapshotVersion: 5,
          sampledAt: "2026-12-08T01:00:00.000Z",
          observedAt: "2026-12-08T01:00:00.000Z",
          completeness: "complete",
          storage: {
            cachedBytes: 1024,
            pinnedBytes: 256,
            protectedBytes: 768,
            reclaimableBytes: null,
            complete: true,
            incompleteReason: null,
            truncated: false,
            overlapNote: "overlap",
            reclaimableNote: "null",
            tempProtection: {
              intentRoots: 0,
              directIntentRoots: 0,
              stagedBlocks: 0,
              uniqueLocalBytes: 0,
            },
            hostBuiltin: {
              count: 2,
              names: ["swarm-explorer", "system-console"],
              totalBlockBytes: 512,
              note: "separate",
            },
            owners: [],
            nextCursor: null,
          },
        });
      }
      if (obj.kind === "diagnostics") {
        return Promise.resolve({
          snapshotVersion: 6,
          sampledAt: "2026-12-08T01:00:00.000Z",
          coverageStart: null,
          totalRetained: 0,
          items: [],
          nextCursor: null,
        });
      }
      if (obj.kind === "log") {
        return Promise.resolve({
          snapshotVersion: 7,
          sampledAt: "2026-12-08T01:00:00.000Z",
          runId: "r1",
          stream: "stdout",
          page: {
            state: "ok",
            text: "hello",
            offsetBytes: 0,
            nextOffsetBytes: null,
            totalBytes: 5,
            truncated: false,
            error: null,
          },
        });
      }
      return Promise.resolve({
        snapshotVersion: 8,
        sampledAt: "2026-12-08T01:00:00.000Z",
        operation: {
          operationId: obj.operationId ?? "op-1",
          sessionId: "s1",
          runId: "r1",
          action: "close",
          status: "completed",
          saveRequested: false,
          savedConfirmed: false,
          outputCid: null,
          candidateOutputCid: null,
          processExited: true,
          historyState: "committed",
          requestedAt: "2026-12-08T01:00:00.000Z",
          updatedAt: "2026-12-08T01:00:01.000Z",
          error: null,
        },
      });
    }),
    refresh: vi.fn(() =>
      Promise.resolve({
        sampledAt: "2026-12-08T01:00:00.000Z",
        refreshed: 1,
        failed: 0,
        connections: [],
      }),
    ),
    closePreview: vi.fn(() =>
      Promise.resolve({
        ticket: "t-1",
        expiresAt: "2026-12-08T01:01:00.000Z",
        controlVersion: "cv-1",
        target: {
          sessionId: "s1",
          runId: "r1",
          appCid: "cid-a",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 100,
          processAlive: true,
          revision: 1,
          dirty: true,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [],
        warnings: [],
      }),
    ),
    closeCommit: vi.fn(() =>
      Promise.resolve({
        operationId: "op-1",
        sessionId: "s1",
        runId: "r1",
        action: "save",
        status: "completed",
        saveRequested: true,
        savedConfirmed: true,
        outputCid: "cid-out",
        candidateOutputCid: "cid-out",
        processExited: true,
        historyState: "committed",
        requestedAt: "2026-12-08T01:00:00.000Z",
        updatedAt: "2026-12-08T01:00:01.000Z",
        error: null,
      }),
    ),
    embedOpen: vi.fn((req: unknown) => {
      const obj = req as { kind?: string; sessionId?: string };
      return Promise.resolve({
        embedId: "emb_00000000000000000000000000000001",
        childSessionId: obj.sessionId ?? "s2",
        attachMode: obj.kind === "session" ? "attach" : "ephemeral_spawn",
        status: "active",
        readOnly: false,
        uiKind: "mcp-app",
        viewUri: "ui://app/main",
        frameUrl: "http://127.0.0.1:41234/ui/r/bafyassets/index.html",
        embedShellUrl:
          "http://127.0.0.1:41234/ui/sessions/s2/embed?embedToken=tok",
        webUrl: "http://127.0.0.1:41234/ui/sessions/s2",
        prefersBorder: false,
      });
    }),
    embedDetach: vi.fn((req: unknown) => {
      const obj = req as { embedId?: string };
      return Promise.resolve({
        embedId: obj.embedId ?? "emb_00000000000000000000000000000001",
        childSessionId: "s2",
        outcome: { kind: "detached" },
      });
    }),
    embedRpc: vi.fn((req: unknown) => {
      const obj = req as {
        embedId?: string;
        payload?: { id?: string | number | null };
      };
      return Promise.resolve({
        embedId: obj.embedId ?? "emb_00000000000000000000000000000001",
        payload: {
          jsonrpc: "2.0",
          id: obj.payload?.id ?? 1,
          result: { ok: true },
        },
      });
    }),
    embedEvents: vi.fn((req: unknown) => {
      const obj = req as { embedId?: string; afterSeq?: number };
      return Promise.resolve({
        embedId: obj.embedId ?? "emb_00000000000000000000000000000001",
        seq: (obj.afterSeq ?? 0) + 1,
        snapshot: {
          sessionId: "s2",
          mode: "open",
          status: "active",
          target: null,
          bundleCid: "bafy_v1",
          appCid: "cid-a",
          readOnly: false,
          confirmedCid: "bafy_v1",
          dirty: false,
          pendingDraft: null,
          webUrl: "http://127.0.0.1:41234/ui/sessions/s2",
          viewUri: "ui://app/main",
          preferredViewUri: "ui://app/main",
          views: [],
          updatedAt: "2026-12-08T01:00:01.000Z",
        },
        events: [],
      });
    }),
  };
}

describe("System Console model and server handlers", { tags: ["unit"] }, () => {
  it.each([
    { abiVersion: 0, capabilities: new Set<string>(), code: "ABI_UNSUPPORTED" },
    {
      abiVersion: 1,
      capabilities: new Set<string>(),
      code: "CHANNEL_UNSUPPORTED",
    },
  ])(
    "rejects unsupported runtime capabilities before reading config: $code",
    async ({ abiVersion, capabilities, code }) => {
      const get = vi.fn<SystemConsoleHostContext["get"]>();
      await expect(
        startSystemConsole({
          abiVersion,
          capabilities,
          appCid: "fixture",
          get,
          put: vi.fn(),
          openChannel: vi.fn(),
        }),
      ).rejects.toMatchObject({ code });
      expect(get).not.toHaveBeenCalled();
    },
  );

  it("formats bytes, shortens CIDs, validates loopback URLs, and builds overview text", () => {
    expect(formatBytes(null)).toBe("unknown");
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(2048)).toBe("2.00 KiB");
    expect(formatBytes(15 * 1024 * 1024)).toBe("15.0 MiB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MiB");
    expect(shortCid(null)).toBe("—");
    expect(shortCid("short-cid")).toBe("short-cid");
    expect(
      shortCid("bafybeigppzkbrmf56wujffnqkzq3xyxknyvx6hxbxcwd4eylyuovh4k2cm"),
    ).toContain("…");

    expect(safeLoopbackHref("http://127.0.0.1:41234/")).toBe(
      "http://127.0.0.1:41234/",
    );
    expect(safeLoopbackHref("https://evil.example.com/")).toBeNull();
    expect(safeLoopbackHref("http://user:pass@127.0.0.1:4000/")).toBeNull();
    expect(safeLoopbackHref("javascript:alert(1)")).toBeNull();

    const summary = formatOverviewSummary(
      sampleOverview(),
      "http://127.0.0.1:41234/",
    );
    expect(summary).toContain("IPAB System Console");
    expect(summary).toContain("reclaimable unknown");
    expect(summary).toContain("http://127.0.0.1:41234/");

    const degraded = sampleOverview();
    const unavailableSummary = formatOverviewSummary({
      ...degraded,
      runs: {
        ...degraded.runs,
        value: null,
        error: { code: "E", message: "r-err" },
      },
      connections: { ...degraded.connections, value: null, error: null },
      storage: {
        ...degraded.storage,
        value: null,
        error: { code: "E", message: "s-err" },
      },
      diagnostics: { ...degraded.diagnostics, value: null, error: null },
    });
    expect(unavailableSummary).toContain("r-err");
    expect(unavailableSummary).toContain("s-err");
    expect(unavailableSummary).toContain("unavailable (unknown)");
  });

  it("rejects missing host systemConsole port", () => {
    expect(() =>
      requireSystemConsolePort({
        abiVersion: 1,
        appCid: "bafkreiapp",
        capabilities: new Set(["channels"]),
        get: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        openChannel: () => Promise.reject(new Error("unused")),
      }),
    ).toThrow(/context\.systemConsole/);
  });

  it("preserves individual source errors while using unknown only for missing diagnostics", () => {
    const overview = sampleOverview();
    const summary = formatOverviewSummary({
      ...overview,
      runs: { ...overview.runs, value: null, error: null },
      connections: {
        ...overview.connections,
        value: null,
        error: { code: "OFFLINE", message: "Connection state unavailable" },
      },
      storage: { ...overview.storage, value: null, error: null },
      diagnostics: {
        ...overview.diagnostics,
        value: null,
        error: {
          code: "READ_FAILED",
          message: "Diagnostic journal unreadable",
        },
      },
    });
    expect(summary).toContain(
      "Connections: unavailable (Connection state unavailable)",
    );
    expect(summary).toContain(
      "Diagnostics: unavailable (Diagnostic journal unreadable)",
    );
    expect(summary).toContain("Runs & Sessions: unavailable (unknown)");
    expect(summary).toContain("Storage: unavailable (unknown)");
  });
});

describe(
  "System Console service & config bootstrap (mock)",
  { tags: ["mock"] },
  () => {
    it("dispatches every domain operation through the shared console service", async () => {
      const port = makeMockPort();
      const service = createConsoleService(port);
      const signal = new AbortController().signal;

      expect(await service.overview(signal)).toMatchObject({
        generation: "gen-1",
      });
      expect(await service.swarms(signal)).toMatchObject({
        defaultResolution: { status: "resolved", identityKey: "local:builtin" },
      });
      expect(
        await service.runs({ scope: "active", limit: 10 }, signal),
      ).toMatchObject({
        scope: "active",
      });
      expect(await service.session({ sessionId: "s1" }, signal)).toMatchObject({
        session: { sessionId: "s1" },
      });
      expect(await service.connections({}, signal)).toMatchObject({
        items: [],
      });
      expect(await service.storage({}, signal)).toMatchObject({
        completeness: "complete",
      });
      expect(await service.diagnostics({}, signal)).toMatchObject({
        totalRetained: 0,
      });
      expect(
        await service.log({ runId: "r1", stream: "stdout" }, signal),
      ).toMatchObject({ runId: "r1" });
      expect(await service.refresh({}, signal)).toMatchObject({
        refreshed: 1,
      });
      expect(
        await service.closePreview({ sessionId: "s1", action: "save" }, signal),
      ).toMatchObject({ ticket: "t-1" });
      expect(
        await service.closeCommit(
          { ticket: "t-1", expectedControlVersion: "cv-1", confirmed: true },
          signal,
        ),
      ).toMatchObject({ status: "completed", savedConfirmed: true });
      expect(
        await service.closeStatus({ operationId: "op-1" }, signal),
      ).toMatchObject({ operation: { operationId: "op-1" } });
    });

    it("loads and hashes static Console config resource without user business input (TC-12)", async () => {
      const configBytes = new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "overview",
        }),
      );
      const context: SystemConsoleHostContext = {
        abiVersion: 1,
        appCid: "bafkreiappcid",
        capabilities: new Set(["channels"]),
        get: (_root, path) => {
          if (path !== "resources/console-config.json") {
            return Promise.reject(new Error(`Missing ${String(path)}`));
          }
          return Promise.resolve(makeFileNode("bafkreiconfig", configBytes));
        },
        put: () => Promise.reject(new Error("unused")),
        openChannel: () => Promise.reject(new Error("unused")),
        systemConsole: makeMockPort(),
      };
      const loaded = await loadConsoleConfig(context);
      expect(loaded.config.title).toBe("IPAB System Console");
      expect(loaded.configCid.startsWith("bafkrei")).toBe(true);

      // Abort immediately before startup completes rejects cleanly without creating outputs
      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      await expect(
        startSystemConsole(context, {
          signal: aborted.signal,
        }),
      ).rejects.toThrow();
    });
  },
);

describe("System Console entrypoint (mock)", { tags: ["mock"] }, () => {
  it("starts console from global ipab context", async () => {
    vi.resetModules();
    const prevArgv = [...process.argv];
    const prevExitCode = process.exitCode;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.argv = ["node", "app.cjs", "--no-open"];
      (globalThis as Record<string, unknown>).ipab = {
        abiVersion: 1,
        appCid: "bafkreiapp",
        capabilities: new Set(["channels"]),
        get: () => Promise.reject(new Error("expected-stop")),
        put: () => Promise.reject(new Error("unused")),
        openChannel: () => Promise.reject(new Error("unused")),
      };
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(errSpy).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>).ipab;
      process.argv = prevArgv;
      process.exitCode = prevExitCode;
      errSpy.mockRestore();
    }
  });
});

describe(
  "System Console live MCP server over ipab.mcp channel (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    it("serves all 11 MCP tools plus ui://ipab/system-console over ipab.mcp channel (TC-10 & TC-12)", async () => {
      const configBytes = new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "overview",
        }),
      );
      const mcpHtml = new TextEncoder().encode(
        "<!doctype html><html><body><div id='console'>MCP</div></body></html>",
      );
      const port = makeMockPort();
      const { appChannel, hostChannel } = createPairedChannels();
      const openChannel = vi.fn(() => Promise.resolve(appChannel));
      const context: SystemConsoleHostContext = {
        abiVersion: 1,
        appCid: "bafybeigppzkbrmf56wujffnqkzq3xyxknyvx6hxbxcwd4eylyuovh4k2cm",
        capabilities: new Set(["channels"]),
        get: (_root, path) => {
          const map: Record<string, Uint8Array> = {
            "resources/console-config.json": configBytes,
            "resources/mcp/console.html": mcpHtml,
          };
          const bytes = path ? map[path] : undefined;
          if (!bytes)
            return Promise.reject(
              new Error(`Missing resource: ${String(path)}`),
            );
          return Promise.resolve(makeFileNode("bafkreiresource", bytes));
        },
        put: () => Promise.reject(new Error("unused")),
        openChannel,
        systemConsole: port,
      };

      const pendingRpc = new Map<
        number,
        (msg: Record<string, unknown>) => void
      >();
      const unsubHost = hostChannel.onMessage((message) => {
        const id = message["id"];
        if (typeof id === "number" && pendingRpc.has(id)) {
          const resolve = pendingRpc.get(id)!;
          pendingRpc.delete(id);
          resolve(message);
        }
      });

      const mcpRequest = (method: string, params: unknown, id: number) =>
        new Promise<{ result?: Record<string, unknown>; error?: unknown }>(
          (resolve) => {
            pendingRpc.set(id, (msg) => {
              resolve(msg);
            });
            void hostChannel.send({ jsonrpc: "2.0", id, method, params });
          },
        );

      const controller = new AbortController();
      const serverTask = startSystemConsole(context, {
        signal: controller.signal,
      }).catch(() => {});

      try {
        await vi.waitFor(
          () => {
            expect(openChannel).toHaveBeenCalledWith(
              IPAB_MCP_CHANNEL_NAME,
              expect.anything(),
            );
          },
          { timeout: 10_000 },
        );

        const init = await mcpRequest(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
          1,
        );
        expect(init.result).toBeTruthy();

        await hostChannel.send({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });

        const resRead = await mcpRequest(
          "resources/read",
          { uri: "ui://ipab/system-console" },
          2,
        );
        expect(JSON.stringify(resRead.result)).toContain("MCP");
        const readResult = resRead.result as {
          contents: Array<{ _meta?: { ui?: { assetEntry?: string } } }>;
        };
        expect(readResult.contents[0]?._meta?.ui?.assetEntry).toBe(
          "console.html",
        );

        // Verify registered tool list contains console_swarms, console_refresh, and US-01 read-only FS/profile tools (TC-04 & TC-06)
        const toolsList = await mcpRequest("tools/list", {}, 3);
        const tools =
          (toolsList.result?.tools as
            | Array<{
                name: string;
                annotations?: {
                  readOnlyHint?: boolean;
                  destructiveHint?: boolean;
                  idempotentHint?: boolean;
                  openWorldHint?: boolean;
                };
              }>
            | undefined) ?? [];
        const toolNames = tools.map((t) => t.name);
        expect(toolNames).toContain("console_swarms");
        expect(toolNames).toContain("console_refresh");
        expect(toolNames).not.toContain("console_set_default_swarm");

        for (const us01Tool of [
          "console_profile",
          "console_fs_ls",
          "console_fs_stat",
          "console_fs_search",
        ]) {
          const found = tools.find((t) => t.name === us01Tool);
          expect(found, `tool ${us01Tool} should be registered`).toBeTruthy();
          expect(found?.annotations).toMatchObject({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          });
        }

        // Call all 16 domain tools
        const toolCalls: Array<[string, Record<string, unknown>]> = [
          ["console_overview", {}],
          ["console_swarms", {}],
          ["console_profile", {}],
          ["console_fs_ls", { identityKey: "local:builtin", path: "" }],
          [
            "console_fs_stat",
            { identityKey: "local:builtin", path: "notes-app" },
          ],
          [
            "console_fs_search",
            {
              identityKey: "local:builtin",
              q: "notes",
              entryKind: "bundle",
              limit: 20,
              offset: 0,
            },
          ],
          ["console_runs", { scope: "all" }],
          ["console_runs", { scope: "active" }],
          ["console_runs", { scope: "attention" }],
          ["console_runs", { scope: "history" }],
          ["console_runs", {}],
          ["console_session", { sessionId: "s1" }],
          ["console_connections", {}],
          ["console_storage", {}],
          ["console_diagnostics", {}],
          ["console_log", { runId: "r1", stream: "stdout" }],
          ["console_refresh", {}],
          [
            "console_refresh",
            { identityKeys: ["hub:https://hub.example:owner1:swarm1"] },
          ],
          ["console_refresh", { targets: ["team"] }],
          ["console_close_preview", { sessionId: "s1", action: "save" }],
          [
            "console_close_commit",
            {
              ticket: "t-1",
              expectedControlVersion: "cv-1",
              confirmed: true,
            },
          ],
          ["console_close_status", { operationId: "op-1" }],
        ];
        let rpcId = 10;
        for (const [name, args] of toolCalls) {
          const res = await mcpRequest(
            "tools/call",
            { name, arguments: args },
            rpcId++,
          );
          expect(res.result?.isError).not.toBe(true);
          expect(res.result?.structuredContent).toBeTruthy();
        }

        // Cover unnamed profile, truncated ls, and hasMore search text summaries
        // TC-05: console_runs rejects invalid scope and forwards omitted scope as "active"
        expect(port.query).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "runs", scope: "all" }),
          expect.anything(),
        );
        expect(port.query).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "runs", scope: "active" }),
          expect.anything(),
        );
        const invalidRuns = await mcpRequest(
          "tools/call",
          { name: "console_runs", arguments: { scope: "invalid" } },
          rpcId++,
        );
        expect(
          Boolean(invalidRuns.error) || invalidRuns.result?.isError === true,
        ).toBe(true);

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-08T01:00:00.000Z",
          displayName: null,
        });
        const unnamedProf = await mcpRequest(
          "tools/call",
          { name: "console_profile", arguments: {} },
          rpcId++,
        );
        expect(JSON.stringify(unnamedProf.result)).toContain("(unnamed)");

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          path: "",
          cid: "bafyroot1",
          parentPath: null,
          isInsideBundle: false,
          entries: [],
          total: 5,
          truncated: true,
          nextCursor: "c1",
          source: "cache",
        });
        const truncLs = await mcpRequest(
          "tools/call",
          {
            name: "console_fs_ls",
            arguments: { identityKey: "local:builtin", path: "" },
          },
          rpcId++,
        );
        expect(JSON.stringify(truncLs.result)).toContain("(truncated)");

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          query: "a",
          scope: "entire-swarm",
          indexedAt: null,
          offset: 0,
          limit: 10,
          total: 20,
          hasMore: true,
          nextOffset: 10,
          matches: [],
        });
        const moreSearch = await mcpRequest(
          "tools/call",
          {
            name: "console_fs_search",
            arguments: { identityKey: "local:builtin", q: "a" },
          },
          rpcId++,
        );
        expect(JSON.stringify(moreSearch.result)).toContain("(more available)");

        // Verify strict Zod schema rejection for TC-06 without forwarding to port.query
        const queryCallsBeforeInvalid = vi.mocked(port.query).mock.calls.length;
        const invalidCases: Array<[string, Record<string, unknown>]> = [
          ["console_profile", { extra: true }],
          ["console_fs_ls", { path: "" }], // missing identityKey
          ["console_fs_ls", { identityKey: "local:builtin", limit: 201 }], // limit > 200
          ["console_fs_ls", { identityKey: "local:builtin", extra: 1 }], // unknown key
          ["console_fs_stat", { identityKey: "local:builtin" }], // missing path
          ["console_fs_stat", { identityKey: "local:builtin", path: "" }], // empty path
          [
            "console_fs_stat",
            { identityKey: "local:builtin", path: "a", extra: 1 },
          ],
          ["console_fs_search", { identityKey: "local:builtin", q: "" }], // empty q
          [
            "console_fs_search",
            { identityKey: "local:builtin", q: "a", limit: 101 },
          ], // limit > 100
          [
            "console_fs_search",
            { identityKey: "local:builtin", q: "a", offset: -1 },
          ], // negative offset
          [
            "console_fs_search",
            { identityKey: "local:builtin", q: "a", unknownField: "x" },
          ],
        ];
        for (const [name, args] of invalidCases) {
          const invalidRes = await mcpRequest(
            "tools/call",
            { name, arguments: args },
            rpcId++,
          );
          expect(
            invalidRes.error ?? invalidRes.result?.isError,
            `expected ${name} with ${JSON.stringify(args)} to fail validation`,
          ).toBeTruthy();
        }
        expect(vi.mocked(port.query).mock.calls.length).toBe(
          queryCallsBeforeInvalid,
        );

        // Reject unknown/write params on console_swarms and invalid identityKeys on console_refresh (TC-04)
        const invalidSwarms = await mcpRequest(
          "tools/call",
          { name: "console_swarms", arguments: { setDefault: "team" } },
          rpcId++,
        );
        expect(
          invalidSwarms.error ?? invalidSwarms.result?.isError,
        ).toBeTruthy();

        const invalidRefresh = await mcpRequest(
          "tools/call",
          {
            name: "console_refresh",
            arguments: {
              identityKeys: Array.from({ length: 65 }, (_, i) => `hub:${i}`),
            },
          },
          rpcId++,
        );
        expect(
          invalidRefresh.error ?? invalidRefresh.result?.isError,
        ).toBeTruthy();

        // Reject unconfirmed close commit via schema validation
        const unconfirmed = await mcpRequest(
          "tools/call",
          {
            name: "console_close_commit",
            arguments: {
              ticket: "t-1",
              expectedControlVersion: "cv-1",
              confirmed: false,
            },
          },
          rpcId++,
        );
        expect(unconfirmed.error ?? unconfirmed.result?.isError).toBeTruthy();

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 99,
          sampledAt: "2026-12-08T01:00:00.000Z",
          runId: "r1",
          stream: "stderr",
          page: {
            state: "missing",
            text: "",
            offsetBytes: 0,
            nextOffsetBytes: null,
            totalBytes: null,
            truncated: false,
            error: null,
          },
        });
        const missingLog = await mcpRequest(
          "tools/call",
          { name: "console_log", arguments: { runId: "r1", stream: "stderr" } },
          rpcId++,
        );
        expect(JSON.stringify(missingLog.result)).toContain("is missing");

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 100,
          sampledAt: "2026-12-08T01:00:00.000Z",
          runId: "r1",
          stream: "stdout",
          page: {
            state: "ok",
            text: "",
            offsetBytes: 0,
            nextOffsetBytes: null,
            totalBytes: 0,
            truncated: false,
            error: null,
          },
        });
        const emptyLog = await mcpRequest(
          "tools/call",
          { name: "console_log", arguments: { runId: "r1", stream: "stdout" } },
          rpcId++,
        );
        expect(JSON.stringify(emptyLog.result)).toContain("(empty log page)");

        vi.mocked(port.query).mockResolvedValueOnce({
          snapshotVersion: 101,
          sampledAt: "2026-12-08T01:00:00.000Z",
          session: {
            sessionId: "s-unknown",
            mode: "exec",
            origin: "cli",
            status: "detached",
            runId: null,
            appCid: null,
            bundleCid: null,
            readOnly: true,
            webUrl: null,
            viewUri: null,
            pid: null,
            processAlive: null,
            revision: null,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "none",
            sdkMetadata: null,
            candidateOutputCid: null,
            controlVersion: "cv-u",
            isSelf: false,
            allowedCloseActions: [],
          },
          recentOperations: [],
        });
        const unknownRevSession = await mcpRequest(
          "tools/call",
          { name: "console_session", arguments: { sessionId: "s-unknown" } },
          rpcId++,
        );
        expect(JSON.stringify(unknownRevSession.result)).toContain(
          "revision=unknown",
        );
      } finally {
        unsubHost();
        controller.abort();
        await serverTask;
      }
    });
  },
);
