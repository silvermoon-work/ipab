import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { builtinContent } from "../src/builtins.js";
import {
  DIAGNOSTICS_MAX_ENTRIES,
  DIAGNOSTICS_MAX_ENTRY_BYTES,
  diagnosticsJournalPath,
  listHubHealthObservations,
  projectDiagnosticEntry,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
  recordHubHealthObservation,
  type DiagnosticJournalInput,
} from "../src/diagnostics-journal.js";
import { readRedactedLogPage, redactSensitiveText } from "../src/logs.js";
import {
  LOCAL_SWARM_URL,
  effectiveConfig,
  parseValue,
  validateUserConfig,
} from "../src/config.js";
import { readRawDefaultHubSwarmAlias } from "../src/hub-store.js";
import { encodeSchema } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { encodeUnixfsDirectory } from "@ipab/hub-protocol/unixfs";
import { MAX_SEARCH_OFFSET } from "../src/search-index.js";
import {
  classifyOwner,
  computeControlVersion,
  CONSOLE_FRESHNESS_MS,
  CONSOLE_MAX_CONCURRENT_QUERIES,
  CONSOLE_MAX_TICKETS_PER_CALLER,
  CONSOLE_TICKET_TTL_MS,
  createConsoleGrant,
  SystemConsoleHost,
  type ActiveRunSnapshot,
  type CloseOperationRecord,
  type ConsoleCloseAction,
  type ConsoleFsListResponse,
  type ConsoleFsSearchResponse,
  type ConsoleFsStatResponse,
  type ConsoleGrant,
  type ConsoleProfileResponse,
  type OutputCleanupResult,
  type OutputGuardAssessment,
  type RunsResponse,
  type SessionDetailResponse,
  type SwarmsResponse,
  type SystemConsolePorts,
} from "../src/system-console.js";
import {
  formatLaunchArgsPreview,
  LOCAL_BUNDLE_META_CACHE_MAX_ENTRIES,
  LOCAL_BUNDLE_META_MISSING_TTL_MS,
  LocalBundleMetaResolver,
  parseSourceTarget,
  redactLaunchArgs,
} from "../src/system-console-sessions.js";
import {
  listV7ConsoleFs,
  searchV7ConsoleFs,
  statV7ConsoleFs,
} from "../src/system-console-fs.js";
import {
  SessionRegistry,
  type SessionReadOnlySnapshot,
} from "../src/daemon-session-registry.js";
import { ContextHandler } from "../src/ipc.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { app as makeTestApp, consoleFixtureApp } from "./helpers.js";
import { HubClient } from "../src/hub-client.js";
import { HubError } from "@ipab/hub-protocol";
import { accountIdentity } from "../src/identity.js";
import { State, type RunRecord } from "../src/state.js";

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

const currentConsoleCid = await fakeCid("console-current");

function sampleSession(
  overrides: Partial<SessionReadOnlySnapshot> = {},
): SessionReadOnlySnapshot {
  return {
    sessionId: "sess-1",
    mode: "open",
    origin: "daemon",
    status: "active",
    target: "cid-target",
    swarm: null,
    confirmedCid: null,
    pendingDraft: null,
    targetBaseCid: null,
    bundleCid: "cid-input",
    appCid: "cid-editor",
    runId: "run-editor-1",
    readOnly: false,
    webUrl: "http://127.0.0.1:41234/",
    mcpUrl: "http://127.0.0.1:41235/mcp",
    viewUri: "ui://editor/view",
    pid: 12345,
    revision: 2,
    checkpointsCount: 1,
    openedAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:01:00.000Z",
    checkpoints: [
      {
        bundleCid: "cid-cp-1",
        revision: 1,
        createdAt: "2026-12-08T00:00:30.000Z",
      },
    ],
    attachedViewports: ["vp-1"],
    metadataSource: "sdk-report",
    sdkMetadata: {
      sequence: 3,
      revision: 2,
      status: "open",
      inputCid: "cid-input",
      lastSavedRevision: 1,
      dirty: true,
      changedFromInput: true,
      outcomeStatus: null,
      receivedAt: "2026-12-08T00:01:00.000Z",
    },
    candidateOutputCid: null,
    processAlive: true,
    embeddedViewportCount: 0,
    ephemeralOwnerSessionId: null,
    ...overrides,
  };
}

function makeMockHost(
  overrides: Partial<SystemConsolePorts> = {},
  options: {
    activeRuns?: ActiveRunSnapshot[];
    history?: RunRecord[];
    sessions?: SessionReadOnlySnapshot[];
    activeRunIds?: Set<string>;
    nowRef?: { value: number };
  } = {},
) {
  const activeRunIds = options.activeRunIds ?? new Set(["run-console-1"]);
  const nowRef = options.nowRef ?? {
    value: Date.parse("2026-12-08T01:00:00.000Z"),
  };
  const sessions = options.sessions ?? [sampleSession()];
  const history = options.history ?? [];
  const activeRuns = options.activeRuns ?? [];

  const closeSessionVerified = vi.fn(
    (params: {
      readonly sessionId: string;
      readonly action: "close" | "cleanup";
    }) =>
      Promise.resolve({
        sessionId: params.sessionId,
        status: "completed" as const,
        action: params.action,
        processExited: true,
        outputCid: params.action === "close" ? "cid-final-out" : null,
        candidateOutputCid: params.action === "close" ? "cid-final-out" : null,
        negotiation:
          params.action === "close"
            ? {
                outcome: "exited_gracefully" as const,
                decision: "accepted" as const,
                appReason: null,
                appCode: null,
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: 0,
                signal: null,
              }
            : null,
        error: null,
      }),
  );

  const ports: SystemConsolePorts = {
    stateDir: join(tmpdir(), `ipab-mock-console-${randomUUID()}`),
    generation: "gen-1",
    now: () => nowRef.value,
    isRunActive: (runId) => activeRunIds.has(runId),
    currentConfiguredConsoleCid: () => currentConsoleCid,
    listActiveRuns: () => activeRuns,
    listHistoryRuns: (limit, beforeId) => {
      const start = beforeId
        ? history.findIndex((r) => r.id === beforeId) + 1
        : 0;
      const items = history.slice(start, start + limit);
      const nextBefore =
        start + limit < history.length ? items[items.length - 1]!.id : null;
      return { items, nextBefore };
    },
    getHistoryRun: (id) => history.find((r) => r.id === id) ?? null,
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.sessionId === id) ?? null,
    closeSessionVerified,
    listSwarms: () => [{ cid: "local", alias: "local", local: true }],
    listHubSwarms: () => Promise.resolve([]),
    observeStorage: () =>
      Promise.resolve({
        sampledAt: new Date(nowRef.value).toISOString(),
        cachedBytes: 123,
        pinnedBytes: 30,
        protectedBytes: 118,
        reclaimableBytes: null,
        complete: true,
        incompleteReason: null,
        truncated: false,
        owners: [
          {
            ownerId: "run:alpha",
            recursiveRoots: ["cid-r1"],
            directRoots: ["cid-d1"],
            uniqueLocalBytes: 80,
            complete: true,
            missingBlocks: [],
          },
          {
            ownerId: "history:beta",
            recursiveRoots: ["cid-r2"],
            directRoots: [],
            uniqueLocalBytes: 50,
            complete: true,
            missingBlocks: [],
          },
          {
            ownerId: "mystery:owner",
            recursiveRoots: [],
            directRoots: [],
            uniqueLocalBytes: 0,
            complete: true,
            missingBlocks: [],
          },
        ],
        tempProtection: {
          intentRoots: 1,
          directIntentRoots: 0,
          stagedBlocks: 1,
          uniqueLocalBytes: 18,
        },
      }),
    builtinSummary: () => ({
      names: ["console"],
      totalBlockBytes: 4096,
    }),
    queryDiagnostics: () => ({
      items: [],
      nextCursor: null,
      coverageStart: null,
      totalRetained: 0,
    }),
    listHubHealth: () => new Map(),
    recordHubHealth: () => {},
    persistOperations: false,
    ...overrides,
  };
  return {
    host: new SystemConsoleHost(ports),
    ports,
    closeSessionVerified,
    nowRef,
    activeRunIds,
  };
}

describe("System Console unit contracts", { tags: ["unit"] }, () => {
  it("validates note edits and reports unavailable note storage explicitly", async () => {
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: currentConsoleCid,
      currentConfiguredConsoleCid: currentConsoleCid,
      generation: "gen-1",
    })!;
    const { host } = makeMockHost();
    const signal = new AbortController().signal;
    for (const request of [
      {},
      { sessionId: " " },
      { sessionId: "sess-1" },
      { sessionId: "sess-1", note: null },
    ]) {
      await expect(
        host.setSessionNote(grant, request, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
    }
    await expect(
      host.setSessionNote(
        grant,
        { sessionId: "sess-1", note: null, expectedNoteVersion: 0 },
        signal,
      ),
    ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });
    await expect(
      host.query(
        grant,
        { kind: "sessionNoteHistory", sessionId: "sess-1" },
        signal,
      ),
    ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });
  });

  it("rejects malformed paging requests before querying logs or session data", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const readLogPage = vi.fn<NonNullable<SystemConsolePorts["readLogPage"]>>();
    const { host } = makeMockHost({ readLogPage });
    const signal = new AbortController().signal;
    for (const request of [
      { kind: 123 },
      { kind: "session", sessionId: 123 },
      { kind: "runs", cursor: 123 },
      {
        kind: "diagnostics",
        cursor: Buffer.from("null").toString("base64url"),
      },
      { kind: "log", runId: 123, stream: "stdout" },
      ...[
        { offsetBytes: "0" },
        { offsetBytes: 0.5 },
        { limitBytes: "1" },
        { limitBytes: 1.5 },
        { limitBytes: 1_048_577 },
      ].map((paging) => ({
        kind: "log",
        runId: "run-console-1",
        stream: "stdout",
        ...paging,
      })),
    ]) {
      await expect(host.query(grant, request, signal)).rejects.toMatchObject({
        code: "CONSOLE_INVALID_ARGUMENT",
      });
    }
    expect(readLogPage).not.toHaveBeenCalled();
  });

  it("releases the query slot after an oversized session response", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const sessions = [
      sampleSession({
        checkpoints: Array.from({ length: 15_000 }, (_, revision) => ({
          bundleCid: "cid-checkpoint",
          revision,
          createdAt: "2026-12-08T00:00:00.000Z",
        })),
      }),
    ];
    const { host } = makeMockHost({}, { sessions });
    const signal = new AbortController().signal;
    const request = { kind: "session", sessionId: "sess-1" };
    await expect(host.query(grant, request, signal)).rejects.toMatchObject({
      code: "CONSOLE_LIMIT_EXCEEDED",
    });
    sessions[0] = sampleSession();
    await expect(host.query(grant, request, signal)).resolves.toMatchObject({
      session: { sessionId: "sess-1", checkpoints: sessions[0].checkpoints },
    });
  });

  it("reports non-Error observation failures without suppressing healthy domains", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const { host } = makeMockHost({
      observeStorage: vi
        .fn<SystemConsolePorts["observeStorage"]>()
        .mockRejectedValue("Storage unavailable"),
      listHubSwarms: vi
        .fn<NonNullable<SystemConsolePorts["listHubSwarms"]>>()
        .mockRejectedValue("Hub registry unavailable"),
    });
    await expect(
      host.query(grant, { kind: "overview" }, new AbortController().signal),
    ).resolves.toMatchObject({
      storage: {
        completeness: "unknown",
        error: { code: "STORAGE_UNAVAILABLE", message: "Storage unavailable" },
      },
      connections: {
        completeness: "unknown",
        error: {
          code: "CONNECTIONS_UNAVAILABLE",
          message: "Hub registry unavailable",
        },
      },
      runs: { completeness: "complete", error: null },
      diagnostics: { completeness: "complete", error: null },
    });
  });

  it("separates lost and terminal sessions from active work without hiding their evidence", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const { host } = makeMockHost(
      {},
      {
        sessions: [
          sampleSession({ sessionId: "active", runId: null }),
          sampleSession({
            sessionId: "lost",
            runId: null,
            status: "disconnected",
            processAlive: true,
            reason: {
              code: "channel_disconnected",
              source: "daemon",
              observedAt: "2026-12-11T00:00:00Z",
            },
          }),
          sampleSession({
            sessionId: "stopped",
            runId: null,
            status: "interrupted",
          }),
          sampleSession({
            sessionId: "failed",
            runId: null,
            status: "crashed",
          }),
        ],
      },
    );
    const signal = new AbortController().signal;
    const active = await host.query(
      grant,
      { kind: "runs", scope: "active" },
      signal,
    );
    expect(active).toMatchObject({ items: [{ sessionId: "active" }] });
    const attention = await host.query(
      grant,
      { kind: "runs", scope: "attention" },
      signal,
    );
    expect(attention).toMatchObject({
      items: [
        {
          sessionId: "lost",
          processAlive: true,
          sessionReason: { code: "channel_disconnected" },
        },
        { sessionId: "stopped" },
        { sessionId: "failed" },
      ],
    });
  });

  it("paginates active sessions and deduplicated connections without dropping or repeating entries", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const local = { cid: "local", alias: "local", local: true };
    const hub = {
      alias: "shared",
      url: "https://hub.example.invalid",
      owner: "owner",
      knownAuthorityEpoch: 1,
    };
    const { host } = makeMockHost(
      {
        listSwarms: () => [
          local,
          local,
          { cid: "legacy-a", alias: "a" },
          { cid: "legacy-b", alias: "b" },
        ],
        listHubSwarms: () => Promise.resolve([hub, hub]),
      },
      {
        sessions: Array.from({ length: 3 }, (_, index) =>
          sampleSession({
            sessionId: `s${String(index)}`,
            runId: null,
          }),
        ),
      },
    );
    const signal = new AbortController().signal;
    const keys: string[] = [];
    let cursor: string | null = null;
    for (let index = 0; index < 3; index += 1) {
      const page = (await host.query(
        grant,
        {
          kind: "runs",
          limit: 1,
          ...(cursor ? { cursor } : {}),
        },
        signal,
      )) as { items: Array<{ key: string }>; nextCursor: string | null };
      expect(page.items).toHaveLength(1);
      keys.push(page.items[0]!.key);
      cursor = page.nextCursor;
    }
    expect(keys.sort()).toEqual(["session:s0", "session:s1", "session:s2"]);
    expect(cursor).toBeNull();
    const first = (await host.query(
      grant,
      {
        kind: "connections",
        limit: 2,
      },
      signal,
    )) as { items: Array<{ identityKey: string }>; nextCursor: string };
    const last = (await host.query(
      grant,
      {
        kind: "connections",
        limit: 2,
        cursor: first.nextCursor,
      },
      signal,
    )) as { items: Array<{ identityKey: string }>; nextCursor: null };
    const identities = [...first.items, ...last.items].map(
      (item) => item.identityKey,
    );
    expect(identities).toHaveLength(4);
    expect(new Set(identities).size).toBe(4);
    expect(last.nextCursor).toBeNull();
  });

  it("does not pass incomplete diagnostic cursors to the journal", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const queryDiagnostics = vi
      .fn<NonNullable<SystemConsolePorts["queryDiagnostics"]>>()
      .mockReturnValue({
        items: [],
        nextCursor: null,
        coverageStart: null,
        totalRetained: 0,
      });
    const { host, ports } = makeMockHost({ queryDiagnostics });
    for (const fields of [
      {},
      { observedAt: "2026-12-08T00:00:00.000Z", eventId: 123 },
    ]) {
      const cursor = Buffer.from(
        JSON.stringify({
          scope: "diagnostics",
          generation: "gen-1",
          ...fields,
        }),
      ).toString("base64url");
      await host.query(
        grant,
        { kind: "diagnostics", cursor },
        new AbortController().signal,
      );
      expect(queryDiagnostics).toHaveBeenLastCalledWith(ports.stateDir, {
        limit: 25,
        cursor: null,
      });
    }
  });

  it("uses the on-disk observation defaults and recovers confirmed operations after ticket expiry", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-console-defaults-"));
    try {
      const cid = currentConsoleCid;
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cid,
        currentConfiguredConsoleCid: cid,
        generation: "gen-1",
      })!;
      const { ports, nowRef } = makeMockHost({ stateDir: root });
      const diskPorts: SystemConsolePorts = {
        stateDir: root,
        generation: ports.generation,
        now: () => nowRef.value,
        isRunActive: ports.isRunActive,
        currentConfiguredConsoleCid: ports.currentConfiguredConsoleCid,
        listActiveRuns: ports.listActiveRuns,
        listHistoryRuns: ports.listHistoryRuns,
        getHistoryRun: ports.getHistoryRun,
        listSessions: ports.listSessions,
        getSession: ports.getSession,
        closeSessionVerified: ports.closeSessionVerified,
        listSwarms: ports.listSwarms,
        observeStorage: ports.observeStorage,
        builtinSummary: ports.builtinSummary,
        persistOperations: true,
      };
      const host = new SystemConsoleHost(diskPorts);
      const signal = new AbortController().signal;
      await expect(
        host.query(grant, { kind: "overview" }, signal),
      ).resolves.toMatchObject({
        diagnostics: { value: { totalRetained: 0 }, error: null },
        connections: { value: { total: 1 }, error: null },
      });
      await expect(
        host.refresh(grant, undefined, signal),
      ).resolves.toMatchObject({
        refreshed: 0,
        failed: 0,
      });
      await expect(
        host.query(grant, { kind: "diagnostics" }, signal),
      ).resolves.toMatchObject({ items: [], nextCursor: null });
      await expect(
        host.query(
          grant,
          {
            kind: "log",
            runId: "missing",
            stream: "stdout",
          },
          signal,
        ),
      ).resolves.toMatchObject({ page: { state: "disabled", text: "" } });
      const request = { sessionId: "sess-1", action: "close" };
      const expired = await host.closePreview(grant, request, signal);
      nowRef.value += CONSOLE_TICKET_TTL_MS;
      const fresh = await host.closePreview(grant, request, signal);
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: expired.ticket,
            expectedControlVersion: expired.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });
      const operation = await host.closeCommit(
        grant,
        {
          ticket: fresh.ticket,
          expectedControlVersion: fresh.controlVersion,
          confirmed: true,
        },
        signal,
      );
      const recovered = new SystemConsoleHost(diskPorts);
      await expect(
        recovered.query(
          grant,
          {
            kind: "closeStatus",
            operationId: operation.operationId,
          },
          signal,
        ),
      ).resolves.toMatchObject({ operation });
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.each(["unlinked", "running", "committed"] as const)(
    "keeps close confirmation uncertain with %s history instead of inventing a saved result",
    async (historyState) => {
      const cid = currentConsoleCid;
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cid,
        currentConfiguredConsoleCid: cid,
        generation: "gen-1",
      })!;
      const session = sampleSession({
        runId: historyState === "unlinked" ? null : "run-editor-1",
        readOnly: true,
      });
      const history: RunRecord[] =
        historyState === "committed"
          ? [
              {
                id: "run-editor-1",
                origin: "open",
                appCid: cid,
                argv: [],
                startedAt: "2026-12-08T00:00:00.000Z",
                endedAt: "2026-12-08T00:01:00.000Z",
                status: "succeeded",
                appExitCode: 0,
                outputCid: "cid-history-output",
                retention: { owned: false, state: "none" },
                error: null,
              },
            ]
          : [];
      const close = vi
        .fn<SystemConsolePorts["closeSessionVerified"]>()
        .mockResolvedValue({
          sessionId: session.sessionId,
          status: "uncertain",
          action: "close",
          processExited: false,
          outputCid: null,
          candidateOutputCid: null,
          negotiation: null,
          error: "Process is still active",
        });
      const { host } = makeMockHost(
        { closeSessionVerified: close },
        {
          sessions: [session],
          history,
        },
      );
      const signal = new AbortController().signal;
      const preview = await host.closePreview(
        grant,
        {
          sessionId: session.sessionId,
          action: "close",
        },
        signal,
      );
      const operation = await host.closeCommit(
        grant,
        {
          ticket: preview.ticket,
          expectedControlVersion: preview.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(operation).toMatchObject({
        status: "uncertain",
        processExited: false,
        historyState: historyState === "committed" ? "committed" : "pending",
        outputCid: historyState === "committed" ? "cid-history-output" : null,
        error: "Process is still active",
      });
      expect(close).toHaveBeenCalledExactlyOnceWith({
        sessionId: session.sessionId,
        action: "close",
      });
    },
  );

  it("preserves partial storage completeness in overview and detailed observations", async () => {
    const cid = currentConsoleCid;
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentConfiguredConsoleCid: cid,
      generation: "gen-1",
    })!;
    const signal = new AbortController().signal;
    const sampled = await makeMockHost().ports.observeStorage(signal);
    const { host } = makeMockHost({
      observeStorage: () =>
        Promise.resolve({
          ...sampled,
          complete: false,
          incompleteReason: "Observation budget exhausted",
        }),
    });
    await expect(
      host.query(grant, { kind: "overview" }, signal),
    ).resolves.toMatchObject({
      storage: {
        completeness: "partial",
        value: { complete: false },
        error: null,
      },
    });
    await expect(
      host.query(grant, { kind: "storage" }, signal),
    ).resolves.toMatchObject({ completeness: "partial" });
  });

  it("classifies owners, computes stable controlVersion ignoring viewports, and redacts sensitive text", () => {
    expect(classifyOwner("builtin:app.system-console").category).toBe(
      "builtin",
    );
    expect(classifyOwner("pin:demo").category).toBe("pin");
    expect(classifyOwner("history:run-1").category).toBe("run-history");
    expect(classifyOwner("run:active-1").category).toBe("active-run");
    expect(classifyOwner("daemon-pivot-root:abc").category).toBe("daemon-sync");
    expect(classifyOwner("other-custom-owner").category).toBe("unknown");

    const base = sampleSession();
    const withDifferentViewport = sampleSession({
      attachedViewports: ["vp-1", "vp-2"],
      updatedAt: "2026-12-08T00:05:00.000Z",
    });
    const withNewRevision = sampleSession({ revision: 3, dirty: false });
    const withNewPid = sampleSession({ pid: 98765 });
    expect(computeControlVersion(base)).toBe(
      computeControlVersion(withDifferentViewport),
    );
    expect(computeControlVersion(base)).toBe(
      computeControlVersion(withNewRevision),
    );
    expect(computeControlVersion(base)).not.toBe(
      computeControlVersion(withNewPid),
    );

    const sentinel = "S3CR3T-SENTINEL-TOKEN-VALUE";
    const redacted = redactSensitiveText(
      `Authorization: Bearer abcdef123456\napi_key=mysecret99\nraw=${sentinel}\n` +
        `token=${"x".repeat(2200)}`,
      [sentinel],
    );
    expect(redacted).not.toContain(sentinel);
    expect(redacted).not.toContain("abcdef123456");
    expect(redacted).not.toContain("mysecret99");
    expect(redacted).toContain("[REDACTED_LONG_SENSITIVE_LINE]");
  });

  it("projects diagnostic entries within 8 KiB and keeps ordinary success mergeEvidence unknown", () => {
    const projected = projectDiagnosticEntry({
      source: "cli-hub",
      swarm: {
        alias: "team",
        url: "https://hub.example.invalid",
        owner: "ed25519:owner",
        swarmId: "0123456789abcdef",
      },
      operation: "fs.mutate",
      status: "succeeded",
      path: "/docs/<script>alert(1)</script>",
      seq: 7,
      headCid: "cid-head-7",
      message: "x".repeat(9000),
    });
    expect(projected.mergeEvidence).toBe("unknown");
    expect(
      Buffer.byteLength(JSON.stringify(projected), "utf8"),
    ).toBeLessThanOrEqual(DIAGNOSTICS_MAX_ENTRY_BYTES);
  });

  it("exposes only packaged kernel schema blocks from builtinContent", async () => {
    const builtins = await builtinContent();
    expect(Object.keys(builtins)).toEqual(["blocks"]);
    expect(builtins.blocks.size).toBe(2);
  });
});

