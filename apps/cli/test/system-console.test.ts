import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { builtinContent, resolveReservedBuiltinApp } from "../src/builtins.js";
import {
  DIAGNOSTICS_MAX_ENTRIES,
  DIAGNOSTICS_MAX_ENTRY_BYTES,
  listHubHealthObservations,
  projectDiagnosticEntry,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
  recordHubHealthObservation,
} from "../src/diagnostics-journal.js";
import { readRedactedLogPage, redactSensitiveText } from "../src/logs.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { readRawDefaultHubSwarmAlias } from "../src/hub-store.js";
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
  type ConsoleGrant,
  type SwarmsResponse,
  type SystemConsolePorts,
} from "../src/system-console.js";
import {
  SessionRegistry,
  type SessionReadOnlySnapshot,
} from "../src/daemon-session-registry.js";
import { ContextHandler } from "../src/ipc.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { HubClient } from "../src/hub-client.js";
import { HubError } from "@ipab/hub-protocol";
import { accountIdentity } from "../src/identity.js";
import type { RunRecord } from "../src/state.js";

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

function sampleSession(
  overrides: Partial<SessionReadOnlySnapshot> = {},
): SessionReadOnlySnapshot {
  return {
    sessionId: "sess-1",
    mode: "open",
    origin: "daemon",
    status: "active",
    target: "cid-target",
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
    hasFinishTool: true,
    hasCancelTool: true,
    processAlive: true,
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
      readonly action: "save" | "discard" | "close" | "cleanup";
    }) =>
      Promise.resolve({
        sessionId: params.sessionId,
        status: "completed" as const,
        action: params.action,
        saveRequested: params.action === "save",
        savedConfirmed: params.action === "save",
        processExited: true,
        outputCid: params.action === "save" ? "cid-final-out" : null,
        candidateOutputCid: params.action === "save" ? "cid-final-out" : null,
        error: null,
      }),
  );

  const ports: SystemConsolePorts = {
    stateDir: join(tmpdir(), `ipab-mock-console-${randomUUID()}`),
    generation: "gen-1",
    now: () => nowRef.value,
    isRunActive: (runId) => activeRunIds.has(runId),
    currentBuiltinConsoleCid: () => "bafkreiconsolecurrent",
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
      names: ["swarm-explorer", "system-console"],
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
  it("rejects malformed paging requests before querying logs or session data", async () => {
    const cid = await fakeCid("console-paging-validation");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const cid = await fakeCid("console-response-limit");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const cid = await fakeCid("console-non-error-observation");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const cid = await fakeCid("console-attention");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const cid = await fakeCid("console-active-pagination");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const cid = await fakeCid("console-diagnostic-cursor");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
      const cid = await fakeCid("console-observation-defaults");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cid,
        currentBuiltinConsoleCid: cid,
        generation: "gen-1",
      })!;
      const { ports, nowRef } = makeMockHost({ stateDir: root });
      const diskPorts: SystemConsolePorts = {
        stateDir: root,
        generation: ports.generation,
        now: () => nowRef.value,
        isRunActive: ports.isRunActive,
        currentBuiltinConsoleCid: ports.currentBuiltinConsoleCid,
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
      const request = { sessionId: "sess-1", action: "save" };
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
      const cid = await fakeCid("console-close-evidence");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cid,
        currentBuiltinConsoleCid: cid,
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
          saveRequested: false,
          savedConfirmed: false,
          processExited: false,
          outputCid: null,
          candidateOutputCid: null,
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
        savedConfirmed: false,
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
    const cid = await fakeCid("console-partial-observation");
    const grant = createConsoleGrant({
      runId: "run-console-1",
      appCid: cid,
      currentBuiltinConsoleCid: cid,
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
    const withNewRevision = sampleSession({ revision: 3 });
    expect(computeControlVersion(base)).toBe(
      computeControlVersion(withDifferentViewport),
    );
    expect(computeControlVersion(base)).not.toBe(
      computeControlVersion(withNewRevision),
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

  it("resolves reserved built-in app URIs exclusively and throws when missing", async () => {
    const cid = await fakeCid("console-app");
    const resolved = resolveReservedBuiltinApp("builtin://console", {
      appCids: new Map([["console", cid]]),
      reservedAppNames: new Set(["console"]),
    });
    expect(resolved).toBe(cid);
    expect(() =>
      resolveReservedBuiltinApp("builtin:app.system-console", {
        appCids: new Map([["console", cid]]),
        reservedAppNames: new Set(["console"]),
      }),
    ).toThrow(/Invalid builtin URI/i);
    expect(
      resolveReservedBuiltinApp("ipab://remote/console", {
        appCids: new Map([["console", cid]]),
        reservedAppNames: new Set(["console"]),
      }),
    ).toBeNull();
    expect(() =>
      resolveReservedBuiltinApp("builtin://console", {
        appCids: new Map(),
        reservedAppNames: new Set(["console"]),
      }),
    ).toThrow(/missing or corrupted/i);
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
          currentBuiltinConsoleCid: cCid,
          generation: "gen-1",
        }),
      ).toBeNull();
      expect(
        createConsoleGrant({
          runId: "r2",
          appCid: oldCid,
          currentBuiltinConsoleCid: cCid,
          generation: "gen-1",
        }),
      ).toBeNull();

      const fullGrant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const observeOnlyGrant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
        generation: "gen-1",
        permissions: ["observe"],
      })!;

      const { host, activeRunIds } = makeMockHost();
      const signal = new AbortController().signal;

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
          { sessionId: "sess-1", action: "save" },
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
        currentBuiltinConsoleCid: cCid,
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
        currentBuiltinConsoleCid: cCid,
        generation: "gen-1",
      })!;
      const grantB = createConsoleGrant({
        runId: "run-console-2",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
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
        { sessionId: "sess-1", action: "save" },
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

      // Revision change after preview invalidates commit
      const preview2 = await host.closePreview(
        grantA,
        { sessionId: "sess-1", action: "save" },
        signal,
      );
      (session as { revision: number }).revision = 9;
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
        { sessionId: "sess-1", action: "save" },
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
      expect(op.savedConfirmed).toBe(true);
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

      // Self-close returns closing operationId immediately without deadlocking
      const selfPreview = await host.closePreview(
        grantA,
        { sessionId: "sess-self", action: "close" },
        signal,
      );
      expect(selfPreview.target.isSelf).toBe(true);
      const selfOp = await host.closeCommit(
        grantA,
        {
          ticket: selfPreview.ticket,
          expectedControlVersion: selfPreview.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(selfOp.status).toBe("closing");

      // Ticket capacity per caller capped at 16
      for (let i = 0; i < CONSOLE_MAX_TICKETS_PER_CALLER; i++) {
        await host.closePreview(
          grantB,
          { sessionId: "sess-1", action: "save" },
          signal,
        );
      }
      await expect(
        host.closePreview(
          grantB,
          { sessionId: "sess-1", action: "save" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_LIMIT_EXCEEDED" });
    });

    it("layers connection health without passive network access and probes hubs read-only on refresh (TC-07)", async () => {
      const cCid = await fakeCid("console-current");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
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

        // CLI close without unregister returns uncertain (never fabricates finished)
        const closeRes = await registry.closeSessionVerified({
          sessionId: summary.sessionId,
          action: "save",
          waitTimeoutMs: 120,
        });
        expect(closeRes.status).toBe("uncertain");
        expect(closeRes.savedConfirmed).toBe(false);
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
          action: "save",
        });
        expect(alreadyDone.status).toBe("completed");
        expect(alreadyDone.savedConfirmed).toBe(true);
        expect(alreadyDone.outputCid).toBe("cid-saved-cli");

        // Read-only exec session rejects save action
        const execSum = await registry.registerCliSession({
          mode: "exec",
          runId: "run-exec-ro",
          appCid: "cid-ro",
          readOnly: true,
        });
        const saveRo = await registry.closeSessionVerified({
          sessionId: execSum.sessionId,
          action: "save",
        });
        expect(saveRo.status).toBe("failed");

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
        currentBuiltinConsoleCid: cCid,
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
        const selfSess = sampleSession({
          sessionId: "sess-self",
          mode: "exec",
          readOnly: true,
          runId: "run-console-1",
        });
        const grant1 = createConsoleGrant({
          runId: "run-console-1",
          appCid: cCid,
          currentBuiltinConsoleCid: cCid,
          generation: "gen-1",
        })!;
        const { host: host1 } = makeMockHost(
          {
            stateDir: dir,
            generation: "gen-1",
            persistOperations: true,
            closeSessionVerified: () => new Promise(() => {}),
          },
          { sessions: [selfSess] },
        );
        const preview = await host1.closePreview(
          grant1,
          { sessionId: "sess-self", action: "close" },
          signal,
        );
        const op = await host1.closeCommit(
          grant1,
          {
            ticket: preview.ticket,
            expectedControlVersion: preview.controlVersion,
            confirmed: true,
          },
          signal,
        );
        expect(op.status).toBe("closing");

        // Simulate Daemon restart with new generation gen-2
        const grant2 = createConsoleGrant({
          runId: "run-console-2",
          appCid: cCid,
          currentBuiltinConsoleCid: cCid,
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
      const cCid = await fakeCid("console-runs-conn");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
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
      const cCid = await fakeCid("console-refresh-logs");
      const grant = createConsoleGrant({
        runId: "run-console-1",
        appCid: cCid,
        currentBuiltinConsoleCid: cCid,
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
        const sfPrev = await selfFailHost.closePreview(
          grant,
          { sessionId: "sess-self-fail", action: "close" },
          signal,
        );
        const sfOp = await selfFailHost.closeCommit(
          grant,
          {
            ticket: sfPrev.ticket,
            expectedControlVersion: sfPrev.controlVersion,
            confirmed: true,
          },
          signal,
        );
        await new Promise((r) => setTimeout(r, 30));
        const sfStatus = (await selfFailHost.query(
          grant,
          { kind: "closeStatus", operationId: sfOp.operationId },
          signal,
        )) as { operation: { status: string; error: string } };
        expect(sfStatus.operation.status).toBe("failed");
        expect(sfStatus.operation.error).toContain("self-boom");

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
    it("loads packaged built-in app.console.car with reserved name and builtin://console URI (TC-13 & TC-19)", async () => {
      const builtins = await builtinContent();
      const cid = builtins.appCids.get("console");
      expect(cid).toBeTruthy();
      expect(builtins.reservedAppNames.has("console")).toBe(true);
      expect(resolveReservedBuiltinApp("builtin://console", builtins)).toBe(
        cid,
      );
      const entry = builtins.apps.find((a) => a.uri === "builtin://console");
      expect(entry?.reserved).toBe(true);
      expect(entry?.cid).toBe(cid);
      expect(builtins.blocks.has(cid!)).toBe(true);
    });

    it("persists bounded SQLite diagnostics journal with 200-entry cap and pagination (TC-18)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-journal-"));
      try {
        for (let i = 0; i < DIAGNOSTICS_MAX_ENTRIES + 5; i++) {
          const ts = new Date(
            Date.parse("2026-12-08T00:00:00.000Z") + i * 1000,
          ).toISOString();
          recordDiagnosticEvent(dir, {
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
          });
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
          await service.sessionRegistry.init();
          const started = await service.sessionRegistry.execSession({
            app: "builtin://console",
            openBrowser: false,
          });
          expect(started.session.appCid).toBe(
            service.builtins.appCids.get("console"),
          );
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
      const cCid = await fakeCid("console-app-branches");
      const { host } = makeMockHost(
        {
          currentBuiltinConsoleCid: () => cCid,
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
        currentBuiltinConsoleCid: cCid,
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
          currentBuiltinConsoleCid: null,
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
        { sessionId: "sess-reason", action: "save" },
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
        currentBuiltinConsoleCid: cCid,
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
        currentBuiltinConsoleCid: cCid,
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
        currentBuiltinConsoleCid: cCid,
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
          currentBuiltinConsoleCid: cCid,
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