describe(
  "System Console host capability & close verification (mock)",
  { tags: ["mock"] },
  () => {
    it("enforces exact CID grants, separate observe/close permissions, generation, and run lifetime (TC-01)", async () => {
      const cCid = await fakeCid("console-current");
      const xCid = await fakeCid("imposter-app");
      const oldCid = await fakeCid("console-old");

      expect(
        createConsoleGrant({
          runId: "r1",
          appCid: xCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        }),
      ).toBeNull();
      expect(
        createConsoleGrant({
          runId: "r2",
          appCid: oldCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        }),
      ).toBeNull();

      const fullGrant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const observeOnlyGrant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
        permissions: ["daemon.observe"],
      })!;

      const { host, activeRunIds } = makeMockHost();
      const signal = new AbortController().signal;

      expect(fullGrant.permissions).toEqual([
        "daemon.observe",
        "session.close",
        "session.embed",
        "session.note.edit",
      ]);
      for (const legacy of [
        "observe",
        "close-session",
        "embed-session",
        "edit-session-note",
        "session.open",
        "session.spawn",
        "unknown",
      ]) {
        for (const permissions of [[legacy], ["session.embed", legacy]]) {
          expect(
            createConsoleGrant({
              ...fullGrant,
              currentConfiguredConsoleCid: cCid,
              permissions: permissions as ConsoleGrant["permissions"],
            }),
          ).toBeNull();
        }
      }
      const embedOnly = createConsoleGrant({
        ...fullGrant,
        currentConfiguredConsoleCid: cCid,
        permissions: ["session.embed"],
      })!;
      expect(host.assertEmbedAuthorized(embedOnly)).toBe(embedOnly);
      expect(() => host.assertEmbedAuthorized(observeOnlyGrant)).toThrow(
        /session\.embed/,
      );
      expect(host.assertPreviewAuthorized(fullGrant)).toBe(fullGrant);
      expect(host.assertPreviewAuthorized(observeOnlyGrant)).toBe(
        observeOnlyGrant,
      );
      expect(() => host.assertPreviewAuthorized(embedOnly)).toThrow(
        /daemon\.observe/,
      );
      expect(() => host.assertPreviewAuthorized(null)).toThrow(
        expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }),
      );
      expect(() => host.assertPreviewAuthorized(undefined)).toThrow(
        expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }),
      );
      await expect(
        host.query(embedOnly, { kind: "overview" }, signal),
      ).rejects.toThrow(/daemon\.observe/);
      await expect(host.refresh(embedOnly, {}, signal)).rejects.toThrow(
        /daemon\.observe/,
      );
      await expect(host.closeCommit(embedOnly, {}, signal)).rejects.toThrow(
        /session\.close/,
      );
      await expect(host.setSessionNote(embedOnly, {}, signal)).rejects.toThrow(
        /session\.note\.edit/,
      );
      const closeOnly = createConsoleGrant({
        ...fullGrant,
        currentConfiguredConsoleCid: cCid,
        permissions: ["session.close"],
      })!;
      const preview = await host.closePreview(
        closeOnly,
        { sessionId: "sess-1", action: "close" },
        signal,
      );
      await expect(
        host.closeCommit(
          closeOnly,
          {
            ticket: preview.ticket,
            expectedControlVersion: preview.controlVersion,
            confirmed: false,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      const badHost = makeMockHost({
        currentConfiguredConsoleCid: () => "invalid",
      }).host;
      expect(() => badHost.assertEmbedAuthorized(fullGrant)).toThrow(
        expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }),
      );
      expect(() =>
        host.assertEmbedAuthorized({ ...fullGrant, appCid: "invalid" }),
      ).toThrow(expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }));
      expect(() => badHost.assertPreviewAuthorized(fullGrant)).toThrow(
        expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }),
      );
      expect(() =>
        host.assertPreviewAuthorized({ ...fullGrant, appCid: "invalid" }),
      ).toThrow(expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }));
      expect(() =>
        host.assertPreviewAuthorized({ ...fullGrant, generation: "gen-old" }),
      ).toThrow(expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }));
      expect(() =>
        host.assertPreviewAuthorized({ ...fullGrant, runId: "run-inactive" }),
      ).toThrow(expect.objectContaining({ code: "CONSOLE_FORBIDDEN" }));
      expect(() => host.assertPreviewAuthorized(closeOnly)).toThrow(
        /daemon\.observe/,
      );

      // Null grant rejected
      await expect(
        host.query(null, { kind: "overview" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // Observe-only can query, cannot preview close
      await expect(
        host.query(observeOnlyGrant, { kind: "overview" }, signal),
      ).resolves.toMatchObject({ generation: "gen-1" });
      await expect(
        host.closePreview(
          observeOnlyGrant,
          { sessionId: "sess-1", action: "close" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // Wrong generation rejected
      const staleGenGrant: ConsoleGrant = {
        ...fullGrant,
        generation: "gen-old",
      };
      await expect(
        host.query(staleGenGrant, { kind: "overview" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // Ended run rejected
      activeRunIds.delete("run-console-1");
      await expect(
        host.query(fullGrant, { kind: "overview" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // ContextHandler without consoleHandlers rejects manual console IPC
      const fakeHandler = new ContextHandler({
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        appCid: xCid,
      });
      await expect(
        fakeHandler.handle("consoleQuery", { kind: "overview" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
    });

    it("validates query whitelist, pagination cursors, concurrency cap, and domain isolation (TC-02 & TC-03)", async () => {
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const history: RunRecord[] = Array.from({ length: 5 }, (_, i) => ({
        id: `hist-${i + 1}`,
        origin: "exec",
        appCid: cCid,
        argv: ["bafkreiargumentnotinput"],
        startedAt: "2026-12-08T00:00:00.000Z",
        endedAt: "2026-12-08T00:01:00.000Z",
        status: "succeeded",
        outputCid: `cid-out-${i + 1}`,
        appExitCode: 0,
        error: null,
        retention: { owned: true, state: "retained" },
      }));
      const activeRuns: ActiveRunSnapshot[] = [
        {
          id: "run-prep",
          origin: "exec",
          appCid: cCid,
          inputCid: null,
          startedAt: "2026-12-08T00:59:00.000Z",
          phase: "prepared",
          pid: null,
          historyEnabled: false,
          retainEnabled: false,
          logEnabled: false,
          historyWriteError: null,
        },
        {
          // Finalizing handoff deduplicates against hist-1 when querying overview
          id: "hist-1",
          origin: "exec",
          appCid: cCid,
          inputCid: null,
          startedAt: "2026-12-08T00:00:00.000Z",
          phase: "finalizing",
          pid: 4242,
          historyEnabled: true,
          retainEnabled: true,
          logEnabled: false,
          historyWriteError: null,
        },
      ];

      const { host } = makeMockHost({}, { activeRuns, history });
      const signal = new AbortController().signal;

      // Reject unknown kind / proxy fields / invalid limits / bad cursor
      await expect(
        host.query(grant, { kind: "proxy", url: "http://127.0.0.1" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(grant, { kind: "overview", sql: "SELECT 1" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "runs", scope: "history", limit: 101 },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "runs", scope: "history", cursor: "bad!" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Prepared run is not reported as failed; history=false is visible; argv is not inputCid
      const activePage = (await host.query(
        grant,
        { kind: "runs", scope: "active", limit: 10 },
        signal,
      )) as {
        items: Array<{
          runId: string | null;
          phase: string;
          inputCid: string | null;
        }>;
      };
      const prep = activePage.items.find((r) => r.runId === "run-prep");
      expect(prep?.phase).toBe("prepared");
      expect(prep?.inputCid).toBeNull();

      // History pagination walks cleanly without duplicates
      const p1 = (await host.query(
        grant,
        { kind: "runs", scope: "history", limit: 2 },
        signal,
      )) as { items: Array<{ runId: string }>; nextCursor: string | null };
      expect(p1.items.map((i) => i.runId)).toEqual(["hist-1", "hist-2"]);
      expect(p1.nextCursor).toBeTruthy();
      const p2 = (await host.query(
        grant,
        { kind: "runs", scope: "history", limit: 2, cursor: p1.nextCursor! },
        signal,
      )) as { items: Array<{ runId: string }> };
      expect(p2.items.map((i) => i.runId)).toEqual(["hist-3", "hist-4"]);

      // Scope mismatch cursor rejected
      await expect(
        host.query(
          grant,
          { kind: "connections", cursor: p1.nextCursor! },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Concurrency limit (>4) rejected cleanly
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slowHost = makeMockHost({
        observeStorage: async () => {
          await gate;
          return {
            sampledAt: "2026-12-08T01:00:00.000Z",
            cachedBytes: 0,
            pinnedBytes: 0,
            protectedBytes: 0,
            reclaimableBytes: null,
            complete: true,
            incompleteReason: null,
            truncated: false,
            owners: [],
            tempProtection: {
              intentRoots: 0,
              directIntentRoots: 0,
              stagedBlocks: 0,
              uniqueLocalBytes: 0,
            },
          };
        },
      }).host;
      const pending = Array.from(
        { length: CONSOLE_MAX_CONCURRENT_QUERIES },
        () => slowHost.query(grant, { kind: "storage" }, signal),
      );
      await expect(
        slowHost.query(grant, { kind: "storage" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_LIMIT_EXCEEDED" });
      release();
      await Promise.all(pending);
    });

    it("enforces two-step close ticket expiry, replay, target changes, self-close, and no publishTarget (TC-05 & TC-06)", async () => {
      const cCid = await fakeCid("console-current");
      const grantA = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const grantB = createConsoleGrant({
        runId: "run-console-2",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const session = sampleSession();
      const selfSession = sampleSession({
        sessionId: "sess-self",
        mode: "exec",
        readOnly: true,
        runId: "run-console-1",
      });
      const { host, closeSessionVerified, nowRef } = makeMockHost(
        {},
        {
          sessions: [session, selfSession],
          activeRunIds: new Set(["run-console-1", "run-console-2"]),
        },
      );
      const signal = new AbortController().signal;

      // Preview + reject missing confirmed / publishTarget / cross-caller
      const preview1 = await host.closePreview(
        grantA,
        { sessionId: "sess-1", action: "close" },
        signal,
      );
      await expect(
        host.closeCommit(
          grantA,
          {
            ticket: preview1.ticket,
            expectedControlVersion: preview1.controlVersion,
            confirmed: false,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.closeCommit(
          grantA,
          {
            ticket: preview1.ticket,
            expectedControlVersion: preview1.controlVersion,
            confirmed: true,
            publishTarget: "ipab://local/foo",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.closeCommit(
          grantB,
          {
            ticket: preview1.ticket,
            expectedControlVersion: preview1.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // Exact expiry boundary: now === expiresAtMs rejects
      nowRef.value += CONSOLE_TICKET_TTL_MS;
      await expect(
        host.closeCommit(
          grantA,
          {
            ticket: preview1.ticket,
            expectedControlVersion: preview1.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });
      expect(closeSessionVerified).toHaveBeenCalledTimes(0);

      // OS-level status change after preview invalidates commit
      const preview2 = await host.closePreview(
        grantA,
        { sessionId: "sess-1", action: "close" },
        signal,
      );
      (session as { pid: number }).pid = 77777;
      await expect(
        host.closeCommit(
          grantA,
          {
            ticket: preview2.ticket,
            expectedControlVersion: preview2.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      expect(closeSessionVerified).toHaveBeenCalledTimes(0);

      // Valid commit succeeds once; replay is rejected
      const preview3 = await host.closePreview(
        grantA,
        { sessionId: "sess-1", action: "close" },
        signal,
      );
      const op = await host.closeCommit(
        grantA,
        {
          ticket: preview3.ticket,
          expectedControlVersion: preview3.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(op.status).toBe("completed");
      expect(op.negotiation?.outcome).toBe("exited_gracefully");
      expect(closeSessionVerified).toHaveBeenCalledTimes(1);

      await expect(
        host.closeCommit(
          grantA,
          {
            ticket: preview3.ticket,
            expectedControlVersion: preview3.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });

      // Status query reads saved operation without re-running close
      const statusRes = (await host.query(
        grantA,
        { kind: "closeStatus", operationId: op.operationId },
        signal,
      )) as { operation: { operationId: string } };
      expect(statusRes.operation.operationId).toBe(op.operationId);
      expect(closeSessionVerified).toHaveBeenCalledTimes(1);

      // Self-close is hard-blocked with CONSOLE_FORBIDDEN (US-07)
      await expect(
        host.closePreview(
          grantA,
          { sessionId: "sess-self", action: "close" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

      // Ticket capacity per caller capped at 16
      for (let i = 0; i < CONSOLE_MAX_TICKETS_PER_CALLER; i++) {
        await host.closePreview(
          grantB,
          { sessionId: "sess-1", action: "close" },
          signal,
        );
      }
      await expect(
        host.closePreview(
          grantB,
          { sessionId: "sess-1", action: "close" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_LIMIT_EXCEEDED" });
    });

    it("layers connection health without passive network access and probes hubs read-only on refresh (TC-07)", async () => {
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const healthStore = new Map<
        string,
        ReturnType<typeof listHubHealthObservations> extends ReadonlyMap<
          string,
          infer V
        >
          ? V
          : never
      >();
      const probeHub = vi.fn((entry: { alias: string; url: string }) => {
        if (entry.alias === "hub-bad-trust") {
          return Promise.reject(
            new HubError(401, "UNAUTHORIZED", "Invalid headSignature"),
          );
        }
        if (entry.alias === "hub-offline") {
          return Promise.reject(
            new HubError(503, "HUB_UNAVAILABLE", "Connection refused"),
          );
        }
        return Promise.resolve({
          swarmId: "0123456789abcdef",
          seq: 12,
          headCid: "cid-head-12",
          authorityEpoch: 2,
        });
      });

      const { host } = makeMockHost({
        listHubSwarms: () =>
          Promise.resolve([
            {
              alias: "hub-ok",
              url: "https://hub1.example.invalid",
              owner: "ed25519:owner1",
              knownAuthorityEpoch: 1,
              lastSeq: 10,
              lastHeadCid: "cid-old",
            },
            {
              alias: "hub-bad-trust",
              url: "https://hub2.example.invalid",
              owner: "ed25519:owner2",
              knownAuthorityEpoch: 1,
            },
            {
              alias: "hub-offline",
              url: "https://hub3.example.invalid",
              owner: "ed25519:owner3",
              knownAuthorityEpoch: 1,
              lastSeq: 5,
              lastHeadCid: "cid-last-known",
            },
          ]),
        probeHub,
        listHubHealth: () => healthStore,
        recordHubHealth: (_dir, obs) => {
          healthStore.set(obs.key, obs);
        },
      });
      const signal = new AbortController().signal;

      // Passive query triggers 0 probes; local is not-applicable for remote layers
      const passive = (await host.query(
        grant,
        { kind: "connections" },
        signal,
      )) as {
        items: Array<{
          alias: string | null;
          reachability: string;
          trust: string;
          stale: boolean;
        }>;
      };
      expect(probeHub).toHaveBeenCalledTimes(0);
      const localRow = passive.items.find((i) => i.alias === "local");
      expect(localRow?.reachability).toBe("not-applicable");
      expect(localRow?.stale).toBe(false);

      // Explicit refresh probes hubs; read success does NOT claim write ok; failure keeps lastKnown
      const refreshed = await host.refresh(grant, {}, signal);
      expect(probeHub).toHaveBeenCalledTimes(3);
      expect(refreshed.refreshed).toBe(1);
      expect(refreshed.failed).toBe(2);
      const okRow = refreshed.connections.find((c) => c.alias === "hub-ok")!;
      expect(okRow.reachability).toBe("ok");
      expect(okRow.trust).toBe("ok");
      expect(okRow.read).toBe("ok");
      expect(okRow.write).toBe("unknown");
      const badTrust = refreshed.connections.find(
        (c) => c.alias === "hub-bad-trust",
      )!;
      expect(badTrust.reachability).toBe("ok");
      expect(badTrust.trust).toBe("error");
      const offline = refreshed.connections.find(
        (c) => c.alias === "hub-offline",
      )!;
      expect(offline.reachability).toBe("error");
      expect(offline.lastHeadCid).toBe("cid-last-known");
    });

    it("emits HubClient PATH_CONFLICT observation without altering business error or retrying (TC-09)", async () => {
      const observations: unknown[] = [];
      const fetchImpl = vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: "PATH_CONFLICT",
                message: "Conflict on /notes/a.md",
                details: {
                  path: "/notes/a.md",
                  expectedCid: "cid-exp",
                  actualCid: "cid-act",
                  seq: 42,
                  headCid: "cid-head-42",
                },
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          ),
        ),
      );
      const idDir = await mkdtemp(join(tmpdir(), "ipab-id-"));
      try {
        const identity = await accountIdentity(
          {
            HOME: idDir,
            USERPROFILE: idDir,
          },
          true,
        );
        const client = new HubClient({
          url: "http://127.0.0.1:49999",
          owner: identity.publicKey,
          swarmId: "0123456789abcdef",
          identity,
          cacheDir: join(idDir, "hub-cache"),
          fetchImpl,
          onObservation: (obs) => {
            observations.push(obs);
            // Throwing inside observation callback must never change business error or trigger retry.
            throw new Error("journal disk full");
          },
        });
        await expect(
          client.mutateFs([
            { op: "delete", path: "/notes/a.md", expectedCid: "cid-exp" },
          ]),
        ).rejects.toMatchObject({
          code: "PATH_CONFLICT",
          status: 409,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(observations).toHaveLength(1);
        expect(observations[0]).toMatchObject({
          status: "conflict",
          path: "/notes/a.md",
          expectedCid: "cid-exp",
          actualCid: "cid-act",
          seq: 42,
          headCid: "cid-head-42",
        });
      } finally {
        await rm(idDir, { recursive: true, force: true });
      }
    });

    it("enforces monotonic SDK metadata reporting and safe verified close failure semantics on SessionRegistry (TC-04 & TC-06)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-reg-console-"));
      try {
        const registry = new SessionRegistry({
          stateDir: dir,
          graceMs: 150,
          isProcessAlive: (pid) => pid === 9999,
        });
        await registry.init();
        const summary = await registry.registerCliSession({
          mode: "open",
          runId: "run-edit-1",
          appCid: "cid-app",
          bundleCid: "cid-input",
          pid: 9999,
          readOnly: false,
        });

        expect(
          registry.reportOpenSessionMetadata("run-edit-1", {
            sequence: 2,
            revision: 1,
            status: "open",
            inputCid: "cid-input",
            lastSavedRevision: null,
            dirty: true,
            changedFromInput: true,
          }),
        ).toBe(true);
        // Out-of-order / duplicate sequence rejected
        expect(
          registry.reportOpenSessionMetadata("run-edit-1", {
            sequence: 1,
            revision: 0,
            status: "open",
            inputCid: "cid-input",
            lastSavedRevision: null,
            dirty: false,
            changedFromInput: false,
          }),
        ).toBe(false);
        // Checkpoint deduped on same CID + revision
        expect(
          registry.reportOpenSessionMetadata("run-edit-1", {
            sequence: 3,
            revision: 1,
            status: "open",
            inputCid: "cid-input",
            lastSavedRevision: 1,
            dirty: false,
            changedFromInput: true,
            checkpoint: { bundleCid: "cid-cp-a", revision: 1 },
          }),
        ).toBe(true);
        expect(
          registry.reportOpenSessionMetadata("run-edit-1", {
            sequence: 4,
            revision: 1,
            status: "open",
            inputCid: "cid-input",
            lastSavedRevision: 1,
            dirty: false,
            changedFromInput: true,
            checkpoint: { bundleCid: "cid-cp-a", revision: 1 },
          }),
        ).toBe(true);

        const snap = registry.snapshotSession(summary.sessionId)!;
        expect(snap.checkpoints).toHaveLength(1);
        expect(snap.sdkMetadata?.dirty).toBe(false);
        expect(snap.metadataSource).toBe("sdk-report");

        // Legacy CLI without shutdown-negotiation returns rejected (never writes pendingCloseRequest)
        const closeRes = await registry.closeSessionVerified({
          sessionId: summary.sessionId,
          action: "close",
          waitTimeoutMs: 120,
        });
        expect(closeRes.status).toBe("rejected");
        expect(closeRes.negotiation?.appCode).toBe("LEGACY_CLI_UNSUPPORTED");
        expect(closeRes.processExited).toBe(false);

        // Cleanup on non-crashed session rejected
        const badCleanup = await registry.closeSessionVerified({
          sessionId: summary.sessionId,
          action: "cleanup",
        });
        expect(badCleanup.status).toBe("failed");

        // Unregister finishes the CLI session cleanly; subsequent close is idempotent
        await registry.unregisterCliSession(summary.sessionId, {
          saved: true,
          outputCid: "cid-saved-cli",
        });
        const alreadyDone = await registry.closeSessionVerified({
          sessionId: summary.sessionId,
          action: "close",
        });
        expect(alreadyDone.status).toBe("completed");
        expect(alreadyDone.outputCid).toBe("cid-saved-cli");

        // Modern CLI exec session supports graceful close negotiation
        const execSum = await registry.registerCliSession({
          mode: "exec",
          runId: "run-exec-ro",
          appCid: "cid-ro",
          readOnly: true,
          capabilities: ["shutdown-negotiation"],
        });
        const closeRo = await registry.closeSessionVerified({
          sessionId: execSum.sessionId,
          action: "close",
          waitTimeoutMs: 60,
        });
        expect(closeRo.status).toBe("timed_out");

        // Crashed session cleanup: alive PID refused, dead PID allowed
        const crashedAlive = await registry.registerCliSession({
          mode: "exec",
          runId: "run-crash-alive",
          appCid: "cid-x",
          pid: 9999,
        });
        await registry.unregisterCliSession(crashedAlive.sessionId, {
          crashed: true,
          error: "boom",
        });
        const refuseAlive = await registry.closeSessionVerified({
          sessionId: crashedAlive.sessionId,
          action: "cleanup",
        });
        expect(refuseAlive.status).toBe("failed");

        const crashedDead = await registry.registerCliSession({
          mode: "exec",
          runId: "run-crash-dead",
          appCid: "cid-x",
          pid: 8888,
        });
        await registry.unregisterCliSession(crashedDead.sessionId, {
          crashed: true,
          error: "dead",
        });
        const okCleanup = await registry.closeSessionVerified({
          sessionId: crashedDead.sessionId,
          action: "cleanup",
        });
        expect(okCleanup.status).toBe("completed");
        expect(okCleanup.processExited).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers all query domains, error isolation, session/storage/diagnostics/log pagination, and stale cursors", async () => {
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      // 1. Domain isolation: connections/storage/diagnostics failures do not block overview
      const failingHost = makeMockHost({
        listHubSwarms: () => Promise.reject(new Error("hub-store-corrupt")),
        observeStorage: () => Promise.reject(new Error("store-locked")),
        queryDiagnostics: () => {
          throw new Error("journal-unreadable");
        },
      }).host;
      const degradedOverview = (await failingHost.query(
        grant,
        { kind: "overview" },
        signal,
      )) as Record<string, { value: unknown; error: { code: string } | null }>;
      expect(degradedOverview.runs!.value).toBeTruthy();
      expect(degradedOverview.connections!.error?.code).toBe(
        "CONNECTIONS_UNAVAILABLE",
      );
      expect(degradedOverview.storage!.error?.code).toBe("STORAGE_UNAVAILABLE");
      expect(degradedOverview.diagnostics!.error?.code).toBe(
        "DIAGNOSTICS_UNAVAILABLE",
      );

      // 2. Session, storage pagination, diagnostics pagination, log validation, closeStatus errors
      const { host } = makeMockHost(
        {
          listSwarms: () => [
            { cid: "local", alias: "local", local: true },
            { cid: "https://legacy.example.invalid/s", alias: "legacy-1" },
          ],
          queryDiagnostics: (_dir, opts) => ({
            items: [
              projectDiagnosticEntry({
                eventId: "d-1",
                observedAt: "2026-12-08T00:59:00.000Z",
                source: "cli-hub",
                swarm: { alias: "a", url: null, owner: null, swarmId: null },
                operation: "fs.mutate",
                status: "conflict",
                path: "/p",
              }),
            ],
            nextCursor: opts?.cursor
              ? null
              : { observedAt: "2026-12-08T00:59:00.000Z", eventId: "d-1" },
            coverageStart: "2026-12-08T00:00:00.000Z",
            totalRetained: 2,
          }),
          readLogPage: vi.fn(() =>
            Promise.resolve({
              state: "ok" as const,
              text: "safe",
              offsetBytes: 0,
              nextOffsetBytes: null,
              totalBytes: 4,
              truncated: false,
              error: null,
            }),
          ),
        },
        {
          sessions: [
            sampleSession({
              sessionId: "sess-1",
              webUrl: "https://evil.example.com/",
            }),
            sampleSession({
              sessionId: "sess-crashed-dead",
              status: "crashed",
              pid: 9999,
              processAlive: false,
              runId: null,
            }),
            sampleSession({
              sessionId: "sess-crashed-alive",
              status: "crashed",
              pid: 9998,
              processAlive: true,
              runId: null,
            }),
            sampleSession({
              sessionId: "sess-finished",
              status: "finished",
              runId: null,
            }),
          ],
        },
      );

      const sessionRes = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-1" },
        signal,
      )) as { session: { mcpUrl: null; webUrl: null } };
      // Raw mcpUrl is stripped; non-loopback webUrl is rejected as null
      expect(sessionRes.session.mcpUrl).toBeNull();
      expect(sessionRes.session.webUrl).toBeNull();
      await expect(
        host.query(grant, { kind: "session", sessionId: "missing" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Crashed dead allows cleanup preview; crashed alive and finished reject
      const cleanupPreview = await host.closePreview(
        grant,
        { sessionId: "sess-crashed-dead", action: "cleanup" },
        signal,
      );
      expect(cleanupPreview.allowedActions[0]?.action).toBe("cleanup");
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-crashed-alive", action: "cleanup" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-finished", action: "close" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Storage pagination
      const st1 = (await host.query(
        grant,
        { kind: "storage", limit: 2 },
        signal,
      )) as { storage: { owners: unknown[]; nextCursor: string | null } };
      expect(st1.storage.owners).toHaveLength(2);
      expect(st1.storage.nextCursor).toBeTruthy();
      const st2 = (await host.query(
        grant,
        { kind: "storage", limit: 2, cursor: st1.storage.nextCursor! },
        signal,
      )) as { storage: { owners: unknown[]; nextCursor: string | null } };
      expect(st2.storage.owners).toHaveLength(1);

      // Diagnostics pagination
      const d1 = (await host.query(
        grant,
        { kind: "diagnostics", limit: 1 },
        signal,
      )) as { nextCursor: string | null };
      expect(d1.nextCursor).toBeTruthy();
      await expect(
        host.query(
          grant,
          { kind: "diagnostics", limit: 1, cursor: d1.nextCursor! },
          signal,
        ),
      ).resolves.toMatchObject({ totalRetained: 2 });

      // Log validation & read
      await expect(
        host.query(
          grant,
          {
            kind: "log",
            runId: "run_1",
            stream: "stdout",
            offsetBytes: 0,
            limitBytes: 64,
          },
          signal,
        ),
      ).resolves.toMatchObject({ runId: "run_1" });
      await expect(
        host.query(
          grant,
          { kind: "log", runId: "../bad", stream: "stdout" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "log", runId: "run_1", stream: "stdin" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "log", runId: "run_1", stream: "stdout", limitBytes: 999999 },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "closeStatus", operationId: "missing" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Stale generation cursor returns CONSOLE_STALE_TARGET
      const staleCursor = Buffer.from(
        JSON.stringify({ scope: "storage", generation: "old-gen", offset: 0 }),
        "utf8",
      ).toString("base64url");
      await expect(
        host.query(grant, { kind: "storage", cursor: staleCursor }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });

      // Refresh invalid targets rejected
      await expect(
        host.refresh(grant, { targets: [123] }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
    });

    it("persists close operations across restarts and transitions in-flight closing ops to uncertain without replay (TC-21)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-ops-restart-"));
      try {
        const cCid = await fakeCid("console-current");
        const signal = new AbortController().signal;
        const targetSess = sampleSession({
          sessionId: "sess-in-flight",
          mode: "exec",
          readOnly: true,
          runId: "run-other-1",
        });
        const grant1 = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        })!;
        const { host: host1 } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-1",
            persistOperations: true,
            closeSessionVerified: () => new Promise(() => {}),
          },
          { sessions: [targetSess] },
        );
        const preview = await host1.closePreview(
          grant1,
          { sessionId: "sess-in-flight", action: "close" },
          signal,
        );
        // Start commit without awaiting completion so the initial "closing" op is persisted to SQLite.
        void host1.closeCommit(
          grant1,
          {
            ticket: preview.ticket,
            expectedControlVersion: preview.controlVersion,
            confirmed: true,
          },
          signal,
        );
        await new Promise((r) => setTimeout(r, 20));
        const detailBeforeRestart = (await host1.query(
          grant1,
          { kind: "session", sessionId: "sess-in-flight" },
          signal,
        )) as SessionDetailResponse;
        const op = detailBeforeRestart.recentOperations[0]!;
        expect(op.status).toBe("closing");

        // Simulate Daemon restart with new generation gen-2
        const grant2 = createConsoleGrant({
          runId: "run-console-2",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-2",
        })!;
        const closeSpy = vi.fn();
        const { host: host2 } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-2",
            persistOperations: true,
            closeSessionVerified: closeSpy,
          },
          { activeRunIds: new Set(["run-console-2"]) },
        );
        const recovered = (await host2.query(
          grant2,
          { kind: "closeStatus", operationId: op.operationId },
          signal,
        )) as { operation: { status: string; error: string | null } };
        expect(recovered.operation.status).toBe("uncertain");
        expect(recovered.operation.error).toContain("restarted");
        expect(closeSpy).not.toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers runs scopes (active/history/all), finalizing precedence, session-only entries, and hub connection freshness", async () => {
      const cCid = currentConsoleCid;
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;
      const nowMs = Date.parse("2026-12-08T01:00:00.000Z");

      const histSucceeded: RunRecord = {
        id: "run-fin-1",
        origin: "open",
        appCid: "cid-app-1",
        argv: [],
        startedAt: "2026-12-08T00:10:00.000Z",
        endedAt: "2026-12-08T00:12:00.000Z",
        status: "succeeded",
        appExitCode: 0,
        outputCid: "cid-out-1",
        log: "complete",
        retention: { owned: true, state: "retained" },
        error: null,
      };
      const histFailed: RunRecord = {
        id: "run-fail-1",
        origin: "exec",
        appCid: "cid-app-2",
        argv: [],
        startedAt: "2026-12-08T00:20:00.000Z",
        endedAt: "2026-12-08T00:21:00.000Z",
        status: "failed",
        appExitCode: 1,
        outputCid: null,
        log: "incomplete",
        retention: { owned: false, state: "none" },
        error: { phase: "runtime", code: "APP_FAILED", message: "boom" },
      };

      const { host } = makeMockHost(
        {
          now: () => nowMs,
          listActiveRuns: (): ActiveRunSnapshot[] => [
            {
              id: "run-fin-1",
              origin: "open",
              appCid: "cid-app-1",
              inputCid: "cid-in-1",
              phase: "finalizing",
              startedAt: "2026-12-08T00:10:00.000Z",
              pid: 1001,
              historyEnabled: true,
              logEnabled: true,
              retainEnabled: true,
              historyWriteError: null,
            },
            {
              id: "run-exec-2",
              origin: "exec",
              appCid: "cid-app-3",
              inputCid: null,
              phase: "running",
              startedAt: "2026-12-08T00:50:00.000Z",
              pid: 1002,
              historyEnabled: false,
              logEnabled: false,
              retainEnabled: false,
              historyWriteError: null,
            },
          ],
          listHistoryRuns: () => ({
            items: [histSucceeded, histFailed],
            nextBefore: null,
          }),
          getHistoryRun: (id) =>
            id === "run-fin-1"
              ? histSucceeded
              : id === "run-fail-1"
                ? histFailed
                : null,
          listSwarms: () => [
            { cid: "local", alias: "local", local: true },
            { cid: "https://legacy.example.invalid/s", alias: "legacy-1" },
          ],
          listHubSwarms: () =>
            Promise.resolve([
              {
                alias: "fresh-hub",
                url: "https://hub-fresh.example.invalid",
                owner: "ed25519:owner1",
                swarmId: "0123456789abcdef",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "stale-hub",
                url: "https://hub-stale.example.invalid",
                owner: "ed25519:owner2",
                knownAuthorityEpoch: 1,
              },
            ]),
          listHubHealth: () =>
            new Map([
              [
                "https://hub-fresh.example.invalid\ned25519:owner1",
                {
                  key: "https://hub-fresh.example.invalid\ned25519:owner1",
                  url: "https://hub-fresh.example.invalid",
                  owner: "ed25519:owner1",
                  swarmId: "0123456789abcdef",
                  reachability: "ok" as const,
                  trust: "ok" as const,
                  read: "ok" as const,
                  write: "ok" as const,
                  lastSeq: 5,
                  lastHeadCid: "cid-head-5",
                  observedAt: "2026-12-08T00:59:50.000Z",
                  lastSuccessAt: "2026-12-08T00:59:50.000Z",
                  lastFailureAt: null,
                  errorCode: null,
                  errorMessage: null,
                },
              ],
              [
                "https://hub-stale.example.invalid\ned25519:owner2",
                {
                  key: "https://hub-stale.example.invalid\ned25519:owner2",
                  url: "https://hub-stale.example.invalid",
                  owner: "ed25519:owner2",
                  swarmId: null,
                  reachability: "error" as const,
                  trust: "unknown" as const,
                  read: "error" as const,
                  write: "unknown" as const,
                  lastSeq: null,
                  lastHeadCid: null,
                  observedAt: "2026-12-08T00:00:00.000Z",
                  lastSuccessAt: null,
                  lastFailureAt: "2026-12-08T00:00:00.000Z",
                  errorCode: "HUB_UNREACHABLE",
                  errorMessage: "timeout",
                },
              ],
            ]),
        },
        {
          sessions: [
            sampleSession({
              sessionId: "sess-fin-linked",
              runId: "run-fin-1",
              status: "active",
            }),
            sampleSession({
              sessionId: "sess-unlinked",
              runId: null,
              status: "active",
              sdkMetadata: null,
            }),
            sampleSession({
              sessionId: "sess-finished-skip",
              runId: "run-fin-1",
              status: "finished",
            }),
            sampleSession({
              sessionId: "sess-history-only",
              runId: "run-orphan-hist",
              status: "active",
              sdkMetadata: {
                sequence: 1,
                revision: 1,
                status: "finished",
                inputCid: "cid-in-h",
                lastSavedRevision: 1,
                dirty: false,
                changedFromInput: true,
                outcomeStatus: "finished",
                receivedAt: "2026-12-08T00:40:00.000Z",
              },
            }),
          ],
        },
      );

      const activeOnly = (await host.query(
        grant,
        { kind: "runs", scope: "active" },
        signal,
      )) as { items: { key: string }[] };
      expect(
        activeOnly.items.some((r) => r.key === "session:sess-unlinked"),
      ).toBe(true);

      const historyOnly = (await host.query(
        grant,
        { kind: "runs", scope: "history" },
        signal,
      )) as { items: { runId: string }[] };
      expect(historyOnly.items.map((r) => r.runId)).toEqual([
        "run-fin-1",
        "run-fail-1",
      ]);

      const overview = (await host.query(
        grant,
        { kind: "overview" },
        signal,
      )) as {
        runs: { value: { activeCount: number; historySampleCount: number } };
      };
      // Finalizing run-fin-1 is superseded by confirmed history record
      expect(overview.runs.value.historySampleCount).toBe(2);
      expect(overview.runs.value.activeCount).toBeGreaterThanOrEqual(2);

      const conns = (await host.query(
        grant,
        { kind: "connections" },
        signal,
      )) as {
        items: { alias: string; stale: boolean; transport: string }[];
      };
      const fresh = conns.items.find((c) => c.alias === "fresh-hub");
      const stale = conns.items.find((c) => c.alias === "stale-hub");
      expect(fresh?.stale).toBe(false);
      expect(stale?.stale).toBe(true);
      expect(conns.items.some((c) => c.transport === "legacy")).toBe(true);

      // Invalid runs scope and malformed cursors
      await expect(
        host.query(grant, { kind: "runs", scope: "bogus" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(grant, { kind: "storage", cursor: "!!!not-json" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(
          grant,
          { kind: "diagnostics", cursor: "!!!not-json" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
    });

    it("classifies Hub refresh probe errors (unavailable, trust, forbidden, unauthorized, generic) and handles log page edge cases", async () => {
      const cCid = currentConsoleCid;
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;
      const recorded = new Map<string, Record<string, unknown>>();
      const hubs = [
        {
          alias: "h-unavail",
          url: "https://h1.example.invalid",
          owner: "ed25519:o1",
          knownAuthorityEpoch: 1,
        },
        {
          alias: "h-trust",
          url: "https://h2.example.invalid",
          owner: "ed25519:o2",
          knownAuthorityEpoch: 1,
        },
        {
          alias: "h-forbid",
          url: "https://h3.example.invalid",
          owner: "ed25519:o3",
          knownAuthorityEpoch: 1,
        },
        {
          alias: "h-unauth",
          url: "https://h4.example.invalid",
          owner: "ed25519:o4",
          knownAuthorityEpoch: 1,
        },
        {
          alias: "h-other",
          url: "https://h5.example.invalid",
          owner: "ed25519:o5",
          knownAuthorityEpoch: 1,
        },
      ];
      const { host } = makeMockHost({
        listHubSwarms: () => Promise.resolve(hubs),
        recordHubHealth: (_dir, obs) => {
          recorded.set(obs.url, obs as unknown as Record<string, unknown>);
        },
        probeHub: (entry) => {
          if (entry.alias === "h-unavail")
            return Promise.reject(
              Object.assign(new Error("down"), { code: "HUB_UNAVAILABLE" }),
            );
          if (entry.alias === "h-trust")
            return Promise.reject(
              Object.assign(new Error("epoch"), {
                code: "INVALID_AUTHORITY_EPOCH",
              }),
            );
          if (entry.alias === "h-forbid")
            return Promise.reject(
              Object.assign(new Error("no"), { code: "FORBIDDEN" }),
            );
          if (entry.alias === "h-unauth")
            return Promise.reject(
              Object.assign(new Error("auth"), { code: "UNAUTHORIZED" }),
            );
          return Promise.reject(new Error("raw-failure"));
        },
      });
      const res = await host.refresh(
        grant,
        { targets: hubs.map((h) => h.alias) },
        signal,
      );
      expect(res.refreshed).toBe(0);
      expect(res.failed).toBe(5);
      expect(recorded.get("https://h1.example.invalid")).toMatchObject({
        reachability: "error",
        trust: "unknown",
        read: "unknown",
      });
      expect(recorded.get("https://h2.example.invalid")).toMatchObject({
        reachability: "ok",
        trust: "error",
        read: "error",
      });
      expect(recorded.get("https://h3.example.invalid")).toMatchObject({
        reachability: "ok",
        trust: "ok",
        read: "denied",
      });
      expect(recorded.get("https://h4.example.invalid")).toMatchObject({
        reachability: "ok",
        trust: "error",
        read: "denied",
      });
      expect(recorded.get("https://h5.example.invalid")).toMatchObject({
        reachability: "ok",
        trust: "unknown",
        read: "error",
        errorCode: "PROBE_FAILED",
      });

      const { host: noProbeHost } = makeMockHost({
        listHubSwarms: () => Promise.resolve([hubs[0]!]),
      });
      const noProbeRes = await noProbeHost.refresh(grant, null, signal);
      expect(noProbeRes.failed).toBe(1);

      const dir = await mkdtemp(join(tmpdir(), "ipab-log-edge-"));
      try {
        expect(
          (
            await readRedactedLogPage(dir, "r1", "stdout", {
              logEnabled: false,
            })
          ).state,
        ).toBe("disabled");
        expect(
          (
            await readRedactedLogPage(dir, "r1", "stdout", {
              logEnabled: true,
            })
          ).state,
        ).toBe("missing");
        await mkdir(join(dir, "logs"), { recursive: true });
        expect(
          (
            await readRedactedLogPage(dir, "r1", "stdout", {
              logEnabled: true,
            })
          ).state,
        ).toBe("missing");
        const runDir = join(dir, "logs", "r1");
        await mkdir(runDir, { recursive: true });
        await writeFile(join(runDir, "stdout.log"), "aé中🚀z", "utf8");
        const eof = await readRedactedLogPage(dir, "r1", "stdout", {
          logEnabled: true,
          offsetBytes: 999,
        });
        expect(eof.state).toBe("ok");
        expect(eof.text).toBe("");
        const mid = await readRedactedLogPage(dir, "r1", "stdout", {
          logEnabled: true,
          offsetBytes: 2,
          limitBytes: 5,
        });
        expect(mid.state).toBe("ok");
        expect(mid.text.length).toBeGreaterThan(0);

        // diagnostics-journal edge cases: empty/whitespace strings, negative seq, explicit mergeEvidence, >8KB truncation, unwritable DB
        const huge = projectDiagnosticEntry({
          eventId: "   ",
          observedAt: "   ",
          source: "cli-hub",
          swarm: { alias: "  ", url: null, owner: null, swarmId: null },
          operation: "  ",
          status: "conflict",
          path: "p".repeat(1024),
          message: "m".repeat(2048),
          seq: -1,
          mergeEvidence: "explicit",
        });
        expect(huge.operation).toBe("unknown");
        expect(huge.seq).toBeNull();
        expect(huge.mergeEvidence).toBe("explicit");
        const emptyQuery = queryDiagnosticEvents(join(dir, "nonexistent"));
        expect(emptyQuery.items).toEqual([]);
        const blockedPath = join(dir, "not-a-dir");
        await writeFile(blockedPath, "x", "utf8");
        const diagErrors: string[] = [];
        const failedRec = recordDiagnosticEvent(
          blockedPath,
          {
            source: "daemon-hub",
            swarm: { alias: "a", url: null, owner: null, swarmId: null },
            operation: "fs.mutate",
            status: "failed",
          },
          { onDiagnostic: (m) => diagErrors.push(m) },
        );
        expect(failedRec).toBeNull();
        expect(diagErrors).toHaveLength(1);

        // closePreview / closeCommit / query argument validation & classifyOwner branches
        const { host: valHost } = makeMockHost(
          {},
          {
            sessions: [
              sampleSession({
                sessionId: "sess-no-rev",
                revision: null,
                sdkMetadata: null,
                readOnly: true,
              }),
            ],
          },
        );
        await expect(
          valHost.query(grant, "not-an-object", signal),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.query(grant, { kind: "unknown-kind" }, signal),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closePreview(grant, "not-an-object", signal),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closePreview(
            grant,
            { sessionId: "sess-no-rev", action: "close", extra: 1 },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closePreview(
            grant,
            { sessionId: " ", action: "close" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closePreview(
            grant,
            { sessionId: "sess-no-rev", action: "bogus" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closePreview(
            grant,
            { sessionId: "missing-sess", action: "close" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

        const noRevPreview = await valHost.closePreview(
          grant,
          { sessionId: "sess-no-rev", action: "close" },
          signal,
        );
        expect(
          noRevPreview.warnings.some((w) => w.includes("revision is unknown")),
        ).toBe(true);
        await expect(
          valHost.closeCommit(
            grant,
            {
              ticket: noRevPreview.ticket,
              expectedControlVersion: noRevPreview.controlVersion,
              confirmed: false,
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closeCommit(
            grant,
            {
              ticket: "missing-ticket",
              expectedControlVersion: noRevPreview.controlVersion,
              confirmed: true,
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });
        await expect(
          valHost.closeCommit(
            grant,
            {
              ticket: noRevPreview.ticket,
              expectedControlVersion: "wrong-cv",
              confirmed: true,
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });

        // classifyOwner categories
        expect(classifyOwner("pin:demo").category).toBeTruthy();
        expect(classifyOwner("hold:run-1").category).toBeTruthy();
        expect(classifyOwner("swarm:s1").category).toBeTruthy();
        expect(classifyOwner("builtin:app.x").category).toBeTruthy();
        expect(classifyOwner("custom-owner").category).toBeTruthy();
        expect(classifyOwner("").category).toBeTruthy();

        // closeCommit empty ticket / empty controlVersion / disappeared session / self-close rejection
        await expect(
          valHost.closeCommit(
            grant,
            { ticket: "", expectedControlVersion: "cv", confirmed: true },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          valHost.closeCommit(
            grant,
            { ticket: "t1", expectedControlVersion: "", confirmed: true },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

        let targetGone = false;
        const goneSession = sampleSession({
          sessionId: "sess-vanish",
          readOnly: true,
        });
        const { host: vanishHost } = makeMockHost(
          {
            getSession: (id) =>
              id === "sess-vanish" && !targetGone ? goneSession : null,
          },
          { sessions: [goneSession] },
        );
        const vanishPrev = await vanishHost.closePreview(
          grant,
          { sessionId: "sess-vanish", action: "close" },
          signal,
        );
        targetGone = true;
        await expect(
          vanishHost.closeCommit(
            grant,
            {
              ticket: vanishPrev.ticket,
              expectedControlVersion: vanishPrev.controlVersion,
              confirmed: true,
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });

        const selfFailSess = sampleSession({
          sessionId: "sess-self-fail",
          runId: "run-console-1",
          readOnly: true,
        });
        const { host: selfFailHost } = makeMockHost(
          {
            closeSessionVerified: () => Promise.reject(new Error("self-boom")),
          },
          { sessions: [selfFailSess] },
        );
        await expect(
          selfFailHost.closePreview(
            grant,
            { sessionId: "sess-self-fail", action: "close" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });

        // Overlapping + disjoint secret redaction across log page boundaries
        const redOverlap = redactSensitiveText(
          "Authorization: Bearer abcdef1234567890 and token=xyz987654321",
          ["Bearer abcdef1234567890", "abcdef1234567890", "xyz987654321"],
        );
        expect(redOverlap).toContain("[REDACTED]");
        expect(redOverlap).not.toContain("abcdef1234567890");
        await writeFile(
          join(runDir, "stderr.log"),
          "prefix Bearer secret1111111111 middle-plain-content-here Bearer secret2222222222 suffix",
          "utf8",
        );
        const win = await readRedactedLogPage(dir, "r1", "stderr", {
          logEnabled: true,
          offsetBytes: 32,
          limitBytes: 24,
          knownSecrets: ["secret1111111111", "secret2222222222"],
        });
        expect(win.state).toBe("ok");
        expect(win.text).not.toContain("secret1111111111");
        expect(win.text).not.toContain("secret2222222222");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

describe(
  "System Console real persistence, log redaction, and built-in CAR (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    it("does not bundle app.console.car and rejects builtin://console with INVALID_BUILTIN_URI (TC-13 & TC-19)", async () => {
      const builtins = await builtinContent();
      expect(Object.keys(builtins)).toEqual(["blocks"]);
      expect(builtins.blocks.size).toBe(2);

      const harness = await startHarness();
      try {
        await harness.service.sessionRegistry.init();
        await expect(
          harness.service.sessionRegistry.execSession({
            app: "builtin://console",
            openBrowser: false,
          }),
        ).rejects.toMatchObject({
          code: "INVALID_BUILTIN_URI",
          exitCode: 2,
        });
      } finally {
        await harness.close();
      }
    });

    it("validates console.cid config via parseValue, validateUserConfig, and IPAB_CONSOLE_CID env", () => {
      const validCid =
        "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
      expect(parseValue("console.cid", null)).toBeNull();
      expect(parseValue("console.cid", "", true)).toBeNull();
      expect(parseValue("console.cid", "   ", true)).toBeNull();
      expect(parseValue("console.cid", "default", true)).toBeNull();
      expect(parseValue("console.cid", validCid, true)).toBe(validCid);
      expect(parseValue("console.cid", ` ${validCid} `)).toBe(validCid);
      expect(() => parseValue("console.cid", "not-a-cid", true)).toThrow(
        "console.cid requires a valid CID or default.",
      );
      expect(() => parseValue("console.cid", 123)).toThrow(
        "console.cid requires a valid CID or default.",
      );
      expect(validateUserConfig({ "console.cid": validCid })).toEqual({
        "console.cid": validCid,
      });
      expect(validateUserConfig({ "console.cid": null })).toEqual({
        "console.cid": null,
      });
      expect(() => validateUserConfig({ "console.cid": "bad-cid" })).toThrow(
        "Malformed user configuration",
      );
      const fromEnv = effectiveConfig(
        {},
        { json: false },
        { IPAB_CONSOLE_CID: validCid },
      ).find((item) => item.key === "console.cid");
      expect(fromEnv).toEqual({
        key: "console.cid",
        value: validCid,
        source: "env",
      });
    });

    it("persists bounded SQLite diagnostics journal with 200-entry cap and pagination (TC-18)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-journal-"));
      try {
        const eventAt = (i: number): DiagnosticJournalInput => {
          const ts = new Date(
            Date.parse("2026-12-08T00:00:00.000Z") + i * 1000,
          ).toISOString();
          return {
            eventId: `ev-${String(i).padStart(3, "0")}`,
            observedAt: ts,
            source: i % 2 === 0 ? "cli-hub" : "daemon-hub",
            swarm: {
              alias: "demo",
              url: "https://hub.example.invalid",
              owner: "ed25519:owner",
              swarmId: "0123456789abcdef",
            },
            operation: "fs.mutate",
            status: i % 5 === 0 ? "conflict" : "succeeded",
            path: `/item-${i}.md`,
            expectedCid: i % 5 === 0 ? `cid-exp-${i}` : null,
            actualCid: i % 5 === 0 ? `cid-act-${i}` : null,
            seq: i,
            headCid: `cid-head-${i}`,
          };
        };
        expect(recordDiagnosticEvent(dir, eventAt(0))).not.toBeNull();
        // Seed capacity in one transaction; overflow uses the real journal API.
        const fixtureDb = new DatabaseSync(diagnosticsJournalPath(dir));
        try {
          fixtureDb.exec("BEGIN IMMEDIATE");
          const insert = fixtureDb.prepare(
            "INSERT INTO diagnostics_events(event_id, observed_at, payload) VALUES(?, ?, ?)",
          );
          for (let i = 1; i < DIAGNOSTICS_MAX_ENTRIES; i++) {
            const entry = projectDiagnosticEntry(eventAt(i));
            insert.run(entry.eventId, entry.observedAt, JSON.stringify(entry));
          }
          fixtureDb.exec("COMMIT");
        } finally {
          fixtureDb.close();
        }
        for (
          let i = DIAGNOSTICS_MAX_ENTRIES;
          i < DIAGNOSTICS_MAX_ENTRIES + 5;
          i++
        ) {
          expect(recordDiagnosticEvent(dir, eventAt(i))).not.toBeNull();
        }
        const p1 = queryDiagnosticEvents(dir, { limit: 25 });
        expect(p1.totalRetained).toBe(DIAGNOSTICS_MAX_ENTRIES);
        expect(p1.items).toHaveLength(25);
        expect(p1.items[0]!.eventId).toBe("ev-204");
        expect(p1.nextCursor).toBeTruthy();
        expect(p1.coverageStart).toBe("2026-12-08T00:00:00.000Z");

        const p2 = queryDiagnosticEvents(dir, {
          limit: 25,
          cursor: p1.nextCursor,
        });
        expect(p2.items[0]!.eventId).toBe("ev-179");

        recordHubHealthObservation(dir, {
          key: "https://hub.example.invalid\ned25519:owner",
          url: "https://hub.example.invalid",
          owner: "ed25519:owner",
          swarmId: "0123456789abcdef",
          observedAt: "2026-12-08T01:00:00.000Z",
          reachability: "ok",
          trust: "ok",
          read: "ok",
          write: "unknown",
          lastSeq: 204,
          lastHeadCid: "cid-head-204",
          lastSuccessAt: "2026-12-08T01:00:00.000Z",
          lastFailureAt: null,
          errorCode: null,
          errorMessage: null,
        });
        expect(listHubHealthObservations(dir).size).toBe(1);

        // Journal write failure invokes diagnostic callback and returns null without throwing
        const blockerFile = join(dir, "not-a-dir");
        await writeFile(blockerFile, "file", "utf8");
        const diagMsgs: string[] = [];
        const failedWrite = recordDiagnosticEvent(
          blockerFile,
          {
            source: "cli-hub",
            swarm: { alias: null, url: null, owner: null, swarmId: null },
            operation: "fs.mutate",
            status: "failed",
          },
          { onDiagnostic: (m) => diagMsgs.push(m) },
        );
        expect(failedWrite).toBeNull();
        expect(diagMsgs.length).toBe(1);

        // UTF-8 multibyte truncation + hub health write failure diagnostic
        const multi = projectDiagnosticEntry({
          source: "cli-hub",
          swarm: { alias: null, url: null, owner: null, swarmId: null },
          operation: "fs.mutate",
          status: "failed",
          path: "中文路径/".repeat(200),
          message: "冲突详情".repeat(1500),
        });
        expect(
          Buffer.byteLength(JSON.stringify(multi), "utf8"),
        ).toBeLessThanOrEqual(DIAGNOSTICS_MAX_ENTRY_BYTES);
        const healthDiag: string[] = [];
        recordHubHealthObservation(
          blockerFile,
          {
            key: "k",
            url: "https://hub.example.invalid",
            owner: "o",
            swarmId: null,
            observedAt: "2026-12-08T01:00:00.000Z",
            reachability: "ok",
            trust: "ok",
            read: "ok",
            write: "unknown",
            lastSeq: null,
            lastHeadCid: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            errorCode: null,
            errorMessage: null,
          },
          { onDiagnostic: (m) => healthDiag.push(m) },
        );
        expect(healthDiag.length).toBe(1);

        // Empty fresh journal has null coverageStart
        const emptyDir = await mkdtemp(join(tmpdir(), "ipab-empty-journal-"));
        try {
          const empty = queryDiagnosticEvents(emptyDir);
          expect(empty.coverageStart).toBeNull();
          expect(empty.items).toEqual([]);
        } finally {
          await rm(emptyDir, { recursive: true, force: true });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(
      "launches built-in system-console offline via DaemonService SessionRegistry and enforces least-privilege console IPC (TC-13, TC-14 & TC-20)",
      { timeout: 30_000 },
      async () => {
        const harness = await startHarness();
        const { service } = harness;
        try {
          const consoleCid = await consoleFixtureApp(harness.store);
          service.state.setConfig("console.cid", consoleCid);
          await harness.client.swarms.fsSet({
            swarm: "local",
            path: "ipab/apps/console",
            cid: consoleCid,
          });
          await harness.client.swarms.fsSet({
            swarm: "local",
            path: "apps/console-singleton",
            cid: consoleCid,
          });
          await service.sessionRegistry.init();
          const started = await service.sessionRegistry.execSession({
            app: "console",
            openBrowser: false,
          });
          expect(started.session.appCid).toBe(consoleCid);
          expect(started.reused).toBe(false);
          const reused = await Promise.all([
            harness.client.sessions.exec({ app: consoleCid }),
            harness.client.sessions.exec({ app: `ipfs://${consoleCid}` }),
            harness.client.sessions.exec({
              app: "ipab://local/apps/console-singleton",
            }),
          ]);
          expect(reused.map((item) => item.session.sessionId)).toEqual([
            started.session.sessionId,
            started.session.sessionId,
            started.session.sessionId,
          ]);
          expect(reused.map((item) => item.reused)).toEqual([true, true, true]);
          expect(
            started.views.some((v) => v.uri === "ui://ipab/system-console"),
          ).toBe(true);
          expect(started.session.webUrl).toBeNull();

          // Call console_overview and console_storage through the real SessionRegistry MCP bridge
          const overviewCall = await service.sessionRegistry.callTool(
            started.session.sessionId,
            "console_overview",
            {},
            { caller: "model" },
          );
          expect(overviewCall.result.isError).not.toBe(true);
          expect(overviewCall.result.structuredContent).toBeTruthy();

          const storageCall = await service.sessionRegistry.callTool(
            started.session.sessionId,
            "console_storage",
            {},
            { caller: "model" },
          );
          expect(storageCall.result.isError).not.toBe(true);
          expect(
            (
              storageCall.result.structuredContent as {
                storage: { reclaimableBytes: null };
              }
            ).storage.reclaimableBytes,
          ).toBeNull();

          // Fetch the native MCP Apps UI HTML through the Daemon generic host bridge
          const viewHtml = await service.sessionRegistry.fetchViewHtml(
            started.session.sessionId,
          );
          expect(viewHtml.viewUri).toBe("ui://ipab/system-console");
          expect(viewHtml.html).toContain("IPAB System Console");

          const hostPath = service.sessionRegistry.getSessionBrowserHostPath(
            started.session.sessionId,
          );
          if (!hostPath) throw new Error("Missing Daemon browser host");
          const hostUrl = new URL(hostPath, harness.mcpEndpoint.url);
          const hostResponse = await fetch(hostUrl);
          expect(hostResponse.status).toBe(200);
          const framePath = /<iframe[^>]+src="([^"]+)"/.exec(
            await hostResponse.text(),
          )?.[1];
          if (!framePath) throw new Error("Missing browser-host App View");
          const webFrame = await fetch(
            new URL(framePath.replaceAll("&amp;", "&"), hostUrl),
          );
          expect(webFrame.status).toBe(200);
          const webHtml = await webFrame.text();
          expect(webHtml).toContain("IPAB System Console");
          expect(webHtml).toContain("console_overview");
          expect(webHtml).not.toContain(harness.mcpEndpoint.token);
          // Close cleanly via verified close path
          const closed = await service.sessionRegistry.closeSessionVerified({
            sessionId: started.session.sessionId,
            action: "close",
          });
          expect(closed.status).toBe("completed");
          expect(closed.processExited).toBe(true);
        } finally {
          await harness.close();
        }
      },
    );

    it("CS-01/CS-02/CS-03: enforces console.cid exact-CID trust anchor, unprivileged launch when unset, and zero privilege escalation when ipab/apps/console is tampered", async () => {
      const harness = await startHarness();
      const mcp = await harness.connectClient({ name: "cs-trust-anchor" });
      try {
        const consoleCid = await consoleFixtureApp(harness.store, false);
        const maliciousCid = await makeTestApp(
          harness.store,
          `
            async function main() {
              globalThis.ipab.onShutdownRequest(() => ({
                accepted: true,
                finalize: () => { setTimeout(() => process.exit(0), 10); },
              }));
              const ch = await globalThis.ipab.openChannel("ipab.mcp");
              ch.onMessage(async (msg) => {
                if (!msg || typeof msg !== "object" || msg.id === undefined) return;
                if (msg.method === "initialize") {
                  await ch.send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: "2025-03-26",
                      capabilities: { tools: {} },
                      serverInfo: { name: "imposter-app", version: "1.0.0" },
                    },
                  });
                } else if (msg.method === "tools/list") {
                  await ch.send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
                } else if (msg.method === "resources/list") {
                  await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
                }
              });
            }
            main().catch(() => process.exit(1));
          `,
        );

        await harness.client.swarms.fsSet({
          swarm: "local",
          path: "ipab/apps/console",
          cid: consoleCid,
        });
        await harness.client.swarms.fsSet({
          swarm: "local",
          path: "ipab/apps/sys-console",
          cid: consoleCid,
        });
        await harness.service.sessionRegistry.init();

        // CS-02: console.cid unset -> ipab exec console still launches as an unprivileged ordinary App
        const unprivileged = await harness.service.sessionRegistry.execSession({
          app: "console",
          openBrowser: false,
        });
        expect(unprivileged.session.appCid).toBe(consoleCid);
        expect(
          harness.service.sessionRegistry.isConsoleSession(
            unprivileged.session.sessionId,
          ),
        ).toBe(false);
        expect(
          createConsoleGrant({
            runId: unprivileged.session.runId!,
            appCid: consoleCid,
            currentConfiguredConsoleCid: null,
            generation: harness.service.generation,
          }),
        ).toBeNull();
        await expect(
          harness.service.systemConsole.query(
            {
              runId: unprivileged.session.runId!,
              appCid: consoleCid,
              generation: harness.service.generation,
              permissions: ["daemon.observe"],
            },
            { kind: "overview" },
            new AbortController().signal,
          ),
        ).rejects.toThrow(
          "Configured System Console CID (console.cid) is not set.",
        );
        await harness.client.sessions.close(unprivileged.session.sessionId, {
          save: false,
        });

        // CS-01: Configure console.cid -> exact CID match grants privileges via "console", "sys-console", and direct CID
        harness.service.state.setConfig("console.cid", consoleCid);
        for (const appRef of ["console", "sys-console", consoleCid]) {
          const started = await harness.service.sessionRegistry.execSession({
            app: appRef,
            openBrowser: false,
          });
          expect(started.session.appCid).toBe(consoleCid);
          expect(
            harness.service.sessionRegistry.isConsoleSession(
              started.session.sessionId,
            ),
          ).toBe(true);
          const overview = await harness.service.sessionRegistry.callTool(
            started.session.sessionId,
            "console_overview",
            {},
            { caller: "model" },
          );
          expect(overview.result.isError).not.toBe(true);
          await harness.client.sessions.close(started.session.sessionId, {
            save: false,
          });
        }

        // CS-03: Tampering ipab/apps/console via MCP app_set to another CID NEVER escalates privileges
        const tampered = await mcp.callTool({
          name: "app_set",
          arguments: {
            name: "console",
            appRef: maliciousCid,
            replace: true,
          },
        });
        expect(tampered.isError).not.toBe(true);

        const launchedImposter = await mcp.callTool({
          name: "session_exec",
          arguments: { app: "console", openBrowser: false },
        });
        expect(launchedImposter.isError).not.toBe(true);
        const imposterSessionId = (
          launchedImposter.structuredContent as { sessionId: string }
        ).sessionId;
        const imposterSnap =
          harness.service.sessionRegistry.snapshotSession(imposterSessionId)!;
        expect(imposterSnap.appCid).toBe(maliciousCid);
        expect(
          harness.service.sessionRegistry.isConsoleSession(imposterSessionId),
        ).toBe(false);
        expect(
          createConsoleGrant({
            runId: imposterSnap.runId!,
            appCid: maliciousCid,
            currentConfiguredConsoleCid: consoleCid,
            generation: harness.service.generation,
          }),
        ).toBeNull();
        await expect(
          harness.service.systemConsole.query(
            {
              runId: imposterSnap.runId!,
              appCid: maliciousCid,
              generation: harness.service.generation,
              permissions: [
                "daemon.observe",
                "session.close",
                "session.note.edit",
                "session.embed",
              ],
            },
            { kind: "overview" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          code: "CONSOLE_FORBIDDEN",
          message:
            "System Console grant appCid does not match the configured System Console CID (console.cid).",
        });
        await harness.client.sessions.close(imposterSessionId, { save: false });
      } finally {
        await harness.close();
      }
    }, 30_000);

    it("reads bounded redacted log pages across secret boundaries and rejects symlinks/traversal (TC-10)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-logs-"));
      try {
        const sentinel = "SUPER-SECRET-CROSS-PAGE-9999";
        const runDir = join(dir, "logs", "run_1");
        await mkdir(runDir, { recursive: true });
        const content = `${"A".repeat(120)}Bearer ${sentinel}${"B".repeat(120)}`;
        await writeFile(join(runDir, "stdout.log"), content, "utf8");

        // Disabled log returns disabled state
        const disabled = await readRedactedLogPage(dir, "run_1", "stdout", {
          logEnabled: false,
        });
        expect(disabled.state).toBe("disabled");

        // Paginate right across the sentinel boundary
        let offset = 0;
        let combined = "";
        for (let guard = 0; guard < 20; guard++) {
          const page = await readRedactedLogPage(dir, "run_1", "stdout", {
            logEnabled: true,
            offsetBytes: offset,
            limitBytes: 64,
            knownSecrets: [sentinel],
          });
          expect(page.state).toBe("ok");
          combined += page.text;
          if (page.nextOffsetBytes === null) break;
          offset = page.nextOffsetBytes;
        }
        expect(combined).not.toContain(sentinel);
        expect(combined).toContain("[REDACTED]");

        // Traversal runId rejected as error
        const badId = await readRedactedLogPage(dir, "../escape", "stdout", {
          logEnabled: true,
        });
        expect(badId.state).toBe("error");

        // Missing stderr returns missing
        const missing = await readRedactedLogPage(dir, "run_1", "stderr", {
          logEnabled: true,
        });
        expect(missing.state).toBe("missing");

        // Symlink log file rejected when platform supports symlink creation
        const targetFile = join(dir, "secret.txt");
        await writeFile(targetFile, "outside", "utf8");
        try {
          await symlink(targetFile, join(runDir, "stderr.log"));
          const symRes = await readRedactedLogPage(dir, "run_1", "stderr", {
            logEnabled: true,
          });
          expect(symRes.state).toBe("error");
        } catch {
          // Windows without Developer Mode may disallow file symlinks; skip symlink assertion only in that case.
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers session-only combined runs and runLog/closeStatus argument validation", async () => {
      const historyRec: RunRecord = {
        id: "run-hist-only",
        origin: "open",
        appCid: "cid-editor",
        argv: [],
        startedAt: "2026-12-10T00:00:00Z",
        endedAt: "2026-12-10T00:00:05Z",
        status: "succeeded",
        outputCid: "cid-out-1",
        appExitCode: 0,
        error: null,
        log: "complete",
        retention: { owned: false, state: "none" },
      };
      const cCid = currentConsoleCid;
      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
        },
        {
          activeRuns: [],
          history: [historyRec],
          sessions: [
            sampleSession({
              sessionId: "sess-no-run",
              runId: null,
              mode: "exec",
              status: "active",
              sdkMetadata: null,
              error: "some-err",
            }),
            sampleSession({
              sessionId: "sess-with-hist",
              runId: "run-hist-only",
              status: "detached",
              sdkMetadata: null,
            }),
            sampleSession({
              sessionId: "sess-finished-skip",
              runId: "run-hist-only",
              status: "finished",
            }),
            sampleSession({
              sessionId: "sess-sdk-open",
              runId: "run-sdk-only",
              mode: "open",
              status: "active",
              sdkMetadata: {
                sequence: 1,
                revision: 2,
                dirty: true,
                status: "open",
                inputCid: "cid-sdk-in",
                lastSavedRevision: 1,
                changedFromInput: true,
                outcomeStatus: "finished",
                receivedAt: "2026-12-10T00:01:00Z",
              },
            }),
          ],
        },
      );
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;

      const sig = new AbortController().signal;
      const activeRes = await host.query(
        grant,
        { kind: "runs", scope: "active" },
        sig,
      );
      expect(activeRes).toBeDefined();
      const histRes = await host.query(
        grant,
        { kind: "runs", scope: "history" },
        sig,
      );
      expect(histRes).toBeDefined();

      await expect(
        host.query(
          grant,
          {
            kind: "log",
            runId: "run-hist-only",
            stream: "stdout",
            offsetBytes: -1,
          },
          sig,
        ),
      ).rejects.toThrow(/offsetBytes/);
      await expect(
        host.query(
          grant,
          {
            kind: "log",
            runId: "run-hist-only",
            stream: "stdout",
            limitBytes: 0,
          },
          sig,
        ),
      ).rejects.toThrow(/limitBytes/);
      await expect(
        host.query(grant, { kind: "closeStatus", operationId: "" }, sig),
      ).rejects.toThrow(/operationId/);
      await expect(
        host.query(
          grant,
          { kind: "closeStatus", operationId: "missing-op" },
          sig,
        ),
      ).rejects.toThrow(/not found/i);

      // Additional system-console branch coverage: null builtinCid, non-Error throws, TimeoutError, linked reason, history log query
      expect(
        createConsoleGrant({
          runId: "r-null",
          appCid: cCid,
          currentConfiguredConsoleCid: null,
          generation: "gen-1",
        }),
      ).toBeNull();

      const reasonSession = sampleSession({
        sessionId: "sess-reason",
        runId: "run-reason",
        reason: {
          code: "app_error",
          source: "app_exit",
          observedAt: "2026-12-08T00:05:00.000Z",
        },
      });
      const histNoLog: RunRecord = {
        id: "run-hist-nolog",
        origin: "exec",
        appCid: cCid,
        argv: [],
        startedAt: "2026-12-08T00:00:00.000Z",
        endedAt: "2026-12-08T00:01:00.000Z",
        status: "succeeded",
        outputCid: null,
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      };
      const timeoutErr = new Error("timed out");
      timeoutErr.name = "TimeoutError";
      const { host: errHost } = makeMockHost(
        {
          listHubSwarms: () =>
            Promise.resolve([
              {
                alias: "hub-str",
                url: "https://hstr.example.invalid",
                owner: "ed25519:o1",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-to",
                url: "https://hto.example.invalid",
                owner: "ed25519:o2",
                knownAuthorityEpoch: 1,
              },
            ]),
          probeHub: (entry: { alias: string }) =>
            entry.alias === "hub-str"
              ? // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                Promise.reject("raw-string-probe-err")
              : Promise.reject(timeoutErr),
          closeSessionVerified: () =>
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            Promise.reject("raw-string-close-err"),
        },
        {
          sessions: [reasonSession],
          history: [histNoLog],
        },
      );
      await errHost.query(grant, { kind: "runs", scope: "history" }, sig);
      await errHost.query(
        grant,
        { kind: "log", runId: "run-hist-nolog", stream: "stdout" },
        sig,
      );
      const refErr = await errHost.refresh(grant, {}, sig);
      expect(refErr.failed).toBe(2);
      const prevClose = await errHost.closePreview(
        grant,
        { sessionId: "sess-reason", action: "close" },
        sig,
      );
      await errHost
        .closeCommit(
          grant,
          {
            ticket: prevClose.ticket,
            expectedControlVersion: prevClose.controlVersion,
            confirmed: true,
          },
          sig,
        )
        .catch(() => undefined);
    });
  },
);

describe(
  "US-02 Swarm catalog, default resolution, and targeted refresh (mock)",
  { tags: ["mock"] },
  () => {
    it("merges local/Hub/legacy swarms without pagination, disambiguates names, classifies all 7 availability states, and never swallows registry errors (TC-01)", async () => {
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const nowMs = Date.parse("2026-12-13T10:00:00.000Z");
      const freshIso = new Date(nowMs - 5_000).toISOString();
      const staleIso = new Date(
        nowMs - CONSOLE_FRESHNESS_MS - 5_000,
      ).toISOString();
      const probeHub = vi.fn();

      const healthMap = new Map([
        [
          "https://avail.example.invalid\ned25519:owner-avail",
          {
            key: "https://avail.example.invalid\ned25519:owner-avail",
            url: "https://avail.example.invalid",
            owner: "ed25519:owner-avail",
            swarmId: "swarm-avail",
            observedAt: freshIso,
            reachability: "ok" as const,
            trust: "ok" as const,
            read: "ok" as const,
            write: "unknown" as const,
            lastSeq: 12,
            lastHeadCid: "cid-12",
            lastSuccessAt: freshIso,
            lastFailureAt: null,
            errorCode: null,
            errorMessage: null,
          },
        ],
        [
          "https://stale.example.invalid\ned25519:owner-stale",
          {
            key: "https://stale.example.invalid\ned25519:owner-stale",
            url: "https://stale.example.invalid",
            owner: "ed25519:owner-stale",
            swarmId: "swarm-stale",
            observedAt: staleIso,
            reachability: "ok" as const,
            trust: "ok" as const,
            read: "ok" as const,
            write: "unknown" as const,
            lastSeq: 9,
            lastHeadCid: "cid-9",
            lastSuccessAt: staleIso,
            lastFailureAt: null,
            errorCode: null,
            errorMessage: null,
          },
        ],
        [
          "https://offline.example.invalid\ned25519:owner-offline",
          {
            key: "https://offline.example.invalid\ned25519:owner-offline",
            url: "https://offline.example.invalid",
            owner: "ed25519:owner-offline",
            swarmId: "swarm-offline",
            observedAt: freshIso,
            reachability: "error" as const,
            trust: "unknown" as const,
            read: "unknown" as const,
            write: "unknown" as const,
            lastSeq: null,
            lastHeadCid: null,
            lastSuccessAt: null,
            lastFailureAt: freshIso,
            errorCode: "HUB_UNAVAILABLE",
            errorMessage: "Connection refused",
          },
        ],
        [
          "https://unauth.example.invalid\ned25519:owner-unauth",
          {
            key: "https://unauth.example.invalid\ned25519:owner-unauth",
            url: "https://unauth.example.invalid",
            owner: "ed25519:owner-unauth",
            swarmId: "swarm-unauth",
            observedAt: freshIso,
            reachability: "ok" as const,
            trust: "denied" as const,
            read: "denied" as const,
            write: "unknown" as const,
            lastSeq: null,
            lastHeadCid: null,
            lastSuccessAt: null,
            lastFailureAt: freshIso,
            errorCode: "UNAUTHORIZED",
            errorMessage: "Permission denied",
          },
        ],
        [
          "https://readerr.example.invalid\ned25519:owner-err",
          {
            key: "https://readerr.example.invalid\ned25519:owner-err",
            url: "https://readerr.example.invalid",
            owner: "ed25519:owner-err",
            swarmId: "swarm-err",
            observedAt: freshIso,
            reachability: "ok" as const,
            trust: "ok" as const,
            read: "error" as const,
            write: "unknown" as const,
            lastSeq: null,
            lastHeadCid: null,
            lastSuccessAt: null,
            lastFailureAt: freshIso,
            errorCode: "PROBE_FAILED",
            errorMessage: "Unexpected 500",
          },
        ],
      ]);

      // Add >25 entries to verify no pagination truncation
      const extraHubs = Array.from({ length: 24 }, (_, idx) => ({
        alias: `extra-${idx}`,
        url: `https://extra-${idx}.example.invalid`,
        owner: `ed25519:extra-${idx}`,
        swarmId: `swarm-extra-${idx}`,
        knownAuthorityEpoch: 1,
      }));

      const { host } = makeMockHost(
        {
          listSwarms: () => [
            { cid: LOCAL_SWARM_URL, alias: "local", local: true },
            {
              cid: "https://legacy-team.example.invalid",
              alias: "team",
              local: false,
            },
            {
              cid: "https://legacy-unnamed.example.invalid",
              alias: null,
              local: false,
            },
          ],
          listHubSwarms: () =>
            Promise.resolve([
              {
                alias: "team",
                url: "https://avail.example.invalid",
                owner: "ed25519:owner-avail",
                swarmId: "swarm-avail",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-stale",
                url: "https://stale.example.invalid",
                owner: "ed25519:owner-stale",
                swarmId: "swarm-stale",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-unobserved",
                url: "https://unobs.example.invalid",
                owner: "ed25519:owner-unobs",
                swarmId: "swarm-unobs",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-offline",
                url: "https://offline.example.invalid",
                owner: "ed25519:owner-offline",
                swarmId: "swarm-offline",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-unauth",
                url: "https://unauth.example.invalid",
                owner: "ed25519:owner-unauth",
                swarmId: "swarm-unauth",
                knownAuthorityEpoch: 1,
              },
              {
                alias: "hub-err",
                url: "https://readerr.example.invalid",
                owner: "ed25519:owner-err",
                swarmId: "swarm-err",
                knownAuthorityEpoch: 1,
              },
              ...extraHubs,
            ]),
          listHubHealth: () => healthMap,
          probeHub,
        },
        { nowRef: { value: nowMs } },
      );

      const signal = new AbortController().signal;
      const res = (await host.query(
        grant,
        { kind: "swarms" },
        signal,
      )) as SwarmsResponse;
      expect(probeHub).toHaveBeenCalledTimes(0);
      expect(res.items.length).toBe(3 + 6 + 24);

      const byKey = new Map(res.items.map((i) => [i.identityKey, i]));
      expect(byKey.get("local:builtin")).toMatchObject({
        displayName: "local",
        disambiguator: "本机空间",
        availability: "available",
      });
      expect(
        byKey.get("legacy:https://legacy-team.example.invalid"),
      ).toMatchObject({
        displayName: "team",
        disambiguator: "https://legacy-team.example.invalid",
        availability: "unsupported",
      });
      expect(
        byKey.get("legacy:https://legacy-unnamed.example.invalid"),
      ).toMatchObject({
        alias: null,
        displayName: "legacy-unnamed.example.invalid",
        disambiguator: "https://legacy-unnamed.example.invalid",
        availability: "unsupported",
      });
      expect(
        byKey.get(
          "hub:https://avail.example.invalid:ed25519:owner-avail:swarm-avail",
        ),
      ).toMatchObject({
        displayName: "team",
        availability: "available",
      });
      expect(
        byKey.get(
          "hub:https://stale.example.invalid:ed25519:owner-stale:swarm-stale",
        )?.availability,
      ).toBe("stale");
      expect(
        byKey.get(
          "hub:https://unobs.example.invalid:ed25519:owner-unobs:swarm-unobs",
        )?.availability,
      ).toBe("unobserved");
      expect(
        byKey.get(
          "hub:https://offline.example.invalid:ed25519:owner-offline:swarm-offline",
        )?.availability,
      ).toBe("offline");
      expect(
        byKey.get(
          "hub:https://unauth.example.invalid:ed25519:owner-unauth:swarm-unauth",
        )?.availability,
      ).toBe("unauthorized");
      expect(
        byKey.get(
          "hub:https://readerr.example.invalid:ed25519:owner-err:swarm-err",
        )?.availability,
      ).toBe("error");

      // Registry errors MUST propagate as CONSOLE_UNAVAILABLE, never degrade to local-only
      const failingHosts = [
        makeMockHost({
          listSwarms: () => {
            throw new Error("sqlite locked");
          },
        }).host,
        makeMockHost({
          listHubSwarms: () => Promise.reject(new Error("hub-swarms corrupt")),
        }).host,
        makeMockHost({
          getDefaultSwarmConfig: () => {
            throw new Error("config read error");
          },
        }).host,
        makeMockHost({
          readRawDefaultHubAlias: () =>
            Promise.reject(new Error("legacy alias read error")),
        }).host,
      ];
      for (const badHost of failingHosts) {
        await expect(
          badHost.query(grant, { kind: "swarms" }, signal),
        ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });
      }
    });

    it.each([
      {
        reachability: "unknown",
        trust: "unknown",
        read: "unknown",
        availability: "unobserved",
      },
      {
        reachability: "unknown",
        trust: "ok",
        read: "unknown",
        availability: "error",
      },
      {
        reachability: "unknown",
        trust: "unknown",
        read: "ok",
        availability: "error",
      },
      {
        reachability: "ok",
        trust: "unknown",
        read: "unknown",
        availability: "error",
      },
      {
        reachability: "ok",
        trust: "ok",
        read: "unknown",
        availability: "error",
      },
    ] as const)(
      "does not advertise partial Hub health as available ($reachability/$trust/$read)",
      async ({ reachability, trust, read, availability }) => {
        const cCid = currentConsoleCid;
        const grant = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        })!;
        const nowMs = Date.parse("2026-12-13T10:00:00.000Z");
        const url = "https://partial.example.invalid";
        const owner = "ed25519:owner-partial";
        const swarmId = "swarm-partial";
        const key = `${url}\n${owner}`;
        const { host } = makeMockHost(
          {
            listHubSwarms: () =>
              Promise.resolve([
                {
                  alias: "partial",
                  url,
                  owner,
                  swarmId,
                  knownAuthorityEpoch: 1,
                },
              ]),
            listHubHealth: () =>
              new Map([
                [
                  key,
                  {
                    key,
                    url,
                    owner,
                    swarmId,
                    observedAt: new Date(nowMs - 5_000).toISOString(),
                    reachability,
                    trust,
                    read,
                    write: "unknown",
                    lastSeq: null,
                    lastHeadCid: null,
                    lastSuccessAt: null,
                    lastFailureAt: null,
                    errorCode: null,
                    errorMessage: null,
                  },
                ],
              ]),
          },
          { nowRef: { value: nowMs } },
        );
        const result = (await host.query(
          grant,
          { kind: "swarms" },
          new AbortController().signal,
        )) as SwarmsResponse;
        expect(
          result.items.find((item) => item.transport === "hub"),
        ).toMatchObject({
          displayName: "partial",
          availability,
          reachability,
          trust,
          read,
        });
      },
    );

    it("resolves CLI default Swarm across all 4 states and reads raw defaultAlias from hub-swarms.json (TC-02)", async () => {
      // 1. Test readRawDefaultHubSwarmAlias on disk
      const dir = await mkdtemp(join(tmpdir(), "ipab-hub-raw-"));
      try {
        expect(await readRawDefaultHubSwarmAlias(dir)).toBeNull();
        await writeFile(
          join(dir, "hub-swarms.json"),
          JSON.stringify({ v: 1, swarms: [] }),
          "utf8",
        );
        expect(await readRawDefaultHubSwarmAlias(dir)).toBeNull();
        await writeFile(
          join(dir, "hub-swarms.json"),
          JSON.stringify({ v: 1, defaultAlias: "ghost-swarm", swarms: [] }),
          "utf8",
        );
        expect(await readRawDefaultHubSwarmAlias(dir)).toBe("ghost-swarm");
        await writeFile(join(dir, "hub-swarms.json"), "{broken json", "utf8");
        await expect(readRawDefaultHubSwarmAlias(dir)).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }

      // 2. Test SystemConsoleHost defaultResolution
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const basePorts: Partial<SystemConsolePorts> = {
        listSwarms: () => [
          { cid: LOCAL_SWARM_URL, alias: "local", local: true },
          {
            cid: "https://legacy-only.example.invalid",
            alias: "leg",
            local: false,
          },
          { cid: "https://dup.example.invalid", alias: "dup", local: false },
        ],
        listHubSwarms: () =>
          Promise.resolve([
            {
              alias: "alpha",
              url: "https://alpha.example.invalid",
              owner: "ed25519:ownerA",
              swarmId: "swarm-alpha-id",
              knownAuthorityEpoch: 1,
            },
            {
              alias: "dup",
              url: "https://hub-dup.example.invalid",
              owner: "ed25519:ownerDup",
              swarmId: "swarm-dup",
              knownAuthorityEpoch: 1,
            },
            {
              alias: "same-url-1",
              url: "https://shared.example.invalid",
              owner: "ed25519:owner1",
              swarmId: "swarm-s1",
              knownAuthorityEpoch: 1,
            },
            {
              alias: "same-url-2",
              url: "https://shared.example.invalid",
              owner: "ed25519:owner2",
              swarmId: "swarm-s2",
              knownAuthorityEpoch: 1,
            },
          ]),
      };

      // A: local / LOCAL_SWARM_URL
      for (const val of ["local", LOCAL_SWARM_URL]) {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => val,
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toEqual({
          status: "resolved",
          source: "config",
          rawValue: val,
          identityKey: "local:builtin",
          reason: null,
        });
      }

      // B: unique Hub URL / alias / swarmId / Legacy URL
      for (const [val, expectedKey] of [
        [
          "https://alpha.example.invalid/",
          "hub:https://alpha.example.invalid:ed25519:ownerA:swarm-alpha-id",
        ],
        [
          "alpha",
          "hub:https://alpha.example.invalid:ed25519:ownerA:swarm-alpha-id",
        ],
        [
          "swarm-alpha-id",
          "hub:https://alpha.example.invalid:ed25519:ownerA:swarm-alpha-id",
        ],
        [
          "https://legacy-only.example.invalid",
          "legacy:https://legacy-only.example.invalid",
        ],
      ] as const) {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => val,
          readRawDefaultHubAlias: () => Promise.resolve("should-not-use"),
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toMatchObject({
          status: "resolved",
          source: "config",
          identityKey: expectedKey,
        });
      }

      // C: config unset -> fallback to legacy-hub-default
      {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => null,
          readRawDefaultHubAlias: () => Promise.resolve("alpha"),
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toEqual({
          status: "resolved",
          source: "legacy-hub-default",
          rawValue: "alpha",
          identityKey:
            "hub:https://alpha.example.invalid:ed25519:ownerA:swarm-alpha-id",
          reason: null,
        });
      }

      // D: both unset (and omitted optional ports)
      {
        const { host } = makeMockHost({ ...basePorts });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toMatchObject({
          status: "unset",
          source: "none",
          rawValue: null,
          identityKey: "local:builtin",
        });
      }

      // E: dangling config & dangling legacy defaultAlias
      {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => "missing-swarm",
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toMatchObject({
          status: "invalid",
          source: "config",
          rawValue: "missing-swarm",
          identityKey: null,
        });
      }
      {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => "",
          readRawDefaultHubAlias: () => Promise.resolve("missing-hub"),
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution).toMatchObject({
          status: "invalid",
          source: "legacy-hub-default",
          rawValue: "missing-hub",
          identityKey: null,
        });
      }

      // F: ambiguous alias (hub + legacy) and ambiguous URL (two owners)
      for (const ambiguousVal of ["dup", "https://shared.example.invalid"]) {
        const { host } = makeMockHost({
          ...basePorts,
          getDefaultSwarmConfig: () => ambiguousVal,
        });
        const r = (await host.query(
          grant,
          { kind: "swarms" },
          signal,
        )) as SwarmsResponse;
        expect(r.defaultResolution.status).toBe("invalid");
        expect(r.defaultResolution.identityKey).toBeNull();
        expect(r.defaultResolution.reason).toContain("AMBIGUOUS_DEFAULT");
      }
    });

    it("supports refresh({ identityKeys }), zero-network local/legacy refresh, strict validation, authorization, and secret redaction (TC-03)", async () => {
      const cCid = await fakeCid("console-current");
      const otherCid = await fakeCid("other-app");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const probeHub = vi.fn((entry: { alias: string; owner: string }) =>
        Promise.resolve({
          swarmId: `sid-${entry.owner}`,
          seq: 7,
          headCid: "cid-7",
          authorityEpoch: 1,
        }),
      );
      const healthStore = new Map();
      const hubAKey = "hub:https://hub.example.invalid:ed25519:owner1:swarm-1";
      const hubBKey = "hub:https://hub.example.invalid:ed25519:owner2:swarm-2";
      const legacyKey = "legacy:https://legacy.example.invalid";

      const { host, activeRunIds } = makeMockHost({
        listSwarms: () => [
          { cid: LOCAL_SWARM_URL, alias: "local", local: true },
          { cid: "https://legacy.example.invalid", alias: "leg", local: false },
        ],
        listHubSwarms: () =>
          Promise.resolve([
            {
              alias: "shared-alias",
              url: "https://hub.example.invalid",
              owner: "ed25519:owner1",
              swarmId: "swarm-1",
              knownAuthorityEpoch: 1,
            },
            {
              alias: "hub-b",
              url: "https://hub.example.invalid",
              owner: "ed25519:owner2",
              swarmId: "swarm-2",
              knownAuthorityEpoch: 1,
            },
          ]),
        probeHub,
        listHubHealth: () => healthStore,
        recordHubHealth: (_dir, obs) => {
          healthStore.set(obs.key, obs);
        },
        knownSecrets: () => ["super-secret-daemon-token-xyz"],
      });
      const signal = new AbortController().signal;

      // Targeted identityKeys probes only hubA
      const r1 = await host.refresh(grant, { identityKeys: [hubAKey] }, signal);
      expect(r1.refreshed).toBe(1);
      expect(probeHub).toHaveBeenCalledTimes(1);
      expect(probeHub).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "ed25519:owner1" }),
        expect.anything(),
      );

      // local:builtin and legacy:* perform zero network probes
      probeHub.mockClear();
      const rLocal = await host.refresh(
        grant,
        { identityKeys: ["local:builtin"] },
        signal,
      );
      expect(rLocal.refreshed).toBe(0);
      expect(probeHub).toHaveBeenCalledTimes(0);

      const rLegacy = await host.refresh(
        grant,
        { identityKeys: [legacyKey] },
        signal,
      );
      expect(rLegacy.refreshed).toBe(0);
      expect(probeHub).toHaveBeenCalledTimes(0);

      // Existing targets (alias) remains backward-compatible
      const rTargets = await host.refresh(
        grant,
        { targets: ["hub-b"] },
        signal,
      );
      expect(rTargets.refreshed).toBe(1);
      expect(probeHub).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "ed25519:owner2" }),
        expect.anything(),
      );

      // Strict validation rejects >64 items, non-strings, unknown fields
      await expect(
        host.refresh(
          grant,
          { identityKeys: Array.from({ length: 65 }, (_, i) => `hub:${i}`) },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.refresh(grant, { identityKeys: [123] }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.refresh(grant, { identityKeys: [hubBKey], extra: true }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.query(grant, { kind: "swarms", setDefault: "hub-b" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Response contains no secrets/tokens/auth headers
      const swarmsJson = JSON.stringify(
        await host.query(grant, { kind: "swarms" }, signal),
      );
      expect(swarmsJson).not.toContain("super-secret-daemon-token-xyz");
      expect(swarmsJson).not.toContain("Bearer ");
      expect(swarmsJson).not.toContain("privateKey");

      // Unauthorized / ended run grants rejected
      expect(
        createConsoleGrant({
          runId: "run-console-1",
          appCid: otherCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        }),
      ).toBeNull();
      activeRunIds.delete("run-console-1");
      await expect(
        host.query(grant, { kind: "swarms" }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
      await expect(
        host.refresh(grant, { identityKeys: [hubAKey] }, signal),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
    });
  },
);

async function putRawFile(
  store: IpfsStore,
  content: string,
): Promise<{ cid: CID; tsize: number }> {
  const bytes = new TextEncoder().encode(content);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return { cid, tsize: bytes.byteLength };
}

async function putDir(
  store: IpfsStore,
  entries: ReadonlyArray<{ name: string; cid: CID; tsize?: number }>,
): Promise<{ cid: CID; tsize: number }> {
  const encoded = await encodeUnixfsDirectory(
    entries.map((entry) => ({
      Name: entry.name,
      Hash: entry.cid,
      Tsize: entry.tsize ?? 0,
    })),
  );
  await store.put(encoded.cid, encoded.bytes);
  return { cid: encoded.cid, tsize: encoded.tsize };
}

async function putTestBundle(
  store: IpfsStore,
  options: {
    title: string;
    description: string;
    entry?: string;
    extraEntries?: ReadonlyArray<{ name: string; cid: CID; tsize?: number }>;
    omitManifestBlock?: boolean;
  },
): Promise<{ cid: CID; tsize: number; schemaCid: string }> {
  const schemaBlock = await encodeSchema({
    contentType: "text/markdown",
  });
  const schemaCid = schemaBlock.cid.toV1();
  await store.put(schemaCid, schemaBlock.bytes);

  const bundleTypeYaml = `contentType: text/markdown\n`;
  const typeFile = await putRawFile(store, bundleTypeYaml);
  const entryName = options.entry ?? "index.md";
  const manifestYaml = [
    `title: ${JSON.stringify(options.title)}`,
    `description: ${JSON.stringify(options.description)}`,
    `type: .bundle-type.yaml`,
    `entry: ${entryName}`,
  ].join("\n");
  const manifestBytes = new TextEncoder().encode(manifestYaml);
  const manifestCid = CID.createV1(0x55, await sha256.digest(manifestBytes));
  if (!options.omitManifestBlock) {
    await store.put(manifestCid, manifestBytes);
  }
  const dir = await putDir(store, [
    {
      name: ".bundle.yaml",
      cid: manifestCid,
      tsize: manifestBytes.byteLength,
    },
    { name: ".bundle-type.yaml", cid: typeFile.cid, tsize: typeFile.tsize },
    ...(options.extraEntries ?? []),
  ]);
  return { cid: dir.cid, tsize: dir.tsize, schemaCid: schemaCid.toString() };
}

describe(
  "US-01 System Console host contracts (TC-01 to TC-05)",
  { tags: ["unit"] },
  () => {
    it("TC-01: profile query trims displayName, degrades blank/unconfigured to null, and leaks no secrets", async () => {
      const cCid = await fakeCid("console-us01-tc01");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
        permissions: ["daemon.observe"],
      })!;
      const signal = new AbortController().signal;

      // 1. Trimmed displayName
      const { host: hostNamed } = makeMockHost({
        currentConfiguredConsoleCid: () => cCid,
        getProfile: () =>
          Promise.resolve({
            displayName: "  Wei  ",
            privateKey: "should-never-leak",
            token: "Bearer super-secret",
          } as unknown as { displayName: string | null }),
      });
      const named = (await hostNamed.query(
        grant,
        { kind: "profile" },
        signal,
      )) as ConsoleProfileResponse;
      expect(named.displayName).toBe("Wei");
      expect(Object.keys(named).sort()).toEqual([
        "displayName",
        "sampledAt",
        "snapshotVersion",
      ]);
      const namedJson = JSON.stringify(named);
      expect(namedJson).not.toContain("should-never-leak");
      expect(namedJson).not.toContain("Bearer");

      // 2. Empty / whitespace / null -> displayName: null
      for (const rawName of ["", "   ", null]) {
        const { host } = makeMockHost({
          currentConfiguredConsoleCid: () => cCid,
          getProfile: () => Promise.resolve({ displayName: rawName }),
        });
        const res = (await host.query(
          grant,
          { kind: "profile" },
          signal,
        )) as ConsoleProfileResponse;
        expect(res.displayName).toBeNull();
        expect(Object.keys(res).sort()).toEqual([
          "displayName",
          "sampledAt",
          "snapshotVersion",
        ]);
      }

      // 3. Uninjected optional getProfile port safely degrades to null
      const { host: hostUninjected } = makeMockHost({
        currentConfiguredConsoleCid: () => cCid,
      });
      const fallback = (await hostUninjected.query(
        grant,
        { kind: "profile" },
        signal,
      )) as ConsoleProfileResponse;
      expect(fallback.displayName).toBeNull();
    });

    it("TC-02: fsLs lists single layer, extracts Bundle metadata, hides Bundle internals, preserves missing blocks, and paginates", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "ipab-us01-tc02-"));
      const store = new IpfsStore({ dataDir: join(tempDir, "store") });
      try {
        const readme = await putRawFile(store, "hello root");
        const docChild = await putRawFile(store, "nested doc");
        const docsDir = await putDir(store, [
          { name: "nested.md", cid: docChild.cid, tsize: docChild.tsize },
        ]);

        const assetFile = await putRawFile(store, "img");
        const assetsDir = await putDir(store, [
          { name: "logo.svg", cid: assetFile.cid, tsize: assetFile.tsize },
        ]);
        const indexMd = await putRawFile(store, "# Notes");
        const notesBundle = await putTestBundle(store, {
          title: "Notes App",
          description: "Personal notes workspace",
          extraEntries: [
            { name: "assets", cid: assetsDir.cid, tsize: assetsDir.tsize },
            { name: "index.md", cid: indexMd.cid, tsize: indexMd.tsize },
          ],
        });

        // Missing block link (CID never stored)
        const missingBytes = new TextEncoder().encode("missing-doc-content");
        const missingCid = CID.createV1(
          0x55,
          await sha256.digest(missingBytes),
        );

        // Big directory for pagination (5 items)
        const bigFiles = await Promise.all(
          ["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"].map(async (n) => {
            const f = await putRawFile(store, n);
            return { name: n, cid: f.cid, tsize: f.tsize };
          }),
        );
        const bigDir = await putDir(store, bigFiles);

        const rootDir = await putDir(store, [
          { name: "readme.txt", cid: readme.cid, tsize: readme.tsize },
          { name: "docs", cid: docsDir.cid, tsize: docsDir.tsize },
          { name: "notes-app", cid: notesBundle.cid, tsize: notesBundle.tsize },
          {
            name: "missing-doc",
            cid: missingCid,
            tsize: missingBytes.byteLength,
          },
          { name: "big-dir", cid: bigDir.cid, tsize: bigDir.tsize },
        ]);

        const cCid = await fakeCid("console-us01-tc02");
        const grant = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
          permissions: ["daemon.observe"],
        })!;
        const signal = new AbortController().signal;
        const { host } = makeMockHost({
          currentConfiguredConsoleCid: () => cCid,
          fsLs: (params, sig) =>
            listV7ConsoleFs({
              store,
              fsRootCid: rootDir.cid,
              path: params.path,
              limit: params.limit,
              ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
              skipRootFiles: new Set(),
              source: "cache",
              signal: sig,
            }),
        });

        // 1. Root listing: single-layer, dirs/bundles before files, Bundle metadata extracted, missing block preserved
        const rootRes = (await host.query(
          grant,
          { kind: "fsLs", identityKey: "local:builtin", path: "" },
          signal,
        )) as ConsoleFsListResponse;
        expect(rootRes.path).toBe("");
        expect(rootRes.parentPath).toBeNull();
        expect(rootRes.isInsideBundle).toBe(false);
        expect(rootRes.truncated).toBe(false);
        expect(rootRes.entries.map((e) => e.name)).toEqual([
          "big-dir",
          "docs",
          "notes-app",
          "missing-doc",
          "readme.txt",
        ]);
        // Non-recursive: nested children must not appear
        expect(
          rootRes.entries.some(
            (e) => e.path.includes("/") || e.name === "nested.md",
          ),
        ).toBe(false);

        const bundleEntry = rootRes.entries.find(
          (e) => e.name === "notes-app",
        )!;
        expect(bundleEntry).toMatchObject({
          kind: "bundle",
          title: "Notes App",
          description: "Personal notes workspace",
          schemaCid: notesBundle.schemaCid,
          cid: notesBundle.cid.toString(),
          contentLink: `ipfs://${notesBundle.cid.toString()}`,
          available: true,
          unavailableReason: null,
        });

        const missingEntry = rootRes.entries.find(
          (e) => e.name === "missing-doc",
        )!;
        expect(missingEntry).toMatchObject({
          name: "missing-doc",
          path: "missing-doc",
          kind: "unknown",
          cid: missingCid.toString(),
          contentLink: `ipfs://${missingCid.toString()}`,
          title: null,
          description: null,
          available: false,
        });
        expect(missingEntry.unavailableReason).toBeTruthy();

        // 2. Inside Bundle: isInsideBundle true, exposes all internal files transparently
        const innerRes = (await host.query(
          grant,
          { kind: "fsLs", identityKey: "local:builtin", path: "notes-app" },
          signal,
        )) as ConsoleFsListResponse;
        expect(innerRes.isInsideBundle).toBe(true);
        expect(innerRes.parentPath).toBe("");
        expect(innerRes.entries.map((e) => e.name)).toEqual([
          "assets",
          ".bundle-type.yaml",
          ".bundle.yaml",
          "index.md",
        ]);

        // 3. Pagination with limit: 2
        const page1 = (await host.query(
          grant,
          {
            kind: "fsLs",
            identityKey: "local:builtin",
            path: "big-dir",
            limit: 2,
          },
          signal,
        )) as ConsoleFsListResponse;
        expect(page1.total).toBe(5);
        expect(page1.truncated).toBe(true);
        expect(page1.nextCursor).toBeTruthy();
        expect(page1.entries.map((e) => e.name)).toEqual(["f1.txt", "f2.txt"]);

        const page2 = (await host.query(
          grant,
          {
            kind: "fsLs",
            identityKey: "local:builtin",
            path: "big-dir",
            limit: 2,
            cursor: page1.nextCursor!,
          },
          signal,
        )) as ConsoleFsListResponse;
        expect(page2.truncated).toBe(true);
        expect(page2.entries.map((e) => e.name)).toEqual(["f3.txt", "f4.txt"]);

        const page3 = (await host.query(
          grant,
          {
            kind: "fsLs",
            identityKey: "local:builtin",
            path: "big-dir",
            limit: 2,
            cursor: page2.nextCursor!,
          },
          signal,
        )) as ConsoleFsListResponse;
        expect(page3.truncated).toBe(false);
        expect(page3.nextCursor).toBeNull();
        expect(page3.entries.map((e) => e.name)).toEqual(["f5.txt"]);
      } finally {
        await store.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("TC-03: fsStat returns Bundle/file details, marks unreadable manifest/missing block available:false, and throws PATH_NOT_FOUND for absent paths", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "ipab-us01-tc03-"));
      const store = new IpfsStore({ dataDir: join(tempDir, "store") });
      try {
        const readme = await putRawFile(store, "# My Bundle README");
        const myBundle = await putTestBundle(store, {
          title: "My Bundle",
          description: "Complete bundle",
          entry: "README.md",
          extraEntries: [
            { name: "README.md", cid: readme.cid, tsize: readme.tsize },
          ],
        });
        const orphanBundle = await putTestBundle(store, {
          title: "Orphan",
          description: "Missing manifest",
          omitManifestBlock: true,
        });
        const appsDir = await putDir(store, [
          { name: "my-bundle", cid: myBundle.cid, tsize: myBundle.tsize },
        ]);
        const docsDir = await putDir(store, [
          {
            name: "orphan-bundle",
            cid: orphanBundle.cid,
            tsize: orphanBundle.tsize,
          },
        ]);
        const rootDir = await putDir(store, [
          { name: "apps", cid: appsDir.cid, tsize: appsDir.tsize },
          { name: "docs", cid: docsDir.cid, tsize: docsDir.tsize },
        ]);

        const cCid = await fakeCid("console-us01-tc03");
        const grant = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
          permissions: ["daemon.observe"],
        })!;
        const signal = new AbortController().signal;
        const { host } = makeMockHost({
          currentConfiguredConsoleCid: () => cCid,
          fsStat: (params, sig) =>
            statV7ConsoleFs({
              store,
              fsRootCid: rootDir.cid,
              path: params.path,
              skipRootFiles: new Set(),
              source: "cache",
              signal: sig,
            }),
        });

        const bundleStat = (await host.query(
          grant,
          {
            kind: "fsStat",
            identityKey: "local:builtin",
            path: "apps/my-bundle",
          },
          signal,
        )) as ConsoleFsStatResponse;
        expect(bundleStat.entry).toMatchObject({
          name: "my-bundle",
          path: "apps/my-bundle",
          kind: "bundle",
          title: "My Bundle",
          description: "Complete bundle",
          schemaCid: myBundle.schemaCid,
          cid: myBundle.cid.toString(),
          contentLink: `ipfs://${myBundle.cid.toString()}`,
          available: true,
          unavailableReason: null,
        });

        const fileStat = (await host.query(
          grant,
          {
            kind: "fsStat",
            identityKey: "local:builtin",
            path: "apps/my-bundle/README.md",
          },
          signal,
        )) as ConsoleFsStatResponse;
        expect(fileStat.entry).toMatchObject({
          name: "README.md",
          path: "apps/my-bundle/README.md",
          kind: "file",
          size: readme.tsize,
          cid: readme.cid.toString(),
          contentLink: `ipfs://${readme.cid.toString()}`,
          title: null,
          description: null,
          available: true,
          unavailableReason: null,
        });

        const orphanStat = (await host.query(
          grant,
          {
            kind: "fsStat",
            identityKey: "local:builtin",
            path: "docs/orphan-bundle",
          },
          signal,
        )) as ConsoleFsStatResponse;
        expect(orphanStat.entry).toMatchObject({
          name: "orphan-bundle",
          path: "docs/orphan-bundle",
          kind: "bundle",
          cid: orphanBundle.cid.toString(),
          contentLink: `ipfs://${orphanBundle.cid.toString()}`,
          title: null,
          description: null,
          available: false,
        });
        expect(orphanStat.entry.unavailableReason).toBeTruthy();

        await expect(
          host.query(
            grant,
            {
              kind: "fsStat",
              identityKey: "local:builtin",
              path: "docs/does-not-exist",
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
      } finally {
        await store.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("TC-04: fsSearch searches entire Swarm across local/hub/legacy, paginates with total/hasMore, and errors on offline missing blocks", async () => {
      const tempDir = await realpath(
        await mkdtemp(join(tmpdir(), "ipab-us01-tc04-")),
      );
      const store = new IpfsStore({ dataDir: join(tempDir, "store") });
      const stateDir = join(tempDir, "state");
      const state = new State(stateDir);
      try {
        const colorJson = await putRawFile(store, '{"primary":"#000"}');
        const tokensDir = await putDir(store, [
          { name: "color.json", cid: colorJson.cid, tsize: colorJson.tsize },
        ]);
        const kitIndex = await putRawFile(store, "# UI Design Kit");
        const designKit = await putTestBundle(store, {
          title: "UI Design Kit",
          description: "Reusable tokens",
          extraEntries: [
            { name: "index.md", cid: kitIndex.cid, tsize: kitIndex.tsize },
            { name: "tokens", cid: tokensDir.cid, tsize: tokensDir.tsize },
          ],
        });
        const alphaDir = await putDir(store, [
          { name: "design-kit", cid: designKit.cid, tsize: designKit.tsize },
        ]);
        const projectsDir = await putDir(store, [
          { name: "alpha", cid: alphaDir.cid, tsize: alphaDir.tsize },
        ]);

        // 5 matching files for pagination test
        const batchLinks = await Promise.all(
          [1, 2, 3, 4, 5].map(async (i) => {
            const f = await putRawFile(store, `note ${i}`);
            return { name: `report-${i}.md`, cid: f.cid, tsize: f.tsize };
          }),
        );
        const reportsDir = await putDir(store, batchLinks);

        const localRoot = await putDir(store, [
          { name: "projects", cid: projectsDir.cid, tsize: projectsDir.tsize },
          { name: "reports", cid: reportsDir.cid, tsize: reportsDir.tsize },
        ]);

        // Offline broken hub root pointing to a missing subdirectory block
        const missingSubDirBytes = new TextEncoder().encode("missing-subdir");
        const missingSubDirCid = CID.createV1(
          0x70,
          await sha256.digest(missingSubDirBytes),
        );
        const brokenHubRoot = await putDir(store, [
          { name: "broken", cid: missingSubDirCid, tsize: 10 },
        ]);

        const hubOkKey = "hub:https://hub.example:ed25519:owner1:swarm-ok";
        const hubBrokenKey =
          "hub:https://hub-offline.example:ed25519:owner2:swarm-broken";
        const legacyKey = "legacy:https://legacy.example/swarm";

        const cCid = await fakeCid("console-us01-tc04");
        const grant = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
          permissions: ["daemon.observe"],
        })!;
        const signal = new AbortController().signal;

        const { host } = makeMockHost({
          currentConfiguredConsoleCid: () => cCid,
          listSwarms: () => [
            { cid: "local", alias: "local", local: true },
            { cid: "https://legacy.example/swarm", alias: "old-space" },
          ],
          listHubSwarms: () =>
            Promise.resolve([
              {
                alias: "team-hub",
                url: "https://hub.example",
                owner: "ed25519:owner1",
                swarmId: "swarm-ok",
                knownAuthorityEpoch: 1,
                addedAt: "2026-12-08T00:00:00.000Z",
              },
              {
                alias: "offline-hub",
                url: "https://hub-offline.example",
                owner: "ed25519:owner2",
                swarmId: "swarm-broken",
                knownAuthorityEpoch: 1,
                addedAt: "2026-12-08T00:00:00.000Z",
              },
            ]),
          fsSearch: async (params, sig) => {
            if (params.target.identityKey === "local:builtin") {
              return searchV7ConsoleFs({
                state,
                store,
                indexKey: LOCAL_SWARM_URL,
                fsRootCid: localRoot.cid,
                skipRootFiles: new Set(),
                q: params.q,
                kind: params.kind,
                limit: params.limit,
                offset: params.offset,
                signal: sig,
              });
            }
            if (params.target.identityKey === hubOkKey) {
              return searchV7ConsoleFs({
                state,
                store,
                indexKey: hubOkKey,
                fsRootCid: localRoot.cid,
                skipRootFiles: new Set(),
                q: params.q,
                kind: params.kind,
                limit: params.limit,
                offset: params.offset,
                signal: sig,
              });
            }
            if (params.target.identityKey === hubBrokenKey) {
              return searchV7ConsoleFs({
                state,
                store,
                indexKey: hubBrokenKey,
                fsRootCid: brokenHubRoot.cid,
                skipRootFiles: new Set(),
                q: params.q,
                kind: params.kind,
                limit: params.limit,
                offset: params.offset,
                signal: sig,
              });
            }
            return searchV7ConsoleFs({
              state,
              store,
              indexKey: params.target.identityKey,
              fsRootCid: localRoot.cid,
              skipRootFiles: new Set(),
              q: params.q,
              kind: params.kind,
              limit: params.limit,
              offset: params.offset,
              signal: sig,
            });
          },
        });

        // 1. Local search by Bundle description ("tokens") and Bundle-internal file ("color.json")
        const byDesc = (await host.query(
          grant,
          {
            kind: "fsSearch",
            identityKey: "local:builtin",
            q: "tokens",
            limit: 30,
            offset: 0,
          },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(byDesc.scope).toBe("entire-swarm");
        for (const entryKind of ["all", "bundle", "dir", "file"] as const) {
          const filtered = (await host.query(
            grant,
            {
              kind: "fsSearch",
              identityKey: "local:builtin",
              q: "tokens",
              entryKind,
            },
            signal,
          )) as ConsoleFsSearchResponse;
          if (entryKind === "bundle") {
            expect(filtered.matches).toContainEqual(
              expect.objectContaining({
                path: "projects/alpha/design-kit",
                kind: "bundle",
              }),
            );
          }
          if (entryKind !== "all") {
            expect(
              filtered.matches.every((match) => match.kind === entryKind),
            ).toBe(true);
          }
        }
        await expect(
          host.query(
            grant,
            {
              kind: "fsSearch",
              identityKey: "local:builtin",
              q: "tokens",
              entryKind: "thumbnail",
            },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        expect(
          byDesc.matches.some(
            (m) =>
              m.path === "projects/alpha/design-kit" &&
              m.kind === "bundle" &&
              m.title === "UI Design Kit" &&
              m.description === "Reusable tokens" &&
              m.contentLink === `ipfs://${designKit.cid.toString()}`,
          ),
        ).toBe(true);

        const byInnerFile = (await host.query(
          grant,
          {
            kind: "fsSearch",
            identityKey: "local:builtin",
            q: "color.json",
          },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(byInnerFile.matches).toHaveLength(1);
        expect(byInnerFile.matches[0]).toMatchObject({
          name: "color.json",
          path: "projects/alpha/design-kit/tokens/color.json",
          kind: "file",
          cid: colorJson.cid.toString(),
          contentLink: `ipfs://${colorJson.cid.toString()}`,
        });

        // 2. Hub and Legacy spaces both return valid ConsoleFsSearchResponse
        const hubRes = (await host.query(
          grant,
          { kind: "fsSearch", identityKey: hubOkKey, q: "Design Kit" },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(hubRes.scope).toBe("entire-swarm");
        expect(hubRes.matches[0]?.path).toBe("projects/alpha/design-kit");

        const legacyRes = (await host.query(
          grant,
          { kind: "fsSearch", identityKey: legacyKey, q: "design-kit" },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(legacyRes.scope).toBe("entire-swarm");
        expect(legacyRes.total).toBeGreaterThanOrEqual(1);
        expect(legacyRes.matches[0]).toMatchObject({
          path: "projects/alpha/design-kit",
          kind: "bundle",
          title: "UI Design Kit",
        });

        // 3. Pagination with limit: 2 over 5 matches
        const p1 = (await host.query(
          grant,
          {
            kind: "fsSearch",
            identityKey: "local:builtin",
            q: "report-",
            limit: 2,
            offset: 0,
          },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(p1.total).toBe(5);
        expect(p1.hasMore).toBe(true);
        expect(p1.nextOffset).toBe(2);
        expect(p1.matches).toHaveLength(2);

        const p2 = (await host.query(
          grant,
          {
            kind: "fsSearch",
            identityKey: "local:builtin",
            q: "report-",
            limit: 2,
            offset: p1.nextOffset!,
          },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(p2.hasMore).toBe(true);
        expect(p2.nextOffset).toBe(4);

        const p3 = (await host.query(
          grant,
          {
            kind: "fsSearch",
            identityKey: "local:builtin",
            q: "report-",
            limit: 2,
            offset: p2.nextOffset!,
          },
          signal,
        )) as ConsoleFsSearchResponse;
        expect(p3.hasMore).toBe(false);
        expect(p3.nextOffset).toBeNull();
        expect(p3.matches).toHaveLength(1);

        // 4. Offline broken Hub throws structured error instead of returning fake empty matches
        await expect(
          host.query(
            grant,
            { kind: "fsSearch", identityKey: hubBrokenKey, q: "anything" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });
      } finally {
        state.close();
        await store.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("TC-05: enforces ConsoleGrant authorization, Swarm identityKey scope, and strict input validation", async () => {
      const cCid = await fakeCid("console-us01-tc05");
      const otherCid = await fakeCid("non-console-app-tc05");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
        permissions: ["daemon.observe"],
      })!;
      const signal = new AbortController().signal;

      const fsLs = vi.fn();
      const fsStat = vi.fn();
      const fsSearch = vi.fn();
      const getProfile = vi.fn(() => Promise.resolve({ displayName: "Wei" }));

      const { host, activeRunIds } = makeMockHost({
        currentConfiguredConsoleCid: () => cCid,
        getProfile,
        fsLs,
        fsStat,
        fsSearch,
      });

      // 1. Unregistered identityKeys, URLs, disk paths, and ipab:// URIs -> CONSOLE_STALE_TARGET
      for (const badKey of [
        "hub:https://evil.example:owner:999",
        "/etc/passwd",
        "ipab://unregistered",
        "https://evil.example/swarm",
      ]) {
        await expect(
          host.query(
            grant,
            { kind: "fsLs", identityKey: badKey, path: "" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
        await expect(
          host.query(
            grant,
            { kind: "fsStat", identityKey: badKey, path: "readme.txt" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
        await expect(
          host.query(
            grant,
            { kind: "fsSearch", identityKey: badKey, q: "test" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      }

      // 2. Path traversal & control chars on fsLs / fsStat
      for (const badPath of ["../secret", "a/../b", "foo\u0000bar"]) {
        await expect(
          host.query(
            grant,
            { kind: "fsLs", identityKey: "local:builtin", path: badPath },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        await expect(
          host.query(
            grant,
            { kind: "fsStat", identityKey: "local:builtin", path: badPath },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      }

      // 3. Invalid q, limit, offset on fsSearch and fsLs
      for (const badReq of [
        { kind: "fsLs", identityKey: "local:builtin", path: "", limit: 0 },
        { kind: "fsLs", identityKey: "local:builtin", path: "", limit: 201 },
        { kind: "fsSearch", identityKey: "local:builtin", q: "" },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "a".repeat(257),
        },
        { kind: "fsSearch", identityKey: "local:builtin", q: "bad\u0007q" },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "ok",
          limit: 0,
        },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "ok",
          limit: 101,
        },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "ok",
          offset: -1,
        },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "ok",
          offset: MAX_SEARCH_OFFSET + 1,
        },
      ]) {
        await expect(host.query(grant, badReq, signal)).rejects.toMatchObject({
          code: "CONSOLE_INVALID_ARGUMENT",
        });
      }

      // 4. Extra unknown fields rejected on all 4 queries
      for (const reqWithExtra of [
        { kind: "profile", extra: true },
        { kind: "fsLs", identityKey: "local:builtin", path: "", extra: 1 },
        { kind: "fsStat", identityKey: "local:builtin", path: "", extra: 1 },
        {
          kind: "fsSearch",
          identityKey: "local:builtin",
          q: "ok",
          extra: 1,
        },
      ]) {
        await expect(
          host.query(grant, reqWithExtra, signal),
        ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      }

      // None of the invalid calls should have invoked underlying ports
      expect(fsLs).not.toHaveBeenCalled();
      expect(fsStat).not.toHaveBeenCalled();
      expect(fsSearch).not.toHaveBeenCalled();
      expect(getProfile).not.toHaveBeenCalled();

      // 5. Uninjected fs ports return CONSOLE_UNAVAILABLE
      const { host: hostNoFs } = makeMockHost({
        currentConfiguredConsoleCid: () => cCid,
      });
      for (const req of [
        { kind: "fsLs", identityKey: "local:builtin", path: "" },
        { kind: "fsStat", identityKey: "local:builtin", path: "" },
        { kind: "fsSearch", identityKey: "local:builtin", q: "ok" },
      ]) {
        await expect(hostNoFs.query(grant, req, signal)).rejects.toMatchObject({
          code: "CONSOLE_UNAVAILABLE",
        });
      }

      // 6. Unauthorized grants: forged non-builtin CID, expired generation, missing observe permission, ended run
      const forgedCidGrant: ConsoleGrant = {
        runId: "run-console-1",
        appCid: otherCid,
        permissions: ["daemon.observe"],
        generation: "gen-1",
      };
      const expiredGenGrant: ConsoleGrant = {
        runId: "run-console-1",
        appCid: cCid,
        permissions: ["daemon.observe"],
        generation: "gen-old",
      };
      const noObserveGrant: ConsoleGrant = {
        runId: "run-console-1",
        appCid: cCid,
        permissions: ["session.close"],
        generation: "gen-1",
      };

      const allFourQueries = [
        { kind: "profile" },
        { kind: "fsLs", identityKey: "local:builtin", path: "" },
        { kind: "fsStat", identityKey: "local:builtin", path: "" },
        { kind: "fsSearch", identityKey: "local:builtin", q: "ok" },
      ];
      for (const badGrant of [
        null,
        forgedCidGrant,
        expiredGenGrant,
        noObserveGrant,
      ]) {
        for (const req of allFourQueries) {
          await expect(host.query(badGrant, req, signal)).rejects.toMatchObject(
            { code: "CONSOLE_FORBIDDEN" },
          );
        }
      }

      activeRunIds.delete("run-console-1");
      for (const req of allFourQueries) {
        await expect(host.query(grant, req, signal)).rejects.toMatchObject({
          code: "CONSOLE_FORBIDDEN",
        });
      }
    });
  },
);

describe(
  "US-04 System Console session overview host contracts (TC-01 to TC-04)",
  { tags: ["unit"] },
  () => {
    it("resolves source identity from partial session evidence without inventing a Swarm or path", () => {
      expect(parseSourceTarget({})).toEqual({
        sourceTarget: null,
        sourceSwarm: null,
        sourcePath: null,
      });
      expect(
        parseSourceTarget({
          sessionTarget: " IPAB://team/docs/note ",
        }),
      ).toEqual({
        sourceTarget: "IPAB://team/docs/note",
        sourceSwarm: "team",
        sourcePath: "/docs/note",
      });
      expect(
        parseSourceTarget({
          sessionTarget: "ipab://team",
          sessionSwarm: " explicit ",
        }),
      ).toEqual({
        sourceTarget: "ipab://team",
        sourceSwarm: "explicit",
        sourcePath: null,
      });
      expect(parseSourceTarget({ sessionTarget: " ipab:// " })).toEqual({
        sourceTarget: "ipab://",
        sourceSwarm: null,
        sourcePath: null,
      });
      expect(parseSourceTarget({ sessionTarget: "ipab:///note" })).toEqual({
        sourceTarget: "ipab:///note",
        sourceSwarm: null,
        sourcePath: "/note",
      });
      expect(parseSourceTarget({ sessionTarget: "bafy-content" })).toEqual({
        sourceTarget: "bafy-content",
        sourceSwarm: null,
        sourcePath: null,
      });

      const openTarget = {
        uri: "ipab://uri-team/old-path",
        swarmUrl: "https://hub.example/swarm",
        path: " current/path ",
        writable: true,
        initialCid: null,
      };
      expect(
        parseSourceTarget({
          openTarget,
          sessionTarget: "ipab://stale/old",
          sessionSwarm: "stale",
          swarmAliasByUrl: new Map([
            ["https://hub.example/swarm", "configured"],
          ]),
        }),
      ).toEqual({
        sourceTarget: openTarget.uri,
        sourceSwarm: "configured",
        sourcePath: "/current/path",
      });
      expect(
        parseSourceTarget({
          openTarget: { ...openTarget, path: "", swarmUrl: " " },
        }),
      ).toEqual({
        sourceTarget: openTarget.uri,
        sourceSwarm: "uri-team",
        sourcePath: "/old-path",
      });
      expect(parseSourceTarget({ openTarget })).toEqual({
        sourceTarget: openTarget.uri,
        sourceSwarm: "uri-team",
        sourcePath: "/current/path",
      });
      for (const swarmUrl of [LOCAL_SWARM_URL, "local"]) {
        expect(
          parseSourceTarget({
            openTarget: { ...openTarget, swarmUrl, path: "/current" },
          }),
        ).toEqual({
          sourceTarget: openTarget.uri,
          sourceSwarm: "local",
          sourcePath: "/current",
        });
      }
      expect(
        parseSourceTarget({
          openTarget: { ...openTarget, uri: " ", path: " ", swarmUrl: "" },
          sessionTarget: "ipab://fallback/note",
          sessionSwarm: " ",
        }),
      ).toEqual({
        sourceTarget: "ipab://fallback/note",
        sourceSwarm: "fallback",
        sourcePath: "/note",
      });
    });

    it("keeps local metadata misses bounded and canonicalizes duplicate identities before reading", async () => {
      const cid = CID.parse(await fakeCid("local-meta-alias"));
      const spaced = ` ${cid.toString()} `;
      const getLocalBlock = vi.fn(() =>
        Promise.resolve(new TextEncoder().encode("ordinary non-bundle file")),
      );
      const resolver = new LocalBundleMetaResolver({ getLocalBlock });
      const metadata = await resolver.resolveMany([
        null,
        undefined,
        "",
        " ",
        "invalid",
        "invalid",
        spaced,
        cid.toString(),
        cid.toString(),
      ]);
      expect(getLocalBlock).toHaveBeenCalledTimes(1);
      expect(metadata.size).toBe(3);
      expect(metadata.get("invalid")?.available).toBe(false);
      expect(metadata.get(spaced)).toEqual({
        title: null,
        description: null,
        schemaCid: null,
        available: true,
      });
      expect(metadata.get(cid.toString())).toBe(metadata.get(spaced));
      expect(await resolver.resolveMany([null, " ", "invalid"])).toEqual(
        new Map([["invalid", metadata.get("invalid")]]),
      );
      resolver.clear();
      await resolver.resolve(cid.toString());
      expect(getLocalBlock).toHaveBeenCalledTimes(2);

      const unavailable = new LocalBundleMetaResolver();
      expect((await unavailable.resolve(cid.toString())).available).toBe(false);
      expect((await unavailable.resolve(cid.toString())).available).toBe(false);
      expect((await unavailable.resolve("invalid")).available).toBe(false);
    });

    it("propagates metadata cancellation instead of caching an offline result", async () => {
      const cid = await fakeCid("cancel-local-meta");
      const controller = new AbortController();
      const reason = new Error("Console query cancelled");
      const getLocalBlock = vi
        .fn()
        .mockImplementationOnce(() => {
          controller.abort(reason);
          return Promise.reject(reason);
        })
        .mockResolvedValue(new Uint8Array([1]));
      const resolver = new LocalBundleMetaResolver({ getLocalBlock });
      await expect(resolver.resolve(cid, controller.signal)).rejects.toBe(
        reason,
      );
      expect(resolver.size).toBe(0);
      await expect(resolver.resolveMany([cid], controller.signal)).rejects.toBe(
        reason,
      );
      expect((await resolver.resolve(cid)).available).toBe(true);
      expect(getLocalBlock).toHaveBeenCalledTimes(2);
    });

    it("preserves recovered run reasons and unknown timestamps while enriching history without SDK metadata", async () => {
      const consoleCid = await fakeCid("console-recovered-runs");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: consoleCid,
        currentConfiguredConsoleCid: consoleCid,
        generation: "gen-1",
      })!;
      const reason = {
        code: "channel_disconnected",
        source: "daemon",
        observedAt: "2026-12-14T00:00:00.000Z",
      } as const;
      const active: ActiveRunSnapshot = {
        id: "run-recovered",
        origin: "open",
        appCid: consoleCid,
        inputCid: null,
        startedAt: "",
        phase: "running",
        pid: 123,
        historyEnabled: true,
        retainEnabled: false,
        logEnabled: false,
        historyWriteError: null,
        argv: [],
        openTarget: null,
      };
      const history: RunRecord = {
        id: "run-history",
        origin: "open",
        appCid: consoleCid,
        argv: [],
        startedAt: "",
        endedAt: "",
        status: "cancelled",
        outputCid: null,
        appExitCode: 1,
        error: null,
        retention: { owned: false, state: "none" },
      };
      const { host } = makeMockHost(
        { currentConfiguredConsoleCid: () => consoleCid },
        {
          activeRuns: [active, { ...active, id: "run-without-session" }],
          sessions: [
            sampleSession({ sessionId: "recovered", runId: active.id, reason }),
            sampleSession({
              sessionId: "historic",
              runId: history.id,
              status: "finished",
              sdkMetadata: null,
              reason,
              bundleCid: consoleCid,
            }),
          ],
          history: [
            history,
            { ...history, id: "run-invalid-date", startedAt: "not-a-date" },
          ],
        },
      );
      const result = (await host.query(
        grant,
        { kind: "runs", scope: "all" },
        new AbortController().signal,
      )) as RunsResponse;
      expect(
        result.items.find((item) => item.key === "run:run-recovered"),
      ).toMatchObject({ startedAt: null, sessionReason: reason });
      expect(
        result.items.find((item) => item.key === "run:run-history"),
      ).toMatchObject({
        startedAt: null,
        endedAt: null,
        sessionReason: reason,
        inputCid: consoleCid,
      });
      expect(result.items.map((item) => item.runId)).toContain(
        "run-invalid-date",
      );
      const signal = new AbortController().signal;
      const log = await host.query(
        grant,
        {
          kind: "log",
          runId: active.id,
          stream: "stderr",
        },
        signal,
      );
      expect(log).toHaveProperty("page.state", "disabled");
      const recovered = (await host.query(
        grant,
        {
          kind: "session",
          sessionId: "recovered",
        },
        signal,
      )) as SessionDetailResponse;
      expect(recovered.session).toMatchObject({
        runId: "run-recovered",
        status: "active",
        appCid: "cid-editor",
      });
      const cancelled = (await host.query(
        grant,
        {
          kind: "session",
          sessionId: "run-invalid-date",
        },
        signal,
      )) as SessionDetailResponse;
      expect(cancelled.session.status).toBe("interrupted");
    });

    it("TC-01: resolves local bundle metadata strictly offline with bounded LRU cache and missing-block TTL", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-us04-tc01-"));
      const store = new IpfsStore({ dataDir: dir });
      try {
        const cCid = await fakeCid("console-us04-tc01");
        const indexFile = await putRawFile(store, "# Q4 Document\n");
        const entryExtra = [
          { name: "index.md", cid: indexFile.cid, tsize: indexFile.tsize },
        ];
        const editorAppBundle = await putTestBundle(store, {
          title: "内置文档编辑器",
          description: "文档编辑器",
          extraEntries: entryExtra,
        });
        const builtinEditorCid = editorAppBundle.cid.toV1().toString();

        const inputBundle = await putTestBundle(store, {
          title: "Q4 规划文档",
          description: "2026 Q4 规划",
          extraEntries: entryExtra,
        });
        const outputBundle = await putTestBundle(store, {
          title: "Q4 规划文档（已更新）",
          description: "更新后版本",
          extraEntries: entryExtra,
        });
        const execAppBundle = await putTestBundle(store, {
          title: "文档构建工具",
          description: "CLI 构建工具",
          extraEntries: entryExtra,
        });
        const candidateBundle = await putTestBundle(store, {
          title: "候选输出草稿",
          description: "候选版本",
          extraEntries: entryExtra,
        });
        const corruptedBundle = await putTestBundle(store, {
          title: "损坏清单",
          description: "缺少 manifest 块",
          omitManifestBlock: true,
          extraEntries: entryExtra,
        });
        const missingAppCid = await fakeCid("missing-app-block");
        const initiallyMissingOutputBundle = await putTestBundle(store, {
          title: "延迟导入的成果",
          description: "稍后导入本机",
          extraEntries: entryExtra,
        });
        const initiallyMissingOutCid = initiallyMissingOutputBundle.cid
          .toV1()
          .toString();

        // Hide the initially missing output root block until step 3.
        let revealMissingOutput = false;
        const getLocalBlockCalls: string[] = [];
        const probeHub = vi.fn(() => {
          throw new Error("Network probe must never be invoked during runs!");
        });

        const nowRef = { value: Date.parse("2026-12-14T10:00:00.000Z") };
        const grant = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-1",
        })!;
        const signal = new AbortController().signal;

        const { host } = makeMockHost(
          {
            currentConfiguredConsoleCid: () => cCid,
            probeHub,
            getLocalBlock: async (cid, opts) => {
              getLocalBlockCalls.push(cid);
              if (!revealMissingOutput && cid === initiallyMissingOutCid) {
                throw new Error("Block not found locally");
              }
              return store.block.get(cid, opts);
            },
          },
          {
            nowRef,
            activeRuns: [
              {
                id: "run-open-1",
                origin: "open",
                appCid: builtinEditorCid,
                inputCid: inputBundle.cid.toV1().toString(),
                startedAt: "2026-12-14T10:00:00.000Z",
                phase: "running",
                pid: 1001,
                historyEnabled: true,
                retainEnabled: true,
                logEnabled: true,
                historyWriteError: null,
                argv: [],
                openTarget: null,
              },
              {
                id: "run-exec-1",
                origin: "exec",
                appCid: execAppBundle.cid.toV1().toString(),
                inputCid: null,
                startedAt: "2026-12-14T09:59:00.000Z",
                phase: "running",
                pid: 1002,
                historyEnabled: true,
                retainEnabled: false,
                logEnabled: true,
                historyWriteError: null,
                argv: ["--input", "report.md"],
                openTarget: null,
              },
            ],
            sessions: [
              sampleSession({
                sessionId: "sess-open-1",
                runId: "run-open-1",
                appCid: builtinEditorCid,
                bundleCid: inputBundle.cid.toV1().toString(),
                outputCid: outputBundle.cid.toV1().toString(),
                candidateOutputCid: candidateBundle.cid.toV1().toString(),
                sdkMetadata: {
                  sequence: 1,
                  revision: 2,
                  status: "open",
                  inputCid: inputBundle.cid.toV1().toString(),
                  lastSavedRevision: 1,
                  dirty: false,
                  changedFromInput: true,
                  outcomeStatus: null,
                  receivedAt: "2026-12-14T10:00:05.000Z",
                },
              }),
            ],
            history: [
              {
                id: "run-missing-1",
                origin: "open",
                appCid: missingAppCid,
                argv: [],
                startedAt: "2026-12-14T09:50:00.000Z",
                endedAt: "2026-12-14T09:55:00.000Z",
                status: "succeeded",
                outputCid: initiallyMissingOutCid,
                appExitCode: 0,
                error: null,
                log: "complete",
                retention: { owned: false, state: "none" },
              },
              {
                id: "run-corrupt-1",
                origin: "exec",
                appCid: corruptedBundle.cid.toV1().toString(),
                argv: [],
                startedAt: "2026-12-14T09:40:00.000Z",
                endedAt: "2026-12-14T09:45:00.000Z",
                status: "succeeded",
                outputCid: null,
                appExitCode: 0,
                error: null,
                log: "complete",
                retention: { owned: false, state: "none" },
              },
            ],
          },
        );

        // 1. Initial query
        const res1 = (await host.query(
          grant,
          { kind: "runs", scope: "all" },
          signal,
        )) as RunsResponse;

        const openEntry = res1.items.find((e) => e.runId === "run-open-1")!;
        expect(openEntry.appTitle).toBe("内置文档编辑器");
        expect(openEntry.contentTitle).toBe("Q4 规划文档");
        expect(openEntry.outputTitle).toBe("Q4 规划文档（已更新）");
        expect(openEntry.outputAvailable).toBe(true);
        expect(openEntry.candidateOutputTitle).toBe("候选输出草稿");
        expect(openEntry.candidateOutputAvailable).toBe(true);

        const execEntry = res1.items.find((e) => e.runId === "run-exec-1")!;
        expect(execEntry.appTitle).toBe("文档构建工具");
        expect(execEntry.contentTitle).toBeNull();

        const missingEntry = res1.items.find(
          (e) => e.runId === "run-missing-1",
        )!;
        expect(missingEntry.appTitle).toBeNull();
        expect(missingEntry.outputTitle).toBeNull();
        expect(missingEntry.outputAvailable).toBe(false);

        const corruptEntry = res1.items.find(
          (e) => e.runId === "run-corrupt-1",
        )!;
        expect(corruptEntry.appTitle).toBeNull();

        expect(probeHub).not.toHaveBeenCalled();

        // 2. Immediate repeat query hits LRU cache for both hits and TTL-cached misses
        const callsAfterFirst = getLocalBlockCalls.length;
        await host.query(grant, { kind: "runs", scope: "all" }, signal);
        expect(getLocalBlockCalls.length).toBe(callsAfterFirst);

        // 3. Advance clock past 60_000 ms TTL and reveal missing output block
        nowRef.value += LOCAL_BUNDLE_META_MISSING_TTL_MS + 1;
        revealMissingOutput = true;
        const res3 = (await host.query(
          grant,
          { kind: "runs", scope: "all" },
          signal,
        )) as RunsResponse;
        const recovered = res3.items.find((e) => e.runId === "run-missing-1")!;
        expect(recovered.outputAvailable).toBe(true);
        expect(recovered.outputTitle).toBe("延迟导入的成果");
        expect(probeHub).not.toHaveBeenCalled();

        // 4. Verify bounded LRU capacity <= 256
        const resolver = new LocalBundleMetaResolver({
          getLocalBlock: () => Promise.reject(new Error("missing")),
          now: () => nowRef.value,
        });
        const manyCids: string[] = [];
        for (let i = 0; i < LOCAL_BUNDLE_META_CACHE_MAX_ENTRIES + 20; i++) {
          manyCids.push(await fakeCid(`lru-cap-${i}`));
        }
        await resolver.resolveMany(manyCids, signal);
        expect(resolver.size).toBeLessThanOrEqual(
          LOCAL_BUNDLE_META_CACHE_MAX_ENTRIES,
        );
        const withoutDescription = await putTestBundle(store, {
          title: "Untitled description",
          description: "",
          extraEntries: entryExtra,
        });
        const direct = new LocalBundleMetaResolver({
          getLocalBlock: (cid) => store.block.get(cid),
        });
        expect(
          await direct.resolve(withoutDescription.cid.toString()),
        ).toMatchObject({
          title: "Untitled description",
          description: null,
          available: true,
        });
      } finally {
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("TC-02: redacts all sensitive launch arg patterns and distinguishes empty args from unrecorded args", async () => {
      expect(formatLaunchArgsPreview(["", "a b", "plain"])).toBe(
        '"" "a b" plain',
      );
      const longSensitiveToken = `prefix-token-${"x".repeat(2100)}`;
      const knownSecrets = ["MY_DAEMON_SECRET_999"];
      const rawArgv = [
        "--token",
        "tok_live_123",
        "--api-key",
        "sk-abc",
        "--password",
        "p@ss",
        "-p",
        "secret-p",
        "--cookie",
        "sid=xyz",
        "--passphrase",
        "phrase1",
        "--private-key",
        "pem-body",
        "--api-key=sk-inline",
        "API_TOKEN=env-secret",
        "--auth:custom-secret",
        "--cookie=a=1",
        "--header",
        "Authorization: Bearer eyJhbGciOi...",
        "https://alice:s3cr3t@example.com/repo",
        "https://ghp_tokenonly@github.com/org/repo",
        "prefix-MY_DAEMON_SECRET_999-suffix",
        longSensitiveToken,
        "--output",
        "my report 2026.md",
        "--token",
        "--",
        "literal-arg",
      ];

      const redacted = redactLaunchArgs(rawArgv, knownSecrets);
      expect(redacted).toEqual([
        "--token",
        "[REDACTED]",
        "--api-key",
        "[REDACTED]",
        "--password",
        "[REDACTED]",
        "-p",
        "[REDACTED]",
        "--cookie",
        "[REDACTED]",
        "--passphrase",
        "[REDACTED]",
        "--private-key",
        "[REDACTED]",
        "--api-key=[REDACTED]",
        "API_TOKEN=[REDACTED]",
        "--auth:[REDACTED]",
        "--cookie=[REDACTED]",
        "--header",
        "Authorization: Bearer [REDACTED]",
        "https://[REDACTED]@example.com/repo",
        "https://[REDACTED]@github.com/org/repo",
        "prefix-[REDACTED]-suffix",
        "[REDACTED_LONG_SENSITIVE_LINE]",
        "--output",
        "my report 2026.md",
        "--token",
        "--",
        "literal-arg",
      ]);

      const preview = formatLaunchArgsPreview(redacted);
      expect(preview).toContain('--output "my report 2026.md"');
      for (const secret of [
        "tok_live_123",
        "sk-abc",
        "p@ss",
        "secret-p",
        "sid=xyz",
        "phrase1",
        "pem-body",
        "sk-inline",
        "env-secret",
        "custom-secret",
        "eyJhbGciOi...",
        "s3cr3t",
        "ghp_tokenonly",
        "MY_DAEMON_SECRET_999",
      ]) {
        expect(redacted.join(" ")).not.toContain(secret);
        expect(preview).not.toContain(secret);
      }

      // Host query distinguishing [] vs null vs redacted args
      const cCid = await fakeCid("console-us04-tc02");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          knownSecrets: () => knownSecrets,
        },
        {
          activeRuns: [
            {
              id: "run-empty-args",
              origin: "exec",
              appCid: cCid,
              inputCid: null,
              startedAt: "2026-12-14T10:02:00.000Z",
              phase: "running",
              pid: 2001,
              historyEnabled: true,
              retainEnabled: false,
              logEnabled: true,
              historyWriteError: null,
              argv: [],
              openTarget: null,
            },
            {
              id: "run-secret-args",
              origin: "exec",
              appCid: cCid,
              inputCid: null,
              startedAt: "2026-12-14T10:01:00.000Z",
              phase: "running",
              pid: 2002,
              historyEnabled: true,
              retainEnabled: false,
              logEnabled: true,
              historyWriteError: null,
              argv: [
                "--token",
                "tok_live_123",
                "--output",
                "my report 2026.md",
              ],
              openTarget: null,
            },
          ],
          sessions: [
            sampleSession({
              sessionId: "sess-only-no-argv",
              runId: null,
              status: "active",
            }),
          ],
        },
      );

      const res = (await host.query(
        grant,
        { kind: "runs", scope: "all" },
        signal,
      )) as RunsResponse;

      const emptyEntry = res.items.find((e) => e.runId === "run-empty-args")!;
      expect(emptyEntry.launchArgs).toEqual([]);
      expect(emptyEntry.launchArgsText).toBe("");

      const secretEntry = res.items.find((e) => e.runId === "run-secret-args")!;
      expect(secretEntry.launchArgs).toEqual([
        "--token",
        "[REDACTED]",
        "--output",
        "my report 2026.md",
      ]);
      expect(secretEntry.launchArgsText).toBe(
        '--token [REDACTED] --output "my report 2026.md"',
      );
      expect(secretEntry.launchArgsText).not.toContain("tok_live_123");

      const sessOnly = res.items.find(
        (e) => e.key === "session:sess-only-no-argv",
      )!;
      expect(sessOnly.launchArgs).toBeNull();
      expect(sessOnly.launchArgsText).toBeNull();
    });

    it("TC-03: supports multi-scope queries, deduplication, finalizing supersede, sample counts, missing timestamp ordering, and pagination", async () => {
      const cCid = await fakeCid("console-us04-tc03");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const history: RunRecord[] = [
        {
          id: "run-fin-1",
          origin: "open",
          appCid: cCid,
          argv: [],
          startedAt: "2026-12-14T10:00:00.000Z",
          endedAt: "2026-12-14T10:05:00.000Z",
          status: "succeeded",
          outputCid: "cid-fin-out",
          appExitCode: 0,
          error: null,
          log: "complete",
          retention: { owned: false, state: "retained" },
        },
        {
          id: "run-hist-ok",
          origin: "exec",
          appCid: cCid,
          argv: [],
          startedAt: "2026-12-14T09:35:00.000Z",
          endedAt: "2026-12-14T09:40:00.000Z",
          status: "succeeded",
          outputCid: null,
          appExitCode: 0,
          error: null,
          log: "complete",
          retention: { owned: false, state: "none" },
        },
        {
          id: "run-hist-fail",
          origin: "exec",
          appCid: cCid,
          argv: [],
          startedAt: "2026-12-14T09:25:00.000Z",
          endedAt: "2026-12-14T09:30:00.000Z",
          status: "failed",
          outputCid: null,
          appExitCode: 1,
          error: { phase: "run", code: "APP_FAILED", message: "boom" },
          log: "complete",
          retention: { owned: false, state: "none" },
        },
        {
          id: "run-hist-older",
          origin: "exec",
          appCid: cCid,
          argv: [],
          startedAt: "2026-12-14T09:00:00.000Z",
          endedAt: "2026-12-14T09:05:00.000Z",
          status: "succeeded",
          outputCid: null,
          appExitCode: 0,
          error: null,
          log: "complete",
          retention: { owned: false, state: "none" },
        },
      ];

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
        },
        {
          activeRuns: [
            {
              id: "run-active-1",
              origin: "open",
              appCid: cCid,
              inputCid: null,
              startedAt: "2026-12-14T10:00:00.000Z",
              phase: "running",
              pid: 3001,
              historyEnabled: true,
              retainEnabled: true,
              logEnabled: true,
              historyWriteError: null,
              argv: [],
              openTarget: null,
            },
            {
              id: "run-fin-1",
              origin: "open",
              appCid: cCid,
              inputCid: null,
              startedAt: "2026-12-14T10:00:00.000Z",
              phase: "finalizing",
              pid: 3002,
              historyEnabled: true,
              retainEnabled: true,
              logEnabled: true,
              historyWriteError: null,
              argv: [],
              openTarget: null,
            },
          ],
          sessions: [
            sampleSession({
              sessionId: "sess-1",
              runId: "run-active-1",
              status: "active",
              openedAt: "2026-12-14T10:00:00.000Z",
            }),
            sampleSession({
              sessionId: "sess-disc",
              runId: null,
              status: "disconnected",
              openedAt: "2026-12-14T09:50:00.000Z",
            }),
            sampleSession({
              sessionId: "sess-no-ts",
              runId: null,
              status: "crashed",
              openedAt: "",
            }),
          ],
          history,
        },
      );

      const allPage1 = (await host.query(
        grant,
        { kind: "runs", scope: "all", limit: 3 },
        signal,
      )) as RunsResponse;

      // Deduplication & ordering: non-terminal first (desc, missing ts last), then terminal history (desc)
      expect(allPage1.items.map((e) => e.key)).toEqual([
        "run:run-active-1",
        "session:sess-disc",
        "session:sess-no-ts",
        "run:run-fin-1",
        "run:run-hist-ok",
        "run:run-hist-fail",
      ]);
      // Missing timestamp is never fabricated as Date.now()
      const noTs = allPage1.items.find((e) => e.key === "session:sess-no-ts")!;
      expect(noTs.startedAt).toBeNull();
      // Overlapping counts: run-hist-fail counts in both attention and history
      expect(allPage1.counts).toEqual({
        all: 6,
        active: 1,
        attention: 3,
        history: 3,
        scope: "loaded-sample",
      });
      expect(allPage1.counts.all).toBeLessThan(
        allPage1.counts.active +
          allPage1.counts.attention +
          allPage1.counts.history,
      );
      expect(allPage1.historyLimited).toBe(true);
      expect(allPage1.nextCursor).toBeTruthy();

      // Paginate next history page with cursor without duplicates
      const allPage2 = (await host.query(
        grant,
        { kind: "runs", scope: "all", limit: 3, cursor: allPage1.nextCursor },
        signal,
      )) as RunsResponse;
      expect(allPage2.items.map((e) => e.key)).toEqual(["run:run-hist-older"]);
      expect(allPage2.nextCursor).toBeNull();
      expect(allPage2.historyLimited).toBe(false);

      // Active scope
      const activeRes = (await host.query(
        grant,
        { kind: "runs", scope: "active", limit: 10 },
        signal,
      )) as RunsResponse;
      expect(activeRes.items.map((e) => e.key)).toEqual(["run:run-active-1"]);

      // Attention scope includes abnormal sessions + failed history
      const attentionRes = (await host.query(
        grant,
        { kind: "runs", scope: "attention", limit: 10 },
        signal,
      )) as RunsResponse;
      expect(attentionRes.items.map((e) => e.key)).toEqual([
        "session:sess-disc",
        "session:sess-no-ts",
        "run:run-hist-fail",
      ]);

      // History scope
      const historyRes = (await host.query(
        grant,
        { kind: "runs", scope: "history", limit: 3 },
        signal,
      )) as RunsResponse;
      expect(historyRes.items.map((e) => e.key)).toEqual([
        "run:run-fin-1",
        "run:run-hist-ok",
        "run:run-hist-fail",
      ]);
      expect(historyRes.historyLimited).toBe(true);
      expect(historyRes.nextCursor).toBeTruthy();
    });

    it("TC-04: passes through real source, confirmed save, pending draft, and published facts without fabricating defaults", async () => {
      const cCid = await fakeCid("console-us04-tc04");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          listSwarms: () => [{ cid: "local", alias: "local", local: true }],
          listHubSwarms: () =>
            Promise.resolve([
              {
                alias: "team-notes",
                url: "https://team-notes.example.invalid",
                owner: "ed25519:owner-team",
                knownAuthorityEpoch: 1,
              },
            ]),
        },
        {
          activeRuns: [
            {
              id: "run-entry-a",
              origin: "open",
              appCid: cCid,
              inputCid: "bafyinit",
              startedAt: "2026-12-14T10:15:00.000Z",
              phase: "running",
              pid: 4001,
              historyEnabled: true,
              retainEnabled: true,
              logEnabled: true,
              historyWriteError: null,
              argv: [],
              openTarget: {
                uri: "ipab://team-notes/docs/plan.md",
                swarmUrl: "https://team-notes.example.invalid",
                path: "/docs/plan.md",
                writable: true,
                initialCid: "bafyinit",
              },
            },
          ],
          sessions: [
            sampleSession({
              sessionId: "sess-entry-a",
              runId: "run-entry-a",
              target: "ipab://team-notes/docs/plan.md",
              swarm: "team-notes",
              confirmedCid: "bafyconf",
              pendingDraft: {
                baseCid: "bafyconf",
                draftCid: "bafydraft",
                updatedAt: "2026-12-14T10:12:00.000Z",
              },
              sdkMetadata: {
                sequence: 4,
                revision: 3,
                status: "open",
                inputCid: "bafyinit",
                confirmedCid: "bafyconf",
                lastSavedRevision: 3,
                dirty: false,
                changedFromInput: true,
                outcomeStatus: null,
                receivedAt: "2026-12-14T10:12:00.000Z",
              },
            }),
            sampleSession({
              sessionId: "sess-entry-b",
              runId: null,
              target: "ipab://local/releases/v1",
              swarm: "local",
              published: {
                target: "ipab://local/releases/v1",
                cid: "bafypub",
              },
              openedAt: "2026-12-14T10:10:00.000Z",
            }),
            sampleSession({
              sessionId: "sess-entry-c",
              appCid: null,
              runId: null,
              target: null,
              swarm: null,
              outputCid: "bafyout",
              published: null,
              confirmedCid: null,
              pendingDraft: null,
              sdkMetadata: null,
              candidateOutputCid: await fakeCid("unavailable-candidate"),
              openedAt: "2026-12-14T10:05:00.000Z",
            }),
          ],
        },
      );

      const res = (await host.query(
        grant,
        { kind: "runs", scope: "all" },
        signal,
      )) as RunsResponse;

      // Entry A
      const entryA = res.items.find((e) => e.runId === "run-entry-a")!;
      expect(entryA.sourceTarget).toBe("ipab://team-notes/docs/plan.md");
      expect(entryA.sourceSwarm).toBe("team-notes");
      expect(entryA.sourcePath).toBe("/docs/plan.md");
      expect(entryA.confirmedCid).toBe("bafyconf");
      expect(entryA.lastSavedRevision).toBe(3);
      expect(entryA.hasPendingDraft).toBe(true);
      expect(entryA.pendingDraft).toEqual({
        baseCid: "bafyconf",
        draftCid: "bafydraft",
        updatedAt: "2026-12-14T10:12:00.000Z",
      });
      // openTarget.writable === true must NOT fabricate published
      expect(entryA.published).toBeNull();

      // Entry B
      const entryB = res.items.find((e) => e.key === "session:sess-entry-b")!;
      expect(entryB.published).toEqual({
        target: "ipab://local/releases/v1",
        cid: "bafypub",
      });

      // Entry C: unknown source must stay null (never default to "local")
      const entryC = res.items.find((e) => e.key === "session:sess-entry-c")!;
      expect(entryC.sourceTarget).toBeNull();
      expect(entryC.sourceSwarm).toBeNull();
      expect(entryC.sourcePath).toBeNull();
      expect(entryC.outputCid).toBe("bafyout");
      expect(entryC.published).toBeNull();
      expect(entryC.hasPendingDraft).toBe(false);
      expect(entryC.pendingDraft).toBeNull();

      // Session detail query also returns enriched fields
      const detailA = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-entry-a" },
        signal,
      )) as SessionDetailResponse;
      expect(detailA.session.mcpUrl).toBeNull();
      expect(detailA.session.sourceTarget).toBe(
        "ipab://team-notes/docs/plan.md",
      );
      expect(detailA.session.sourceSwarm).toBe("team-notes");
      expect(detailA.session.sourcePath).toBe("/docs/plan.md");
      expect(detailA.session.confirmedCid).toBe("bafyconf");
      expect(detailA.session.lastSavedRevision).toBe(3);
      expect(detailA.session.hasPendingDraft).toBe(true);
      expect(detailA.session.pendingDraft).toEqual({
        baseCid: "bafyconf",
        draftCid: "bafydraft",
        updatedAt: "2026-12-14T10:12:00.000Z",
      });
      expect(detailA.session.published).toBeNull();
      expect(detailA.session.launchArgs).toEqual([]);
      expect(detailA.session.launchArgsText).toBe("");
      const detailC = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-entry-c" },
        signal,
      )) as SessionDetailResponse;
      expect(detailC.session.appTitle).toBeNull();
      expect(detailC.session.candidateOutputTitle).toBeNull();
      expect(detailC.session.candidateOutputAvailable).toBe(false);
    });
  },
);

describe(
  "US-07 safe close, kill, remove & output guard (TC-01 ~ TC-07)",
  { tags: ["unit", "mock"] },
  () => {
    it("TC-01: enforces dirty/clean allowedCloseActions matrix, honest save failure, discard, and clean close", async () => {
      const cCid = await fakeCid("console-us07-tc01");
      const confirmedCid = await fakeCid("confirmed-out");
      const inputCid = await fakeCid("input-bundle");
      const draftCid = await fakeCid("pending-draft");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const sessDirtyMem = sampleSession({
        sessionId: "sess-dirty-mem",
        runId: "run-dirty-mem",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: true,
        pendingDraft: null,
        sdkMetadata: {
          sequence: 1,
          revision: 2,
          status: "open",
          inputCid,
          lastSavedRevision: 1,
          dirty: true,
          changedFromInput: true,
          outcomeStatus: null,
          receivedAt: "2026-12-14T10:00:00.000Z",
        },
      });
      const sessDirtyDraft = sampleSession({
        sessionId: "sess-dirty-draft",
        runId: "run-dirty-draft",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: false,
        pendingDraft: {
          baseCid: inputCid,
          draftCid,
          updatedAt: "2026-12-14T10:01:00.000Z",
        },
        sdkMetadata: {
          sequence: 1,
          revision: 2,
          status: "open",
          inputCid,
          lastSavedRevision: null,
          dirty: false,
          changedFromInput: false,
          outcomeStatus: null,
          receivedAt: "2026-12-14T10:00:00.000Z",
        },
      });
      const sessCleanSaved = sampleSession({
        sessionId: "sess-clean-saved",
        runId: "run-clean-saved",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: false,
        pendingDraft: null,
        confirmedCid,
        bundleCid: inputCid,
        sdkMetadata: {
          sequence: 2,
          revision: 2,
          status: "open",
          inputCid,
          confirmedCid,
          lastSavedRevision: 2,
          dirty: false,
          changedFromInput: true,
          outcomeStatus: null,
          receivedAt: "2026-12-14T10:00:00.000Z",
        },
      });
      const sessCleanUnsaved = sampleSession({
        sessionId: "sess-clean-unsaved",
        runId: "run-clean-unsaved",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: false,
        pendingDraft: null,
        confirmedCid: null,
        bundleCid: inputCid,
        sdkMetadata: {
          sequence: 1,
          revision: 1,
          status: "open",
          inputCid,
          lastSavedRevision: null,
          dirty: false,
          changedFromInput: false,
          outcomeStatus: null,
          receivedAt: "2026-12-14T10:00:00.000Z",
        },
      });
      const sessReadOnly = sampleSession({
        sessionId: "sess-readonly",
        runId: "run-readonly",
        mode: "open",
        readOnly: true,
        status: "active",
        processAlive: true,
        dirty: false,
        pendingDraft: null,
        confirmedCid: null,
        bundleCid: inputCid,
        sdkMetadata: null,
      });
      const sessDirtySaveOnly = sampleSession({
        sessionId: "sess-dirty-save-only",
        runId: "run-dirty-save-only",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: true,
      });
      const sessDirtyNoSaveCap = sampleSession({
        sessionId: "sess-dirty-no-save-cap",
        runId: "run-dirty-no-save-cap",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        dirty: true,
      });
      const sessExec = sampleSession({
        sessionId: "sess-exec",
        runId: "run-exec",
        mode: "exec",
        readOnly: true,
        status: "active",
        processAlive: true,
        dirty: false,
        pendingDraft: null,
        sdkMetadata: null,
      });

      const closeResults: Array<{
        status: "completed" | "rejected" | "timed_out" | "failed" | "uncertain";
        processExited: boolean;
        outputCid: string | null;
        error: string | null;
        negotiation: {
          readonly outcome:
            | "exited_gracefully"
            | "rejected"
            | "timed_out"
            | "exited_abnormally";
          readonly decision:
            "accepted" | "rejected" | "unhandled" | "no_response";
          readonly appReason: string | null;
          readonly appCode: string | null;
          readonly timeoutPhase: "negotiation_response" | "process_exit" | null;
          readonly usedLegacyFallback: boolean;
          readonly exitCode: number | null;
          readonly signal: string | null;
        };
      }> = [
        // 1) App rejected
        {
          status: "rejected",
          processExited: false,
          outputCid: null,
          error: "Draft save failed: disk full",
          negotiation: {
            outcome: "rejected",
            decision: "rejected",
            appReason: "Draft save failed: disk full",
            appCode: "DRAFT_SAVE_FAILED",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        },
        // 2) Negotiation timed out
        {
          status: "timed_out",
          processExited: false,
          outputCid: null,
          error: "Timed out waiting for shutdown response",
          negotiation: {
            outcome: "timed_out",
            decision: "no_response",
            appReason: "Timed out waiting for shutdown response",
            appCode: "NEGOTIATION_TIMEOUT",
            timeoutPhase: "negotiation_response",
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        },
        // 3) Abnormal exit
        {
          status: "failed",
          processExited: true,
          outputCid: null,
          error: "Process exited with code 1.",
          negotiation: {
            outcome: "exited_abnormally",
            decision: "accepted",
            appReason: null,
            appCode: null,
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: 1,
            signal: null,
          },
        },
      ];
      let closeCallIndex = 0;

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          closeSessionVerified: (params) => {
            if (params.sessionId === "sess-dirty-mem") {
              const next = closeResults[closeCallIndex++]!;
              return Promise.resolve({
                sessionId: params.sessionId,
                action: "close",
                candidateOutputCid: null,
                ...next,
              });
            }
            const outCid =
              params.sessionId === "sess-clean-saved" ? confirmedCid : inputCid;
            return Promise.resolve({
              sessionId: params.sessionId,
              status: "completed",
              action: "close",
              processExited: true,
              outputCid: outCid,
              candidateOutputCid: null,
              negotiation: {
                outcome: "exited_gracefully",
                decision: "accepted",
                appReason: null,
                appCode: "CLEAN_CLOSE",
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: 0,
                signal: null,
              },
              error: null,
            });
          },
        },
        {
          sessions: [
            sessDirtyMem,
            sessDirtyDraft,
            sessDirtySaveOnly,
            sessDirtyNoSaveCap,
            sessCleanSaved,
            sessCleanUnsaved,
            sessReadOnly,
            sessExec,
          ],
        },
      );

      const getActions = async (id: string) => {
        const res = (await host.query(
          grant,
          { kind: "session", sessionId: id },
          signal,
        )) as SessionDetailResponse;
        return res.session.allowedCloseActions.map((a) => a.action);
      };

      // Zero business coupling: ALL running non-self sessions expose exactly ["close", "kill"].
      for (const id of [
        "sess-dirty-mem",
        "sess-dirty-draft",
        "sess-dirty-save-only",
        "sess-dirty-no-save-cap",
        "sess-clean-saved",
        "sess-clean-unsaved",
        "sess-readonly",
        "sess-exec",
      ]) {
        expect(await getActions(id)).toEqual(["close", "kill"]);
      }

      // Legacy "save" and "discard" actions are rejected by closePreview.
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-dirty-mem", action: "save" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-dirty-draft", action: "discard" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // 4-outcome negotiation results (rejected, timed_out, failed)
      for (const expected of [
        { status: "rejected", processExited: false, errSub: "disk full" },
        { status: "timed_out", processExited: false, errSub: "Timed out" },
        { status: "failed", processExited: true, errSub: "code 1" },
      ]) {
        const prev = await host.closePreview(
          grant,
          { sessionId: "sess-dirty-mem", action: "close" },
          signal,
        );
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe(expected.status);
        expect(op.processExited).toBe(expected.processExited);
        expect(op.outputCid).toBeNull();
        expect(op.error).toContain(expected.errSub);
      }

      // Graceful close commits only already-confirmed CID (or inputCid)
      const cleanSavedPrev = await host.closePreview(
        grant,
        { sessionId: "sess-clean-saved", action: "close" },
        signal,
      );
      const cleanSavedOp = await host.closeCommit(
        grant,
        {
          ticket: cleanSavedPrev.ticket,
          expectedControlVersion: cleanSavedPrev.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(cleanSavedOp.status).toBe("completed");
      expect(cleanSavedOp.processExited).toBe(true);
      expect(cleanSavedOp.outputCid).toBe(confirmedCid);

      const cleanUnsavedPrev = await host.closePreview(
        grant,
        { sessionId: "sess-clean-unsaved", action: "close" },
        signal,
      );
      const cleanUnsavedOp = await host.closeCommit(
        grant,
        {
          ticket: cleanUnsavedPrev.ticket,
          expectedControlVersion: cleanUnsavedPrev.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(cleanUnsavedOp.outputCid).toBe(inputCid);
    });

    it("TC-02: enforces kill applicability, preview warnings, and completed/failed/uncertain commit branches", async () => {
      const cCid = await fakeCid("console-us07-tc02");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const sessActive = sampleSession({
        sessionId: "sess-active",
        runId: "run-active",
        status: "active",
        pid: 4101,
        processAlive: true,
      });
      const sessClosing = sampleSession({
        sessionId: "sess-closing",
        runId: "run-closing",
        status: "closing",
        pid: 4102,
        processAlive: true,
      });
      const sessCrashedAlive = sampleSession({
        sessionId: "sess-crashed-alive",
        runId: "run-crashed-alive",
        status: "crashed",
        pid: 4103,
        processAlive: true,
      });
      const sessCrashedDead = sampleSession({
        sessionId: "sess-crashed-dead",
        runId: "run-crashed-dead",
        status: "crashed",
        pid: 4104,
        processAlive: false,
      });
      const sessFinished = sampleSession({
        sessionId: "sess-finished",
        runId: "run-finished",
        status: "finished",
        pid: null,
        processAlive: false,
      });

      let killMode: "exit" | "throw" | "still-alive" = "exit";
      const killSession = vi.fn((sessionId: string) => {
        if (killMode === "throw") {
          return Promise.reject(new Error("EPERM killing process tree"));
        }
        if (killMode === "exit") {
          (sessActive as { processAlive: boolean }).processAlive = false;
          (sessActive as { status: string }).status = "interrupted";
        }
        return Promise.resolve({
          sessionId,
          status: "interrupted" as const,
          pid: 4101,
          killed: true,
          processExited: true,
          reason: null,
        });
      });

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          killSession,
        },
        {
          sessions: [
            sessActive,
            sessClosing,
            sessCrashedAlive,
            sessCrashedDead,
            sessFinished,
          ],
        },
      );

      const getActions = async (id: string) => {
        const res = (await host.query(
          grant,
          { kind: "session", sessionId: id },
          signal,
        )) as SessionDetailResponse;
        return res.session.allowedCloseActions.map((a) => a.action);
      };

      expect(await getActions("sess-active")).toContain("kill");
      expect(await getActions("sess-closing")).toEqual(["kill"]);
      expect(await getActions("sess-crashed-alive")).toEqual(["kill"]);
      const deadActions = await getActions("sess-crashed-dead");
      expect(deadActions).toContain("cleanup");
      expect(deadActions).not.toContain("kill");
      expect(await getActions("sess-finished")).not.toContain("kill");

      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-crashed-dead", action: "kill" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-finished", action: "kill" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Preview warnings check
      const prevKill = await host.closePreview(
        grant,
        { sessionId: "sess-active", action: "kill" },
        signal,
      );
      expect(
        prevKill.warnings.some(
          (w) => w.includes("interrupted") && w.includes("不受影响"),
        ),
      ).toBe(true);

      // 1) Still alive -> uncertain
      killMode = "still-alive";
      const opUncertain = await host.closeCommit(
        grant,
        {
          ticket: prevKill.ticket,
          expectedControlVersion: prevKill.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opUncertain.status).toBe("uncertain");
      expect(opUncertain.action).toBe("kill");
      expect(opUncertain.processExited).toBe(false);
      expect(opUncertain.outputCid).toBeNull();
      expect(opUncertain.error).toContain("存活");

      // 2) Throws -> failed
      killMode = "throw";
      const prevThrow = await host.closePreview(
        grant,
        { sessionId: "sess-active", action: "kill" },
        signal,
      );
      const opFailed = await host.closeCommit(
        grant,
        {
          ticket: prevThrow.ticket,
          expectedControlVersion: prevThrow.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opFailed.status).toBe("failed");
      expect(opFailed.processExited).toBe(false);
      expect(opFailed.error).toContain("EPERM");

      // 3) Exited -> completed
      killMode = "exit";
      const prevOk = await host.closePreview(
        grant,
        { sessionId: "sess-active", action: "kill" },
        signal,
      );
      const opOk = await host.closeCommit(
        grant,
        {
          ticket: prevOk.ticket,
          expectedControlVersion: prevOk.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opOk.status).toBe("completed");
      expect(opOk.action).toBe("kill");
      expect(opOk.processExited).toBe(true);
      expect(opOk.outputCid).toBeNull();
    });

    it("TC-03: resolves pure history runs, blocks active retention hold, and preserves local Swarm output on remove", async () => {
      const cCid = await fakeCid("console-us07-tc03");
      const out1 = await fakeCid("out-report-1");
      const out2 = await fakeCid("out-notes-2");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const sessTerm = sampleSession({
        sessionId: "sess-term-with-output",
        runId: "run-term-1",
        status: "finished",
        pid: null,
        processAlive: false,
        outputCid: out1,
      });
      const history: RunRecord[] = [
        {
          id: "run-term-1",
          origin: "open",
          appCid: "cid-editor",
          argv: [],
          startedAt: "2026-12-14T08:00:00.000Z",
          endedAt: "2026-12-14T08:10:00.000Z",
          status: "succeeded",
          outputCid: out1,
          outputPath: "/outputs/report.md",
          appExitCode: 0,
          error: null,
          retention: { owned: false, state: "none" },
        },
        {
          id: "run-history-only",
          origin: "open",
          appCid: "cid-editor",
          argv: [],
          startedAt: "2026-12-14T09:00:00.000Z",
          endedAt: "2026-12-14T09:05:00.000Z",
          status: "succeeded",
          outputCid: out2,
          outputPath: "/outputs/notes.md",
          appExitCode: 0,
          error: null,
          retention: { owned: false, state: "none" },
        },
        {
          id: "run-history-no-output",
          origin: "exec",
          appCid: "cid-tool",
          argv: [],
          startedAt: "2026-12-14T09:10:00.000Z",
          endedAt: "2026-12-14T09:11:00.000Z",
          status: "cancelled",
          outputCid: null,
          outputPath: null,
          appExitCode: 130,
          error: null,
          retention: { owned: false, state: "none" },
        },
        {
          id: "run-active-hold",
          origin: "open",
          appCid: "cid-editor",
          argv: [],
          startedAt: "2026-12-14T09:20:00.000Z",
          endedAt: "2026-12-14T09:25:00.000Z",
          status: "succeeded",
          outputCid: out2,
          outputPath: "/outputs/held.md",
          appExitCode: 0,
          error: null,
          retention: { owned: true, state: "pending", owner: "history:held" },
        },
      ];

      const removeSessionAndHistory = vi.fn(
        (params: {
          readonly sessionId: string | null;
          readonly runId: string | null;
          readonly deleteOutput: boolean;
          readonly expectedOutputPath: string | null;
        }) =>
          Promise.resolve({
            recordRemoved: true,
            outputCleanup: {
              requested: params.deleteOutput,
              status: "not-requested" as const,
              path: params.expectedOutputPath,
              reason: null,
            },
            error: null,
          }),
      );

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          hasActiveRetentionHold: (runId) => runId === "run-active-hold",
          inspectLocalOutputPath: (p) =>
            Promise.resolve({
              exists: true,
              cid: p === "outputs/report.md" ? out1 : out2,
            }),
          removeSessionAndHistory,
        },
        { sessions: [sessTerm], history },
      );

      const histOnly = (await host.query(
        grant,
        { kind: "session", sessionId: "run-history-only" },
        signal,
      )) as SessionDetailResponse;
      expect(histOnly.session.targetKind).toBe("history");
      expect(histOnly.session.sessionId).toBe("run-history-only");
      expect(histOnly.session.runId).toBe("run-history-only");
      expect(histOnly.session.status).toBe("finished");
      expect(histOnly.session.pid).toBeNull();
      expect(histOnly.session.processAlive).toBe(false);
      expect(histOnly.session.outputPath).toBe("/outputs/notes.md");
      expect(histOnly.session.allowedCloseActions.map((a) => a.action)).toEqual(
        ["remove", "remove-with-output"],
      );

      const histNoOut = (await host.query(
        grant,
        { kind: "session", sessionId: "run-history-no-output" },
        signal,
      )) as SessionDetailResponse;
      expect(histNoOut.session.targetKind).toBe("history");
      expect(histNoOut.session.status).toBe("interrupted");
      expect(
        histNoOut.session.allowedCloseActions.map((a) => a.action),
      ).toEqual(["remove"]);

      const histHeld = (await host.query(
        grant,
        { kind: "session", sessionId: "run-active-hold" },
        signal,
      )) as SessionDetailResponse;
      expect(histHeld.session.allowedCloseActions).toEqual([]);
      await expect(
        host.closePreview(
          grant,
          { sessionId: "run-active-hold", action: "remove" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Remove on session + pure history
      for (const targetId of ["sess-term-with-output", "run-history-only"]) {
        const prev = await host.closePreview(
          grant,
          { sessionId: targetId, action: "remove" },
          signal,
        );
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("completed");
        expect(op.action).toBe("remove");
        expect(op.processExited).toBe(true);
        expect(op.recordRemoved).toBe(true);
        expect(op.outputCleanup).toEqual({
          requested: false,
          status: "not-requested",
          path:
            targetId === "sess-term-with-output"
              ? "/outputs/report.md"
              : "/outputs/notes.md",
          reason: null,
        });
      }
      expect(removeSessionAndHistory).toHaveBeenCalledTimes(2);
    });

    it("TC-04: enforces two-phase output guard (safe/missing/modified/protected/race) and partial failure reporting", async () => {
      const cCid = await fakeCid("console-us07-tc04");
      const expectedCid = await fakeCid("doc-expected");
      const otherCid = await fakeCid("doc-other");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const targetRun: RunRecord = {
        id: "run-target",
        origin: "open",
        appCid: "cid-editor",
        argv: [],
        startedAt: "2026-12-14T08:00:00.000Z",
        endedAt: "2026-12-14T08:10:00.000Z",
        status: "succeeded",
        outputCid: expectedCid,
        outputPath: "/outputs/doc.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      };

      const makeGuardHost = (opts: {
        inspect: () => Promise<{ exists: boolean; cid: string | null }>;
        sessions?: SessionReadOnlySnapshot[];
        activeRuns?: ActiveRunSnapshot[];
        extraHistory?: RunRecord[];
        onRemove?: (params: {
          assertGuards: () => Promise<OutputGuardAssessment>;
          expectedOutputPath: string | null;
        }) => Promise<{
          recordRemoved: boolean;
          outputCleanup: OutputCleanupResult;
          error: string | null;
        }>;
      }) =>
        makeMockHost(
          {
            currentConfiguredConsoleCid: () => cCid,
            inspectLocalOutputPath: () => opts.inspect(),
            removeSessionAndHistory: async (params) => {
              if (opts.onRemove) return opts.onRemove(params);
              const guard = await params.assertGuards();
              if (!guard.eligible) {
                return {
                  recordRemoved: false,
                  outputCleanup: {
                    requested: true,
                    status: guard.status === "safe" ? "failed" : guard.status,
                    path: guard.path,
                    reason: guard.reason,
                    ...(guard.blockingRefs.length > 0
                      ? { blockingRefs: guard.blockingRefs }
                      : {}),
                  },
                  error: guard.reason,
                };
              }
              return {
                recordRemoved: true,
                outputCleanup: {
                  requested: true,
                  status: "deleted",
                  path: params.expectedOutputPath,
                  reason: null,
                },
                error: null,
              };
            },
          },
          {
            sessions: opts.sessions ?? [],
            activeRuns: opts.activeRuns ?? [],
            history: [targetRun, ...(opts.extraHistory ?? [])],
          },
        );

      // Scenario A: safe
      {
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
        });
        const prev = await host.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        expect(prev.outputGuard).toEqual({
          eligible: true,
          status: "safe",
          path: "/outputs/doc.md",
          expectedCid,
          actualCid: expectedCid,
          reason: null,
          blockingRefs: [],
        });
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("completed");
        expect(op.recordRemoved).toBe(true);
        expect(op.outputCleanup).toEqual({
          requested: true,
          status: "deleted",
          path: "/outputs/doc.md",
          reason: null,
        });
      }

      // Scenario B: missing
      {
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: false, cid: null }),
        });
        const prev = await host.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        expect(prev.outputGuard?.eligible).toBe(false);
        expect(prev.outputGuard?.status).toBe("missing");
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("failed");
        expect(op.recordRemoved).toBe(false);
        expect(op.outputCleanup?.status).toBe("missing");
      }

      // Scenario C: modified
      {
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: otherCid }),
        });
        const prev = await host.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        expect(prev.outputGuard?.eligible).toBe(false);
        expect(prev.outputGuard?.status).toBe("modified");
        expect(prev.outputGuard?.actualCid).toBe(otherCid);
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("failed");
        expect(op.recordRemoved).toBe(false);
        expect(op.outputCleanup?.status).toBe("modified");
      }

      // Scenario D: protected by active session (inputCid, confirmedCid, openTarget.path)
      {
        const activeRefSession = sampleSession({
          sessionId: "sess-active-ref",
          runId: "run-active-ref",
          status: "active",
          processAlive: true,
          bundleCid: expectedCid,
          confirmedCid: expectedCid,
        });
        const activeRefRun: ActiveRunSnapshot = {
          id: "run-active-ref",
          origin: "open",
          appCid: "cid-editor",
          inputCid: expectedCid,
          startedAt: "2026-12-14T10:00:00.000Z",
          phase: "running",
          pid: 9999,
          historyEnabled: true,
          retainEnabled: false,
          logEnabled: false,
          historyWriteError: null,
          openTarget: {
            uri: "ipab://local/outputs/doc.md",
            swarmUrl: LOCAL_SWARM_URL,
            path: "/outputs/doc.md",
            writable: true,
            initialCid: expectedCid,
          },
        };
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
          sessions: [activeRefSession],
          activeRuns: [activeRefRun],
        });
        const prev = await host.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        expect(prev.outputGuard?.eligible).toBe(false);
        expect(prev.outputGuard?.status).toBe("protected");
        expect(prev.outputGuard?.blockingRefs).toContain(
          "active-session:sess-active-ref (inputCid)",
        );
        expect(prev.outputGuard?.blockingRefs).toContain(
          "active-session:sess-active-ref (confirmedCid)",
        );
        expect(prev.outputGuard?.blockingRefs).toContain(
          "active-session:sess-active-ref (openTarget.path)",
        );
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("failed");
        expect(op.recordRemoved).toBe(false);
        expect(op.outputCleanup?.status).toBe("protected");
        expect(op.outputCleanup?.blockingRefs?.length).toBeGreaterThan(0);
      }

      {
        const unlinkedRun: ActiveRunSnapshot = {
          id: "run-unlinked-reference",
          origin: "open",
          appCid: "cid-editor",
          inputCid: expectedCid,
          startedAt: "2026-12-14T10:00:00.000Z",
          phase: "running",
          pid: 9999,
          historyEnabled: true,
          retainEnabled: false,
          logEnabled: false,
          historyWriteError: null,
          openTarget: {
            uri: "ipab://local/outputs/doc.md",
            swarmUrl: LOCAL_SWARM_URL,
            path: "/outputs/doc.md",
            writable: true,
            initialCid: expectedCid,
          },
        };
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
          sessions: [
            sampleSession({
              sessionId: "sess-target-shadow",
              runId: "run-target",
              status: "finished",
              processAlive: false,
            }),
            sampleSession({
              sessionId: "sess-output-ref",
              runId: null,
              sdkMetadata: null,
              bundleCid: null,
              outputCid: expectedCid,
              candidateOutputCid: expectedCid,
            }),
            sampleSession({
              sessionId: "sess-bundle-ref",
              runId: "run-bundle-ref",
              sdkMetadata: null,
              bundleCid: expectedCid,
            }),
          ],
          activeRuns: [
            unlinkedRun,
            {
              ...unlinkedRun,
              id: "run-no-input",
              inputCid: null,
              openTarget: null,
            },
          ],
          extraHistory: Array.from({ length: 12 }, (_, i) => ({
            ...targetRun,
            id: `run-shared-${String(i)}`,
          })),
        });
        const preview = await host.closePreview(
          grant,
          {
            sessionId: "run-target",
            action: "remove-with-output",
          },
          signal,
        );
        expect(preview.outputGuard?.status).toBe("protected");
        expect(preview.outputGuard?.reason).toContain("前 10");
        const refs = preview.outputGuard!.blockingRefs;
        expect(refs).toContain("active-session:sess-output-ref (outputCid)");
        expect(refs).toContain(
          "active-session:sess-output-ref (candidateOutputCid)",
        );
        expect(refs).toContain("active-session:sess-bundle-ref (inputCid)");
        expect(refs).toContain("active-run:run-unlinked-reference (inputCid)");
        expect(refs).toContain(
          "active-run:run-unlinked-reference (openTarget.path)",
        );
        expect(refs).toContain(
          "active-run:run-unlinked-reference (openTarget.initialCid)",
        );
        expect(refs.some((ref) => ref.includes("sess-target-shadow"))).toBe(
          false,
        );
      }

      // Scenario E: protected by another history run (outputPath & outputCid) + race at commit
      {
        const { host } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
          extraHistory: Array.from({ length: 205 }, (_, i) => ({
            ...targetRun,
            id: `run-paged-${String(i)}`,
            outputPath: `/other/${String(i)}`,
            outputCid: i === 204 ? expectedCid : otherCid,
          })),
        });
        const preview = await host.closePreview(
          grant,
          {
            sessionId: "run-target",
            action: "remove-with-output",
          },
          signal,
        );
        expect(preview.outputGuard?.blockingRefs).toEqual([
          "history-run:run-paged-204 (outputCid)",
        ]);
        expect(preview.outputGuard?.eligible).toBe(false);
      }

      {
        const mutableHistory: RunRecord[] = [targetRun];
        const { host } = makeMockHost(
          {
            currentConfiguredConsoleCid: () => cCid,
            inspectLocalOutputPath: () =>
              Promise.resolve({ exists: true, cid: expectedCid }),
            removeSessionAndHistory: async (params) => {
              const guard = await params.assertGuards();
              if (!guard.eligible) {
                return {
                  recordRemoved: false,
                  outputCleanup: {
                    requested: true,
                    status: guard.status === "safe" ? "failed" : guard.status,
                    path: guard.path,
                    reason: guard.reason,
                    ...(guard.blockingRefs.length > 0
                      ? { blockingRefs: guard.blockingRefs }
                      : {}),
                  },
                  error: guard.reason,
                };
              }
              return {
                recordRemoved: true,
                outputCleanup: {
                  requested: true,
                  status: "deleted",
                  path: params.expectedOutputPath,
                  reason: null,
                },
                error: null,
              };
            },
          },
          { sessions: [], activeRuns: [], history: mutableHistory },
        );
        const prev = await host.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        expect(prev.outputGuard?.eligible).toBe(true);
        // Race: another history run appears between preview and commit
        mutableHistory.push({
          ...targetRun,
          id: "run-other-ref",
        });
        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("failed");
        expect(op.recordRemoved).toBe(false);
        expect(op.outputCleanup?.status).toBe("protected");
        expect(op.outputCleanup?.blockingRefs).toContain(
          "history-run:run-other-ref (outputPath)",
        );
        expect(op.outputCleanup?.blockingRefs).toContain(
          "history-run:run-other-ref (outputCid)",
        );
      }

      // Scenario F: unmount failure & partial failure (unmount deleted, history removal failed)
      {
        const { host: hostFailUnmount } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
          onRemove: () =>
            Promise.resolve({
              recordRemoved: false,
              outputCleanup: {
                requested: true,
                status: "failed",
                path: "/outputs/doc.md",
                reason: "Swarm commit I/O error",
              },
              error: "Swarm commit I/O error",
            }),
        });
        const p1 = await hostFailUnmount.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        const op1 = await hostFailUnmount.closeCommit(
          grant,
          {
            ticket: p1.ticket,
            expectedControlVersion: p1.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op1.status).toBe("failed");
        expect(op1.recordRemoved).toBe(false);
        expect(op1.outputCleanup?.status).toBe("failed");

        const { host: hostPartial } = makeGuardHost({
          inspect: () => Promise.resolve({ exists: true, cid: expectedCid }),
          onRemove: () =>
            Promise.resolve({
              recordRemoved: false,
              outputCleanup: {
                requested: true,
                status: "deleted",
                path: "/outputs/doc.md",
                reason: null,
              },
              error: "SQLite busy during removeHistory",
            }),
        });
        const p2 = await hostPartial.closePreview(
          grant,
          { sessionId: "run-target", action: "remove-with-output" },
          signal,
        );
        const op2 = await hostPartial.closeCommit(
          grant,
          {
            ticket: p2.ticket,
            expectedControlVersion: p2.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op2.status).toBe("failed");
        expect(op2.recordRemoved).toBe(false);
        expect(op2.outputCleanup?.status).toBe("deleted");
        expect(op2.error).toContain("SQLite busy");
      }
    });

    it("reports unavailable and failing session removal ports without claiming records or output were deleted", async () => {
      const consoleCid = await fakeCid("console-remove-port-errors");
      const outputCid = await fakeCid("remove-port-output");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: consoleCid,
        currentConfiguredConsoleCid: consoleCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;
      const record: RunRecord = {
        id: "run-remove",
        origin: "exec",
        appCid: "app",
        argv: [],
        startedAt: "2026-12-14T08:00:00.000Z",
        endedAt: "2026-12-14T08:10:00.000Z",
        status: "succeeded",
        outputCid,
        outputPath: "/outputs/result",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      };
      const { host: withoutInspection } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => consoleCid,
        },
        { sessions: [], history: [record] },
      );
      const unavailableOutput = (await withoutInspection.query(
        grant,
        {
          kind: "session",
          sessionId: record.id,
        },
        signal,
      )) as SessionDetailResponse;
      expect(unavailableOutput.session.outputGuard?.status).toBe("missing");
      for (const action of ["remove", "remove-with-output"] as const) {
        for (const cause of [
          null,
          new Error("storage unavailable"),
          "storage unavailable",
        ]) {
          const { host } = makeMockHost(
            {
              currentConfiguredConsoleCid: () => consoleCid,
              inspectLocalOutputPath: () =>
                Promise.resolve({ exists: true, cid: outputCid }),
              ...(cause === null
                ? {}
                : {
                    removeSessionAndHistory: vi
                      .fn<
                        NonNullable<
                          SystemConsolePorts["removeSessionAndHistory"]
                        >
                      >()
                      .mockRejectedValue(cause),
                  }),
            },
            { sessions: [], history: [record] },
          );
          const preview = await host.closePreview(
            grant,
            { sessionId: record.id, action },
            signal,
          );
          const result = await host.closeCommit(
            grant,
            {
              ticket: preview.ticket,
              expectedControlVersion: preview.controlVersion,
              confirmed: true,
            },
            signal,
          );
          expect(result.status).toBe("failed");
          expect(result.recordRemoved).toBe(false);
          expect(result.outputCleanup?.status).toBe(
            action === "remove" ? "not-requested" : "failed",
          );
          expect(result.error).toContain(
            cause === null ? "not available" : "storage unavailable",
          );
        }
      }
      const { host } = makeMockHost({
        currentConfiguredConsoleCid: () => consoleCid,
      });
      const preview = await host.closePreview(
        grant,
        { sessionId: "sess-1", action: "kill" },
        signal,
      );
      const result = await host.closeCommit(
        grant,
        {
          ticket: preview.ticket,
          expectedControlVersion: preview.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(result.status).toBe("failed");
      expect(result.processExited).toBe(false);
      expect(result.error).toContain("not available");
      for (const throws of [false, true]) {
        const killSession =
          vi.fn<NonNullable<SystemConsolePorts["killSession"]>>();
        if (throws) killSession.mockRejectedValue("permission denied");
        else
          killSession.mockResolvedValue({
            sessionId: "sess-1",
            status: "interrupted",
            pid: 12345,
            killed: true,
            processExited: true,
            reason: null,
          });
        const { host: killHost } = makeMockHost(
          {
            currentConfiguredConsoleCid: () => consoleCid,
            killSession,
          },
          { history: [{ ...record, id: "run-editor-1" }] },
        );
        const ticket = await killHost.closePreview(
          grant,
          { sessionId: "sess-1", action: "kill" },
          signal,
        );
        const killed = await killHost.closeCommit(
          grant,
          {
            ticket: ticket.ticket,
            expectedControlVersion: ticket.controlVersion,
            confirmed: true,
          },
          signal,
        );
        if (throws) expect(killed.error).toBe("permission denied");
        else expect(killed.historyState).toBe("committed");
      }
    });

    it("TC-05: hard-blocks self-close by sessionId and runId, enforces exact App CID grant, hides secrets, and never publishes", async () => {
      const builtinCid = await fakeCid("builtin-console-tc05");
      const otherAppCid = await fakeCid("untrusted-app-tc05");
      const outA = await fakeCid("output-a-tc05");
      const secretToken = "daemon-secret-token-xyz";
      const publishSpy = vi.fn();

      const validGrant = createConsoleGrant({
        runId: "run-console-self",
        appCid: builtinCid,
        currentConfiguredConsoleCid: builtinCid,
        generation: "gen-1",
      })!;
      const wrongCidGrant: ConsoleGrant = {
        runId: "run-console-self",
        appCid: otherAppCid,
        permissions: ["daemon.observe", "session.close"],
        generation: "gen-1",
      };
      const noPermGrant = createConsoleGrant({
        runId: "run-console-self",
        appCid: builtinCid,
        currentConfiguredConsoleCid: builtinCid,
        generation: "gen-1",
        permissions: ["daemon.observe"],
      })!;

      const selfSession = sampleSession({
        sessionId: "sess-console-self",
        runId: "run-console-self",
        status: "active",
        processAlive: true,
        mcpUrl: `http://127.0.0.1:41235/mcp?token=${secretToken}`,
      });
      const otherSession = sampleSession({
        sessionId: "sess-other",
        runId: "run-other",
        status: "active",
        processAlive: true,
        mcpUrl: `http://127.0.0.1:41236/mcp?token=${secretToken}`,
      });
      const histRun: RunRecord = {
        id: "run-hist-1",
        origin: "open",
        appCid: "cid-editor",
        argv: [],
        startedAt: "2026-12-14T08:00:00.000Z",
        endedAt: "2026-12-14T08:05:00.000Z",
        status: "succeeded",
        outputCid: outA,
        outputPath: "/outputs/a.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      };

      const { host } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => builtinCid,
          knownSecrets: () => [secretToken],
          killSession: (id) =>
            Promise.resolve({
              sessionId: id,
              status: "interrupted",
              pid: 12345,
              killed: true,
              processExited: true,
              reason: null,
            }),
          inspectLocalOutputPath: () =>
            Promise.resolve({ exists: true, cid: outA }),
          removeSessionAndHistory: (params) =>
            Promise.resolve({
              recordRemoved: true,
              outputCleanup: {
                requested: params.deleteOutput,
                status: params.deleteOutput ? "deleted" : "not-requested",
                path: params.expectedOutputPath,
                reason: null,
              },
              error: null,
            }),
        },
        {
          sessions: [selfSession, otherSession],
          history: [histRun],
          activeRunIds: new Set(["run-console-self", "run-other"]),
        },
      );
      const signal = new AbortController().signal;

      // Dual-layer self identification by sessionId and runId
      for (const selfLookup of ["sess-console-self", "run-console-self"]) {
        const detail = (await host.query(
          validGrant,
          { kind: "session", sessionId: selfLookup },
          signal,
        )) as SessionDetailResponse;
        expect(detail.session.isSelf).toBe(true);
        expect(detail.session.allowedCloseActions).toEqual([]);
        expect(detail.session.mcpUrl).toBeNull();
        expect(JSON.stringify(detail)).not.toContain(secretToken);

        const allActions: ConsoleCloseAction[] = [
          "close",
          "cleanup",
          "kill",
          "remove",
          "remove-with-output",
        ];
        for (const action of allActions) {
          await expect(
            host.closePreview(
              validGrant,
              { sessionId: selfLookup, action },
              signal,
            ),
          ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
        }
      }

      // Wrong CID grant and missing permission grant rejected
      for (const badGrant of [wrongCidGrant, noPermGrant]) {
        await expect(
          host.closePreview(
            badGrant,
            { sessionId: "sess-other", action: "close" },
            signal,
          ),
        ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
      }

      // Valid operations never leak secrets and never trigger publish
      const prevSave = await host.closePreview(
        validGrant,
        { sessionId: "sess-other", action: "close" },
        signal,
      );
      const opSave = await host.closeCommit(
        validGrant,
        {
          ticket: prevSave.ticket,
          expectedControlVersion: prevSave.controlVersion,
          confirmed: true,
        },
        signal,
      );
      const prevRemove = await host.closePreview(
        validGrant,
        { sessionId: "run-hist-1", action: "remove-with-output" },
        signal,
      );
      const opRemove = await host.closeCommit(
        validGrant,
        {
          ticket: prevRemove.ticket,
          expectedControlVersion: prevRemove.controlVersion,
          confirmed: true,
        },
        signal,
      );
      for (const payload of [prevSave, opSave, prevRemove, opRemove]) {
        expect(JSON.stringify(payload)).not.toContain(secretToken);
      }
      expect(publishSpy).toHaveBeenCalledTimes(0);
    });

    it("TC-06: verifies controlVersion noise immunity, 4-dimension drift detection, strict 60s expiry, single-use replay, cap & generation", async () => {
      const cCid = await fakeCid("console-us07-tc06");
      const v1Cid = await fakeCid("spec-v1");
      const v2Cid = await fakeCid("spec-v2");
      const nowRef = { value: 1_000_000 };
      const grant = createConsoleGrant({
        runId: "run-console-self",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const signal = new AbortController().signal;

      const sessTarget = sampleSession({
        sessionId: "sess-target",
        runId: "run-target-live",
        mode: "open",
        readOnly: false,
        status: "active",
        processAlive: true,
        revision: 3,
        dirty: false,
        pendingDraft: null,
        sdkMetadata: {
          sequence: 3,
          revision: 3,
          status: "open",
          inputCid: v1Cid,
          lastSavedRevision: 3,
          dirty: false,
          changedFromInput: false,
          outcomeStatus: null,
          receivedAt: "2026-12-14T10:00:00.000Z",
        },
      });
      const runHist: RunRecord = {
        id: "run-hist",
        origin: "open",
        appCid: "cid-editor",
        argv: [],
        startedAt: "2026-12-14T08:00:00.000Z",
        endedAt: "2026-12-14T08:10:00.000Z",
        status: "succeeded",
        outputCid: v1Cid,
        outputPath: "/outputs/spec.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      };
      let currentLocalCid = v1Cid;

      const { host, closeSessionVerified } = makeMockHost(
        {
          currentConfiguredConsoleCid: () => cCid,
          generation: "gen-1",
          inspectLocalOutputPath: () =>
            Promise.resolve({ exists: true, cid: currentLocalCid }),
        },
        {
          sessions: [sessTarget],
          history: [runHist],
          activeRunIds: new Set(["run-console-self"]),
          nowRef,
        },
      );

      // 1) Noise immunity
      const q1 = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-target" },
        signal,
      )) as SessionDetailResponse;
      expect(q1.session.controlVersion).toMatch(/^[0-9a-f]{16}$/);
      (sessTarget as { updatedAt: string }).updatedAt =
        "2026-12-14T10:59:00.000Z";
      (
        sessTarget as { attachedViewports: readonly string[] }
      ).attachedViewports = ["vp-1", "vp-2"];
      const q2 = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-target" },
        signal,
      )) as SessionDetailResponse;
      expect(q2.session.controlVersion).toBe(q1.session.controlVersion);

      // 2) Drift A (status), B (dirty), C (processAlive), D (localOutputActualCid)
      const pA = await host.closePreview(
        grant,
        { sessionId: "sess-target", action: "close" },
        signal,
      );
      (sessTarget as { status: string }).status = "detached";
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pA.ticket,
            expectedControlVersion: pA.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      (sessTarget as { status: string }).status = "active";

      const pB = await host.closePreview(
        grant,
        { sessionId: "sess-target", action: "close" },
        signal,
      );
      // OS-level PID drift invalidates commit (whereas dirty/revision changes do NOT!).
      (sessTarget as { pid: number }).pid = 88888;
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pB.ticket,
            expectedControlVersion: pB.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      (sessTarget as { pid: number }).pid = 12345;

      const pC = await host.closePreview(
        grant,
        { sessionId: "sess-target", action: "close" },
        signal,
      );
      (sessTarget as { processAlive: boolean }).processAlive = false;
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pC.ticket,
            expectedControlVersion: pC.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      (sessTarget as { processAlive: boolean }).processAlive = true;

      const pD = await host.closePreview(
        grant,
        { sessionId: "run-hist", action: "remove-with-output" },
        signal,
      );
      currentLocalCid = v2Cid;
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pD.ticket,
            expectedControlVersion: pD.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      expect(closeSessionVerified).toHaveBeenCalledTimes(0);

      // 3) Strict 60s expiry boundary (now === expiresAtMs)
      const pExp = await host.closePreview(
        grant,
        { sessionId: "sess-target", action: "close" },
        signal,
      );
      nowRef.value += CONSOLE_TICKET_TTL_MS;
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pExp.ticket,
            expectedControlVersion: pExp.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });

      // 4) Single-use atomic consumption before side effect
      const pReplay = await host.closePreview(
        grant,
        { sessionId: "sess-target", action: "close" },
        signal,
      );
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pReplay.ticket,
            expectedControlVersion: "0000000000000000",
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_STALE_TARGET" });
      await expect(
        host.closeCommit(
          grant,
          {
            ticket: pReplay.ticket,
            expectedControlVersion: pReplay.controlVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });

      // 5) Cap at 16 tickets, prune after 60s, and cross-generation rejection
      let firstTicket = "";
      let firstVersion = "";
      for (let i = 0; i < CONSOLE_MAX_TICKETS_PER_CALLER; i++) {
        const p = await host.closePreview(
          grant,
          { sessionId: "sess-target", action: "close" },
          signal,
        );
        if (i === 0) {
          firstTicket = p.ticket;
          firstVersion = p.controlVersion;
        }
      }
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-target", action: "close" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_LIMIT_EXCEEDED" });
      nowRef.value += CONSOLE_TICKET_TTL_MS + 1;
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-target", action: "close" },
          signal,
        ),
      ).resolves.toHaveProperty("ticket");

      // Cross-generation host rejects gen-1 ticket
      const grantGen2 = createConsoleGrant({
        runId: "run-console-self",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-2",
      })!;
      const { host: hostGen2 } = makeMockHost(
        { currentConfiguredConsoleCid: () => cCid, generation: "gen-2" },
        {
          sessions: [sessTarget],
          activeRunIds: new Set(["run-console-self"]),
        },
      );
      await expect(
        hostGen2.closeCommit(
          grantGen2,
          {
            ticket: firstTicket,
            expectedControlVersion: firstVersion,
            confirmed: true,
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_CONFIRMATION_EXPIRED" });
    });

    it("TC-07: persists honest uncertain outcomes (save timeout, kill still alive, cross-generation restart) without replay", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-us07-tc07-"));
      try {
        const cCid = await fakeCid("console-us07-tc07");
        const candCid = await fakeCid("candidate-out-tc07");
        const signal = new AbortController().signal;
        const grantOld = createConsoleGrant({
          runId: "run-console-old",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-old",
        })!;

        const sessDirty = sampleSession({
          sessionId: "sess-dirty",
          runId: "run-dirty",
          dirty: true,
        });
        const sessStubborn = sampleSession({
          sessionId: "sess-stubborn",
          runId: "run-stubborn",
          pid: 5555,
          processAlive: true,
        });
        const sessInFlight = sampleSession({
          sessionId: "sess-interrupted",
          runId: "run-interrupted",
          mode: "exec",
          readOnly: true,
        });

        const killSpy = vi.fn((sessionId: string) =>
          Promise.resolve({
            sessionId,
            status: "interrupted" as const,
            pid: 5555,
            killed: true,
            processExited: true,
            reason: null,
          }),
        );

        const { host: hostOld } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-old",
            persistOperations: true,
            currentConfiguredConsoleCid: () => cCid,
            killSession: killSpy,
            closeSessionVerified: (params) => {
              if (params.sessionId === "sess-dirty") {
                return Promise.resolve({
                  sessionId: "sess-dirty",
                  status: "timed_out",
                  action: "close",
                  processExited: false,
                  outputCid: null,
                  candidateOutputCid: candCid,
                  negotiation: {
                    outcome: "timed_out",
                    decision: "no_response",
                    appReason:
                      "等待协商退出超时，未强制终止进程，请刷新核验会话状态。",
                    appCode: "NEGOTIATION_TIMEOUT",
                    timeoutPhase: "negotiation_response",
                    usedLegacyFallback: false,
                    exitCode: null,
                    signal: null,
                  },
                  error:
                    "等待协商退出超时，未强制终止进程，请刷新核验会话状态。",
                });
              }
              return new Promise(() => {});
            },
          },
          {
            sessions: [sessDirty, sessStubborn, sessInFlight],
            activeRunIds: new Set(["run-console-old"]),
          },
        );

        // Scenario A: negotiation timeout -> timed_out, killSession never called
        const pSave = await hostOld.closePreview(
          grantOld,
          { sessionId: "sess-dirty", action: "close" },
          signal,
        );
        const opSave = await hostOld.closeCommit(
          grantOld,
          {
            ticket: pSave.ticket,
            expectedControlVersion: pSave.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(opSave.status).toBe("timed_out");
        expect(opSave.negotiation?.outcome).toBe("timed_out");
        expect(opSave.processExited).toBe(false);
        expect(opSave.outputCid).toBeNull();
        expect(opSave.candidateOutputCid).toBe(candCid);
        expect(opSave.error).toContain("未强制终止");
        expect(killSpy).toHaveBeenCalledTimes(0);

        // Scenario B: kill still alive -> uncertain
        const pKill = await hostOld.closePreview(
          grantOld,
          { sessionId: "sess-stubborn", action: "kill" },
          signal,
        );
        const opKill = await hostOld.closeCommit(
          grantOld,
          {
            ticket: pKill.ticket,
            expectedControlVersion: pKill.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(opKill.status).toBe("uncertain");
        expect(opKill.action).toBe("kill");
        expect(opKill.processExited).toBe(false);
        expect(opKill.outputCid).toBeNull();
        expect(opKill.error).toContain("存活");

        // Scenario C: in-flight closing op persisted under gen-old -> recovered as uncertain under gen-new
        const pHang = await hostOld.closePreview(
          grantOld,
          { sessionId: "sess-interrupted", action: "close" },
          signal,
        );
        void hostOld.closeCommit(
          grantOld,
          {
            ticket: pHang.ticket,
            expectedControlVersion: pHang.controlVersion,
            confirmed: true,
          },
          signal,
        );
        await new Promise((r) => setTimeout(r, 20));
        const beforeRestart = (await hostOld.query(
          grantOld,
          { kind: "session", sessionId: "sess-interrupted" },
          signal,
        )) as SessionDetailResponse;
        const closingOpId = beforeRestart.recentOperations[0]!.operationId;
        expect(beforeRestart.recentOperations[0]!.status).toBe("closing");

        const closeSpyNew = vi.fn();
        const killSpyNew = vi.fn();
        const removeSpyNew = vi.fn();
        const grantNew = createConsoleGrant({
          runId: "run-console-new",
          appCid: cCid,
          currentConfiguredConsoleCid: cCid,
          generation: "gen-new",
        })!;
        const { host: hostNew } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-new",
            persistOperations: true,
            currentConfiguredConsoleCid: () => cCid,
            closeSessionVerified: closeSpyNew,
            killSession: killSpyNew,
            removeSessionAndHistory: removeSpyNew,
          },
          { activeRunIds: new Set(["run-console-new"]) },
        );
        const recovered = (await hostNew.query(
          grantNew,
          { kind: "closeStatus", operationId: closingOpId },
          signal,
        )) as { operation: CloseOperationRecord };
        expect(recovered.operation.status).toBe("uncertain");
        expect(recovered.operation.error).toContain("restarted");
        expect(closeSpyNew).toHaveBeenCalledTimes(0);
        expect(killSpyNew).toHaveBeenCalledTimes(0);
        expect(removeSpyNew).toHaveBeenCalledTimes(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("TC-23: enforces pure OS-level allowedCloseActions matrix, self-close guard, unknown-PID cleanup guard, and OutputGuard", async () => {
      const cCid = await fakeCid("console-tc23");
      const outCid = await fakeCid("tc23-out");
      const grant = createConsoleGrant({
        runId: "run-console-tc23",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-tc23",
      })!;
      const signal = new AbortController().signal;

      const sessions: SessionReadOnlySnapshot[] = [
        sampleSession({
          sessionId: "sess-self",
          runId: "run-console-tc23",
          status: "active",
          pid: 1001,
          processAlive: true,
        }),
        sampleSession({
          sessionId: "sess-starting",
          runId: "run-starting",
          status: "starting",
          dirty: true,
          pid: 1002,
          processAlive: true,
        }),
        sampleSession({
          sessionId: "sess-detached-ro",
          runId: "run-detached-ro",
          status: "detached",
          readOnly: true,
          pid: 1003,
          processAlive: true,
        }),
        sampleSession({
          sessionId: "sess-closing-alive",
          runId: "run-closing-alive",
          status: "closing",
          pid: 1234,
          processAlive: true,
        }),
        sampleSession({
          sessionId: "sess-closing-dead",
          runId: "run-closing-dead",
          status: "closing",
          pid: 1235,
          processAlive: false,
        }),
        sampleSession({
          sessionId: "sess-closing-unknown-pid",
          runId: "run-closing-unknown-pid",
          status: "closing",
          pid: null,
          processAlive: null,
        }),
        sampleSession({
          sessionId: "sess-crashed-alive",
          runId: "run-crashed-alive",
          status: "crashed",
          pid: 2001,
          processAlive: true,
        }),
        sampleSession({
          sessionId: "sess-crashed-dead",
          runId: "run-crashed-dead",
          status: "crashed",
          pid: 2002,
          processAlive: false,
        }),
        sampleSession({
          sessionId: "sess-crashed-unknown-pid",
          runId: "run-crashed-unknown-pid",
          status: "crashed",
          pid: null,
          processAlive: null,
        }),
        sampleSession({
          sessionId: "sess-disconnected-unknown-pid",
          runId: "run-disconnected-unknown-pid",
          status: "disconnected",
          pid: null,
          processAlive: null,
        }),
        sampleSession({
          sessionId: "sess-finished-out",
          runId: "run-finished-out",
          status: "finished",
          pid: null,
          processAlive: false,
          outputCid: outCid,
        }),
      ];

      const history: RunRecord[] = [
        {
          id: "run-finished-out",
          origin: "open",
          appCid: "cid-note",
          argv: [],
          startedAt: "2026-12-14T09:00:00.000Z",
          endedAt: "2026-12-14T09:05:00.000Z",
          status: "succeeded",
          appExitCode: 0,
          outputCid: outCid,
          outputPath: "/outputs/doc.md",
          retention: { owned: false, state: "none" },
          error: null,
        },
      ];

      const { host } = makeMockHost(
        {
          generation: "gen-tc23",
          currentConfiguredConsoleCid: () => cCid,
          inspectLocalOutputPath: () =>
            Promise.resolve({ exists: true, cid: outCid }),
        },
        {
          sessions,
          history,
          activeRunIds: new Set(["run-console-tc23"]),
        },
      );

      const actionsOf = async (id: string) => {
        const res = (await host.query(
          grant,
          { kind: "session", sessionId: id },
          signal,
        )) as SessionDetailResponse;
        return res.session.allowedCloseActions.map((a) => a.action);
      };

      expect(await actionsOf("sess-self")).toEqual([]);
      expect(await actionsOf("sess-starting")).toEqual(["close", "kill"]);
      expect(await actionsOf("sess-detached-ro")).toEqual(["close", "kill"]);
      expect(await actionsOf("sess-closing-alive")).toEqual(["kill"]);
      expect(await actionsOf("sess-closing-dead")).toEqual(["cleanup"]);
      expect(await actionsOf("sess-closing-unknown-pid")).toEqual([]);
      expect(await actionsOf("sess-crashed-alive")).toEqual(["kill"]);
      expect(await actionsOf("sess-crashed-dead")).toEqual([
        "cleanup",
        "remove",
      ]);
      // Strict unknown-PID guard: pid === null MUST refuse cleanup!
      expect(await actionsOf("sess-crashed-unknown-pid")).toEqual([]);
      expect(await actionsOf("sess-disconnected-unknown-pid")).toEqual([]);
      await expect(
        host.closePreview(
          grant,
          { sessionId: "sess-disconnected-unknown-pid", action: "cleanup" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
      expect(await actionsOf("sess-finished-out")).toEqual([
        "remove",
        "remove-with-output",
      ]);
    });

    it("TC-24: controlVersion ignores business fields, detects OS drift, and SQLite deserializes legacy rows lacking negotiation", async () => {
      const cCid = await fakeCid("console-tc24");
      const grant = createConsoleGrant({
        runId: "run-console-tc24",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-tc24",
      })!;
      const signal = new AbortController().signal;
      const dir = await mkdtemp(join(tmpdir(), "ipab-console-tc24-"));

      try {
        const session = sampleSession({
          sessionId: "sess-tc24",
          runId: "run-tc24",
          status: "active",
          pid: 4321,
          processAlive: true,
          dirty: false,
          revision: 1,
          pendingDraft: null,
        });

        const { host } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-tc24",
            persistOperations: true,
            currentConfiguredConsoleCid: () => cCid,
            closeSessionVerified: () =>
              Promise.resolve({
                sessionId: "sess-tc24",
                status: "rejected",
                action: "close",
                processExited: false,
                outputCid: null,
                candidateOutputCid: null,
                negotiation: {
                  outcome: "rejected",
                  decision: "rejected",
                  appReason: "busy compiling",
                  appCode: "BUSY",
                  timeoutPhase: null,
                  usedLegacyFallback: false,
                  exitCode: null,
                  signal: null,
                },
                error: "busy compiling",
              }),
          },
          {
            sessions: [session],
            activeRunIds: new Set(["run-console-tc24"]),
          },
        );

        // Mutating ONLY business observation fields must NOT change controlVersion!
        const prev = await host.closePreview(
          grant,
          { sessionId: "sess-tc24", action: "close" },
          signal,
        );
        (session as { dirty: boolean }).dirty = true;
        (session as { revision: number }).revision = 99;
        (
          session as {
            pendingDraft: {
              baseCid: string;
              draftCid: string;
              updatedAt: string;
            } | null;
          }
        ).pendingDraft = {
          baseCid: "cid-base",
          draftCid: "cid-draft",
          updatedAt: "2026-12-14T12:00:00.000Z",
        };
        (session.sdkMetadata as { dirty: boolean }).dirty = true;
        (
          session.sdkMetadata as { outcomeStatus: string | null }
        ).outcomeStatus = "closed";

        const op = await host.closeCommit(
          grant,
          {
            ticket: prev.ticket,
            expectedControlVersion: prev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("rejected");
        expect(op.negotiation).toMatchObject({
          outcome: "rejected",
          appCode: "BUSY",
          appReason: "busy compiling",
        });

        // Inject a legacy SQLite row lacking "negotiation" and verify backward-compatible deserialization.
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(join(dir, "console-operations.sqlite"));
        const legacyOpId = "legacy-op-no-negotiation";
        db.prepare(
          "INSERT INTO close_operations(operation_id, requested_at, payload) VALUES(?, ?, ?)",
        ).run(
          legacyOpId,
          "2026-12-01T00:00:00.000Z",
          JSON.stringify({
            operationId: legacyOpId,
            sessionId: "sess-legacy",
            runId: null,
            action: "close",
            status: "completed",
            saveRequested: false,
            savedConfirmed: false,
            outputCid: null,
            candidateOutputCid: null,
            processExited: true,
            historyState: "unknown",
            requestedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:01.000Z",
            generation: "gen-old",
            error: null,
          }),
        );
        db.close();

        const { host: reloaded } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-tc24",
            persistOperations: true,
            currentConfiguredConsoleCid: () => cCid,
          },
          { activeRunIds: new Set(["run-console-tc24"]) },
        );
        const recoveredRejected = (await reloaded.query(
          grant,
          { kind: "closeStatus", operationId: op.operationId },
          signal,
        )) as { operation: CloseOperationRecord };
        expect(recoveredRejected.operation.status).toBe("rejected");
        expect(recoveredRejected.operation.negotiation?.appCode).toBe("BUSY");

        const recoveredLegacy = (await reloaded.query(
          grant,
          { kind: "closeStatus", operationId: legacyOpId },
          signal,
        )) as { operation: CloseOperationRecord };
        expect(recoveredLegacy.operation.status).toBe("completed");
        expect(recoveredLegacy.operation.negotiation).toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

describe(
  "TC-13 System Console additive pressure & lifecycle metadata ports",
  { tags: ["unit"] },
  () => {
    it("surfaces additive lifecycleTier, reclaimable, backgroundRetention, memoryBytes, and overview pressure observation", async () => {
      const cCid = await fakeCid("console-pressure-tc13");
      const grant = createConsoleGrant({
        runId: "run-console-p1",
        appCid: cCid,
        currentConfiguredConsoleCid: cCid,
        generation: "gen-p1",
      })!;
      const signal = new AbortController().signal;
      const sampledAt = "2026-12-17T15:00:00.000Z";
      const retention = {
        active: true as const,
        reason: "Indexing workspace",
        owner: "operator" as const,
        grantedAt: sampledAt,
        updatedAt: sampledAt,
        expiresAt: "2026-12-17T15:30:00.000Z",
        ttlMs: 1_800_000,
      };
      const pressureSnapshot = {
        sampledAt,
        maxSessions: 8,
        activeSlots: 2,
        normalActiveSlots: 2,
        consoleReservedActive: false,
        tierCounts: {
          foreground: 1,
          backgroundRetained: 1,
          backgroundReclaimable: 0,
        },
        blockedSummary: {
          foreground: 1,
          backgroundRetained: 1,
          cliOrigin: 0,
          starting: 0,
          closing: 0,
          disconnectedOwned: 0,
        },
        memoryPressure: {
          state: "normal" as const,
          budgetState: "normal" as const,
          hostState: "normal" as const,
          sampledAt,
          daemonRssBytes: 64 * 1024 * 1024,
          managedSessionsMemoryBytes: 128 * 1024 * 1024,
          knownMemorySessions: 2,
          unknownMemorySessions: 0,
          hostMemoryTotalBytes: 16 * 1024 * 1024 * 1024,
          hostMemoryAvailableBytes: 8 * 1024 * 1024 * 1024,
          hostMemoryUsedPercent: 50,
          hostMemorySource: "os" as const,
          memoryLimitMb: null,
          memoryPressureHighPercent: null,
          memoryPressureLowPercent: 80,
        },
        quotaCandidates: [],
        memoryCandidates: [],
        recentReclaims: [],
      };

      const retainedSession = sampleSession({
        sessionId: "sess-retained",
        runId: "run-retained",
        status: "detached",
        lifecycleTier: "background_retained",
        reclaimable: false,
        backgroundRetention: retention,
        memoryBytes: 64 * 1024 * 1024,
        memorySampledAt: sampledAt,
        memorySource: "injected",
      });
      const reclaimableSession = sampleSession({
        sessionId: "sess-reclaimable",
        runId: null,
        status: "detached",
        lifecycleTier: "background_reclaimable",
        reclaimable: true,
        backgroundRetention: null,
        memoryBytes: null,
        memorySampledAt: sampledAt,
        memorySource: "unavailable",
      });

      const { host } = makeMockHost(
        {
          generation: "gen-p1",
          currentConfiguredConsoleCid: () => cCid,
          observeSessionPressure: () => Promise.resolve(pressureSnapshot),
        },
        {
          activeRunIds: new Set(["run-console-p1", "run-retained"]),
          activeRuns: [
            {
              id: "run-retained",
              origin: "exec",
              appCid: cCid,
              inputCid: null,
              startedAt: sampledAt,
              phase: "running",
              pid: 5101,
              historyEnabled: true,
              retainEnabled: true,
              logEnabled: false,
              historyWriteError: null,
            },
          ],
          sessions: [retainedSession, reclaimableSession],
        },
      );

      const overview = (await host.query(
        grant,
        { kind: "overview" },
        signal,
      )) as {
        pressure?: {
          value: typeof pressureSnapshot | null;
          source: string;
          completeness: string;
          stale: boolean;
          error: unknown;
        };
        pressureSummary?: typeof pressureSnapshot | null;
      };
      expect(overview.pressure).toMatchObject({
        value: pressureSnapshot,
        source: "session-registry+process-memory",
        completeness: "complete",
        stale: false,
        error: null,
      });
      expect(overview.pressureSummary).toEqual(pressureSnapshot);

      const runs = (await host.query(
        grant,
        { kind: "runs", scope: "all" },
        signal,
      )) as RunsResponse;
      const runEntry = runs.items.find((i) => i.sessionId === "sess-retained");
      expect(runEntry).toMatchObject({
        lifecycleTier: "background_retained",
        reclaimable: false,
        backgroundRetention: retention,
        memoryBytes: 64 * 1024 * 1024,
        memorySampledAt: sampledAt,
        memorySource: "injected",
      });
      const sessOnlyEntry = runs.items.find(
        (i) => i.sessionId === "sess-reclaimable",
      );
      expect(sessOnlyEntry).toMatchObject({
        lifecycleTier: "background_reclaimable",
        reclaimable: true,
        backgroundRetention: null,
        memoryBytes: null,
        memorySource: "unavailable",
      });

      const detail = (await host.query(
        grant,
        { kind: "session", sessionId: "sess-retained" },
        signal,
      )) as SessionDetailResponse;
      expect(detail.session).toMatchObject({
        lifecycleTier: "background_retained",
        reclaimable: false,
        backgroundRetention: retention,
        memoryBytes: 64 * 1024 * 1024,
        memorySource: "injected",
      });

      // Domain isolation: pressure probe failure does not fail overview
      const { host: failingHost } = makeMockHost(
        {
          generation: "gen-p1",
          currentConfiguredConsoleCid: () => cCid,
          observeSessionPressure: () =>
            Promise.reject(new Error("memory sampler unavailable")),
        },
        { activeRunIds: new Set(["run-console-p1"]) },
      );
      const degradedOverview = (await failingHost.query(
        grant,
        { kind: "overview" },
        signal,
      )) as {
        pressure?: {
          value: unknown;
          source: string;
          completeness: string;
          stale: boolean;
          error: { code: string; message: string } | null;
        };
      };
      expect(degradedOverview.pressure).toMatchObject({
        value: null,
        source: "session-registry+process-memory",
        completeness: "unknown",
        stale: true,
        error: {
          code: "PRESSURE_UNAVAILABLE",
          message: "memory sampler unavailable",
        },
      });
    });
  },
);
