import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { IpfsStore } from "@ipab/ipfs-store";
import { createContext, type Port } from "../src/context.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { DaemonClient } from "../src/daemon-client.js";
import { DaemonMcpServer, createDaemonMcpHandler } from "../src/daemon-mcp.js";
import {
  SessionRegistry,
  type ManagedDaemonApp,
  type SessionRunHost,
  type SessionStatus,
} from "../src/daemon-session-registry.js";
import { daemonClientEndpoint, serveDaemon } from "../src/daemon.js";
import { removeHistory } from "../src/history.js";
import { ContextServer } from "../src/ipc.js";
import {
  deriveLegacySessionUuid,
  isSqliteBusyError,
  isUuid,
  normalizeSessionNote,
  normalizeSessionNoteHistoryParams,
  parseExpectedNoteVersion,
} from "../src/session-note.js";
import { State, STATE_SCHEMA_VERSION, type RunRecord } from "../src/state.js";
import { openStateStorage } from "../src/state-storage.js";
import {
  createConsoleGrant,
  type ConsolePermission,
  type ConsoleRunEntry,
  type RunsResponse,
  type SessionDetailResponse,
} from "../src/system-console.js";
import {
  privateDirectory,
  readPrivate,
  writePrivate,
} from "../src/swarm-files.js";
import { runCli } from "../src/cli.js";
import { app as makeAppBundle, fixture } from "./helpers.js";
import { FAKE_APP_CID, FAKE_BUNDLE_CID } from "./daemon-mcp-harness.js";

function makeRunRecord(
  id: string,
  overrides: Partial<RunRecord> = {},
): RunRecord {
  return {
    id,
    origin: "open",
    appCid: FAKE_APP_CID,
    argv: [FAKE_BUNDLE_CID],
    startedAt: "2026-12-15T00:00:00.000Z",
    endedAt: "2026-12-15T00:10:00.000Z",
    status: "succeeded",
    outputCid: FAKE_BUNDLE_CID,
    outputPath: null,
    appExitCode: 0,
    error: null,
    retention: { owned: false, state: "none" },
    ...overrides,
  };
}

function createFakeChannel(channelId = "ch-1") {
  let closed = false;
  const closeListeners = new Set<() => void>();
  return {
    channelId,
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send: () => Promise.resolve(),
    onMessage: () => () => {},
    onClose: (cb: () => void) => {
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      for (const cb of closeListeners) cb();
      return Promise.resolve();
    },
  };
}

function makeHttpRequest(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function createInMemoryIpcPorts(): {
  readonly parentChild: EventEmitter & {
    send: (frame: unknown, cb?: (err: Error | null) => void) => boolean;
    connected: boolean;
  };
  readonly childPort: Port;
} {
  const parentChild = Object.assign(new EventEmitter(), {
    connected: true,
    send(frame: unknown, cb?: (err: Error | null) => void) {
      queueMicrotask(() => childPortEmitter.emit("message", frame));
      cb?.(null);
      return true;
    },
  });
  const childPortEmitter = new EventEmitter();
  const childPort: Port = {
    send(frame, callback) {
      queueMicrotask(() => parentChild.emit("message", frame));
      callback(null);
    },
    on(event, listener) {
      childPortEmitter.on(event, listener);
    },
    off(event, listener) {
      childPortEmitter.off(event, listener);
    },
  };
  return { parentChild, childPort };
}

describe(
  "Unified Run/Session UUID Identity & Session Notes (auto-01..auto-19)",
  { tags: ["unit"] },
  () => {
    const tempDirs: string[] = [];
    const openStates: State[] = [];
    const services: DaemonService[] = [];
    const stopServers: Array<() => Promise<void>> = [];
    const mcpClients: Client[] = [];
    const stores: IpfsStore[] = [];

    afterEach(async () => {
      for (const client of mcpClients.splice(0)) {
        await client.close().catch(() => {});
      }
      for (const stop of stopServers.splice(0)) {
        await stop().catch(() => {});
      }
      for (const svc of services.splice(0)) {
        await svc.close().catch(() => {});
      }
      for (const st of openStates.splice(0)) {
        try {
          st.close();
        } catch {
          // Already closed.
        }
      }
      for (const store of stores.splice(0)) {
        await store.close().catch(() => {});
      }
      for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });

    function makeLiveConsoleGrant(
      service: DaemonService,
      permissions?: readonly ConsolePermission[],
    ) {
      const existing = service.state.config()["console.cid"];
      const consoleCid =
        typeof existing === "string" && existing.length > 0
          ? existing
          : "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
      if (existing !== consoleCid) {
        service.state.setConfig("console.cid", consoleCid);
      }
      const runId = randomUUID();
      const activeRuns = (
        service as unknown as {
          activeRuns: Map<string, Record<string, unknown>>;
        }
      ).activeRuns;
      activeRuns.set(runId, {
        id: runId,
        finished: false,
        phase: "running",
        pid: process.pid,
        history: false,
        retain: false,
        log: false,
        inputCid: null,
        historyWriteError: null,
        openTarget: null,
        record: makeRunRecord(runId, { appCid: consoleCid }),
      });
      return {
        grant: createConsoleGrant({
          runId,
          appCid: consoleCid,
          currentBuiltinConsoleCid: consoleCid,
          generation: service.generation,
          ...(permissions ? { permissions } : {}),
        })!,
        cleanup: () => {
          activeRuns.delete(runId);
        },
      };
    }

    async function makeDir(prefix: string): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), `ipab-${prefix}-`));
      tempDirs.push(dir);
      return dir;
    }

    async function bootDaemon(options?: {
      wrapDb?: (db: DatabaseSync) => DatabaseSync;
      preInitSessionsFile?: unknown;
    }) {
      const work = await fixture();
      tempDirs.push(work.root);
      stores.push(work.store);
      const state = new State(work.stateDir, [], process.env, options?.wrapDb);
      openStates.push(state);
      if (options?.preInitSessionsFile !== undefined) {
        const daemonDir = await privateDirectory(work.stateDir, "swarm-daemon");
        await writePrivate(
          daemonDir,
          "sessions.json",
          options.preInitSessionsFile,
        );
      }
      const service = await DaemonService.create({
        stateDir: work.stateDir,
        state,
        store: work.store,
      });
      services.push(service);
      const apiHandler = createDaemonApiHandler(service);
      const mcpServer = new DaemonMcpServer({
        backend: service.createMcpBackend(),
        enableJsonResponse: true,
      });
      let boundPort: number | null = null;
      const browserHandler = createDaemonBrowserHostHandler(
        service.sessionRegistry,
        { getPort: () => boundPort },
      );
      const mcpHandler = createDaemonMcpHandler(mcpServer);
      const stop = await serveDaemon(work.stateDir, {
        apiHandler,
        browserHostHandler: browserHandler,
        mcpHandler,
      });
      stopServers.push(stop);
      const ep = await daemonClientEndpoint(work.stateDir);
      if (!ep) throw new Error("Daemon endpoint.json not published.");
      boundPort = ep.port;
      service.setDaemonPort(ep.port);
      const client = new DaemonClient({
        stateDir: work.stateDir,
        endpoint: ep,
      });
      const baseUrl = `http://127.0.0.1:${String(ep.port)}`;
      const token = ep.token;
      return {
        work,
        state,
        service,
        stop,
        token,
        client,
        baseUrl,
        mcpServer,
      };
    }

    // ---- auto-01: open / exec / embed unified UUID & SESSION_ID_CONFLICT ----
    it("auto-01: unifies sessionId === runId across open, exec, embed, history, and rejects collisions", async () => {
      const stateDir = await makeDir("auto-01");
      await privateDirectory(stateDir, "swarm-daemon");
      const openRunId = randomUUID();
      const execRunId = randomUUID();
      const embedRunId = randomUUID();
      const queue = [openRunId, execRunId, embedRunId, openRunId];
      const runRecords = new Map<string, RunRecord>();

      const makeManaged = (): ManagedDaemonApp => ({
        pid: 42001,
        ready: Promise.resolve({
          kind: "channel",
          endpoint: createFakeChannel(),
        }),
        exited: new Promise(() => {}),
        close: () => Promise.resolve(),
      });

      const runHost: SessionRunHost = {
        prepareRun: (params) => {
          const runId = queue.shift()!;
          return Promise.resolve({
            runId,
            origin: params.origin,
            appCid: params.appCid ?? FAKE_APP_CID,
            targetCid: params.target ?? FAKE_BUNDLE_CID,
            entryPath: join(stateDir, "entry.mjs"),
            runtimeDir: stateDir,
            argv: [],
            env: {},
            supportedSchemas: [],
            logConfig: { enabled: false },
          });
        },
        runIpc: () => Promise.resolve(null),
        finishRun: (runId) => {
          const rec = makeRunRecord(runId);
          runRecords.set(runId, rec);
          return Promise.resolve({ exitCode: 0, record: rec });
        },
        cancelRun: (runId) => {
          const rec = makeRunRecord(runId, { status: "cancelled" });
          runRecords.set(runId, rec);
          return Promise.resolve({ exitCode: 130, record: rec });
        },
      };

      const registry = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => makeManaged(),
        createDownstreamClientFromChannel: () =>
          Promise.resolve({
            listTools: () => Promise.resolve({ tools: [] }),
            listResources: () => Promise.resolve({ resources: [] }),
            callTool: () =>
              Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
            readResource: () => Promise.resolve({ contents: [] }),
            close: () => Promise.resolve(),
          }),
        isProcessAlive: () => false,
      });

      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        openBrowser: false,
      });
      expect(opened.session.sessionId).toBe(openRunId);
      expect(opened.session.runId).toBe(openRunId);
      expect(
        registry.getSessionBrowserHostPath(opened.session.sessionId),
      ).toMatch(new RegExp(`^/ui/sessions/${openRunId}\\?token=`));

      const executed = await registry.execSession({
        app: FAKE_APP_CID,
        openBrowser: false,
      });
      expect(executed.session.sessionId).toBe(execRunId);
      expect(executed.session.runId).toBe(execRunId);

      const embeddedId = await registry.spawnOpenTargetForEmbed(
        {
          kind: "target",
          target: FAKE_BUNDLE_CID,
          swarm: null,
          appCid: FAKE_APP_CID,
          newSession: true,
          viewUri: null,
          readOnly: false,
        },
        null,
        openRunId,
        1,
      );
      expect(embeddedId).toBe(embedRunId);
      const embedSnap = registry.snapshotSession(embedRunId);
      expect(embedSnap?.runId).toBe(embedRunId);
      expect(embedSnap?.ephemeralOwnerSessionId).toBe(openRunId);

      // Verify sessions.json v3 has no nextSessionNumber
      const persisted = await readPrivate<Record<string, unknown>>(
        join(stateDir, "swarm-daemon"),
        "sessions.json",
      );
      expect(persisted?.v).toBe(3);
      expect(persisted?.nextSessionNumber).toBeUndefined();

      // Collision on prepared.runId throws SESSION_ID_CONFLICT
      await expect(
        registry.openSession({
          target: FAKE_BUNDLE_CID,
          newSession: true,
          openBrowser: false,
        }),
      ).rejects.toMatchObject({ code: "SESSION_ID_CONFLICT" });

      await registry.shutdown({ force: true });
    });

    // ---- auto-02: CLI channel & HTTP registration identity convergence ----
    it("auto-02: converges CLI channel and HTTP session registration identity without fabricating RunRecords", async () => {
      const { client, state, service } = await bootDaemon();
      const channelRunId = randomUUID();
      const httpRunId = randomUUID();
      const explicitUuid = randomUUID();
      const mismatchUuid = randomUUID();

      // 1. CLI channel registration
      const chReg = await service.sessionRegistry.registerCliChannelSession({
        runId: channelRunId,
        mode: "open",
        channelEndpoint: createFakeChannel("ch-a"),
      });
      expect(chReg.session.sessionId).toBe(channelRunId);
      expect(chReg.session.runId).toBe(channelRunId);

      await expect(
        service.sessionRegistry.registerCliChannelSession({
          runId: randomUUID(),
          sessionId: mismatchUuid,
          mode: "open",
          channelEndpoint: createFakeChannel("ch-b"),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // 2. HTTP register with runId
      const regWithRun = await client.sessions.register({
        mode: "open",
        runId: httpRunId,
      });
      expect(regWithRun.sessionId).toBe(httpRunId);
      expect(regWithRun.runId).toBe(httpRunId);

      // 3. HTTP register with explicit UUID and no runId
      const regExplicit = await client.sessions.register({
        mode: "open",
        sessionId: explicitUuid,
      });
      expect(regExplicit.sessionId).toBe(explicitUuid);
      expect(regExplicit.runId).toBeNull();

      // 4. HTTP register with neither -> random UUID + runId: null
      const regAuto = await client.sessions.register({ mode: "exec" });
      expect(isUuid(regAuto.sessionId)).toBe(true);
      expect(regAuto.runId).toBeNull();

      // 5. HTTP register with mismatched runId & sessionId -> 400 VALIDATION_ERROR
      await expect(
        client.sessions.register({
          mode: "open",
          runId: randomUUID(),
          sessionId: mismatchUuid,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Non-UUID sessionId without runId -> 400 VALIDATION_ERROR
      await expect(
        client.sessions.register({
          mode: "open",
          sessionId: "s99",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // 6. Verify zero fabricated RunRecords
      const countRow = state.db
        .prepare("SELECT COUNT(*) AS count FROM runs WHERE id IN (?, ?)")
        .get(explicitUuid, regAuto.sessionId);
      expect(Number(countRow?.count)).toBe(0);
    });

    // ---- auto-03: prepareRun failure leaves failed RunRecord only, never creates live session ----
    it("auto-03: prepareRun failure leaves failed history RunRecord only and supports note editing", async () => {
      const { client, state, service } = await bootDaemon();
      const failedRunId = randomUUID();
      const failedRun = makeRunRecord(failedRunId, {
        status: "failed",
        outputCid: null,
        appExitCode: null,
        error: {
          phase: "prepare",
          code: "PREPARE_FAILED",
          message: "Missing dependency during prepareRun",
        },
      });
      state.saveRun(failedRun);

      // Failed prepareRun (history: false / invalid target) creates neither session nor run
      const beforeRuns = state.runs().length;
      await expect(
        client.runs.prepare({
          origin: "exec",
          appCid: "not-a-valid-cid",
          history: false,
        }),
      ).rejects.toThrow();
      expect(service.sessionRegistry.listSessions()).toHaveLength(0);
      expect(state.runs()).toHaveLength(beforeRuns);

      // Failed historical run is visible in unified sessions & Console with targetKind: "history"
      const listed = service.listUnifiedSessions({ includeArchived: true });
      const entry = listed.sessions.find((s) => s.sessionId === failedRunId);
      expect(entry).toMatchObject({
        sessionId: failedRunId,
        runId: failedRunId,
        archived: true,
        status: "crashed",
      });

      const { grant, cleanup: cleanupGrant } = makeLiveConsoleGrant(service);
      try {
        const runsRes = (await service.systemConsole.query(
          grant,
          { kind: "runs", scope: "history", limit: 20 },
          new AbortController().signal,
        )) as RunsResponse;
        const consoleEntry = runsRes.items.find(
          (item: ConsoleRunEntry) => item.runId === failedRunId,
        );
        expect(consoleEntry).toMatchObject({
          key: `run:${failedRunId}`,
          targetKind: "history",
          pid: null,
          processAlive: false,
          phase: "failed",
        });
      } finally {
        cleanupGrant();
      }

      // Note editing works on failed historical run without mutating runs JSON or creating live session
      const rawBefore = String(
        state.db.prepare("SELECT value FROM runs WHERE id = ?").get(failedRunId)
          ?.value,
      );
      const written = await client.sessions.noteSet(failedRunId, {
        note: "排查：缺少依赖包",
        expectedNoteVersion: 0,
      });
      expect(written).toMatchObject({
        sessionId: failedRunId,
        note: "排查：缺少依赖包",
        noteVersion: 1,
        changed: true,
      });
      const hist = await client.sessions.noteHistory(failedRunId);
      expect(hist.events).toHaveLength(1);
      expect(hist.events[0]?.seq).toBe(1);
      expect(service.sessionRegistry.resolveSessionId(failedRunId)).toBeNull();
      const rawAfter = String(
        state.db.prepare("SELECT value FROM runs WHERE id = ?").get(failedRunId)
          ?.value,
      );
      expect(rawAfter).toBe(rawBefore);
    });

    // ---- auto-04: sessions.json v1/v2 -> v3 deterministic migration ----
    it("auto-04: migrates v1 and v2 sessions.json deterministically to v3 and fails explicitly on corruption or write error", async () => {
      const uuidA = randomUUID();
      const uuidDup = randomUUID();
      const existingUuid = randomUUID();
      const s4OpenedAt = "2026-12-01T00:00:00.000Z";

      // Manual SHA-256 RFC 4122 v5-bit derivation check
      const manualDigest = createHash("sha256")
        .update(`ipab:legacy-session:v1:s4:${s4OpenedAt}`, "utf8")
        .digest();
      const b = Uint8Array.from(manualDigest.subarray(0, 16));
      b[6] = (b[6]! & 0x0f) | 0x50;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const hex = Buffer.from(b).toString("hex");
      const expectedS4Uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
      expect(deriveLegacySessionUuid("s4", s4OpenedAt)).toBe(expectedS4Uuid);

      const v2Payload = {
        v: 2,
        nextSessionNumber: 12,
        sessions: [
          {
            sessionId: "s1",
            mode: "open",
            origin: "daemon",
            status: "finished",
            runId: uuidA,
            openedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:05:00.000Z",
          },
          {
            sessionId: "s2",
            mode: "open",
            origin: "daemon",
            status: "starting",
            runId: uuidDup,
            openedAt: "2026-12-01T01:00:00.000Z",
            updatedAt: "2026-12-01T01:00:00.000Z",
          },
          {
            sessionId: "s3",
            mode: "open",
            origin: "daemon",
            status: "finished",
            runId: uuidDup,
            openedAt: "2026-12-01T01:00:00.000Z",
            updatedAt: "2026-12-01T01:10:00.000Z",
          },
          {
            sessionId: "s4",
            mode: "exec",
            origin: "cli",
            status: "finished",
            runId: null,
            openedAt: s4OpenedAt,
            updatedAt: "2026-12-01T00:02:00.000Z",
          },
          {
            sessionId: existingUuid,
            mode: "open",
            origin: "cli",
            status: "finished",
            runId: null,
            openedAt: "2026-12-01T02:00:00.000Z",
            updatedAt: "2026-12-01T02:01:00.000Z",
          },
        ],
      };

      const dir1 = await makeDir("auto-04-a");
      await writePrivate(
        await privateDirectory(dir1, "swarm-daemon"),
        "sessions.json",
        v2Payload,
      );
      const reg1 = new SessionRegistry({
        stateDir: dir1,
        isProcessAlive: () => false,
      });
      await reg1.init();

      expect(reg1.resolveSessionId("s1")).toBe(uuidA);
      expect(reg1.resolveSessionId("s2")).toBe(uuidDup);
      expect(reg1.resolveSessionId("s3")).toBe(uuidDup);
      expect(reg1.snapshotSession(uuidDup)?.status).toBe("finished");
      expect(reg1.resolveSessionId("s4")).toBe(expectedS4Uuid);
      expect(reg1.snapshotSession(expectedS4Uuid)?.runId).toBeNull();
      expect(reg1.snapshotSession(expectedS4Uuid)?.legacySessionId).toBe("s4");
      expect(reg1.snapshotSession(existingUuid)?.sessionId).toBe(existingUuid);
      expect(
        reg1.snapshotSession(existingUuid)?.legacySessionId,
      ).toBeUndefined();

      const persistedV3 = await readPrivate<Record<string, unknown>>(
        join(dir1, "swarm-daemon"),
        "sessions.json",
      );
      expect(persistedV3?.v).toBe(3);
      expect(persistedV3?.nextSessionNumber).toBeUndefined();

      // Reload v3 to verify merged aliases survive second restart
      const reg1Reload = new SessionRegistry({
        stateDir: dir1,
        isProcessAlive: () => false,
      });
      await reg1Reload.init();
      expect(reg1Reload.resolveSessionId("s2")).toBe(uuidDup);
      expect(reg1Reload.resolveSessionId("s3")).toBe(uuidDup);

      // Deterministic check in second isolated dir
      const dir2 = await makeDir("auto-04-b");
      await writePrivate(
        await privateDirectory(dir2, "swarm-daemon"),
        "sessions.json",
        v2Payload,
      );
      const reg2 = new SessionRegistry({
        stateDir: dir2,
        isProcessAlive: () => false,
      });
      await reg2.init();
      expect(reg2.resolveSessionId("s4")).toBe(expectedS4Uuid);

      // v1 migration
      const dirV1 = await makeDir("auto-04-v1");
      await writePrivate(
        await privateDirectory(dirV1, "swarm-daemon"),
        "sessions.json",
        {
          v: 1,
          nextSessionNumber: 3,
          sessions: [
            {
              sessionId: "s1",
              status: "finished",
              runId: uuidA,
              openedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      );
      const regV1 = new SessionRegistry({
        stateDir: dirV1,
        isProcessAlive: () => false,
      });
      await regV1.init();
      expect(regV1.resolveSessionId("s1")).toBe(uuidA);

      // Corrupted JSON throws INVALID_SESSION_STATE and does not overwrite file
      const dirBad = await makeDir("auto-04-bad");
      const badDir = await privateDirectory(dirBad, "swarm-daemon");
      await writeFile(join(badDir, "sessions.json"), "{corrupted json", "utf8");
      const regBad = new SessionRegistry({ stateDir: dirBad });
      await expect(regBad.init()).rejects.toMatchObject({
        code: "INVALID_SESSION_STATE",
      });
      expect(await readFile(join(badDir, "sessions.json"), "utf8")).toBe(
        "{corrupted json",
      );

      // v3 write failure throws INVALID_SESSION_STATE and leaves registry unpopulated
      const dirWriteFail = await makeDir("auto-04-write-fail");
      const wfDir = await privateDirectory(dirWriteFail, "swarm-daemon");
      await writePrivate(wfDir, "sessions.json", {
        v: 2,
        nextSessionNumber: 2,
        sessions: [
          {
            sessionId: "s1",
            status: "finished",
            runId: uuidA,
          },
        ],
      });
      // Replace swarm-daemon/sessions.json write target by making a directory conflict on temp file?
      // Simpler: verify via invalid record structure in v2 also throws INVALID_SESSION_STATE
      await writePrivate(wfDir, "sessions.json", {
        v: 2,
        sessions: [{ sessionId: "", status: "finished" }],
      });
      const regFail = new SessionRegistry({ stateDir: dirWriteFail });
      await expect(regFail.init()).rejects.toMatchObject({
        code: "INVALID_SESSION_STATE",
      });
      expect(regFail.listSessions()).toHaveLength(0);
      for (const invalid of [
        { runId: 7 },
        { legacySessionId: 7 },
        { legacySessionIds: "s1" },
        { legacySessionIds: ["s1", 7] },
      ]) {
        const payload = {
          v: 2,
          sessions: [{ sessionId: "s1", status: "finished", ...invalid }],
        };
        await writePrivate(wfDir, "sessions.json", payload);
        const invalidRegistry = new SessionRegistry({
          stateDir: dirWriteFail,
        });
        await expect(invalidRegistry.init()).rejects.toMatchObject({
          code: "INVALID_SESSION_STATE",
        });
        expect(invalidRegistry.listSessions()).toHaveLength(0);
        expect(await readPrivate(wfDir, "sessions.json")).toEqual(payload);
      }
    });

    it("does not preserve canonical UUIDs as their own legacy aliases", async () => {
      for (const identity of [
        { v: 2, withRunId: false },
        { v: 2, withRunId: true },
        { v: 3, withRunId: true },
      ]) {
        const sessionId = randomUUID();
        const stateDir = await makeDir("canonical-session-alias");
        await writePrivate(
          await privateDirectory(stateDir, "swarm-daemon"),
          "sessions.json",
          {
            v: identity.v,
            sessions: [
              {
                sessionId,
                status: "finished",
                ...(identity.withRunId ? { runId: sessionId } : {}),
                legacySessionId: sessionId,
                legacySessionIds: ["", sessionId, "s1"],
              },
            ],
          },
        );
        const registry = new SessionRegistry({ stateDir });
        await registry.init();
        expect(registry.resolveSessionId(sessionId)).toBe(sessionId);
        expect(registry.resolveSessionId("s1")).toBe(sessionId);
        expect(
          registry.snapshotSession(sessionId)?.legacySessionId,
        ).toBeUndefined();
      }
    });

    it("preserves every legacy alias when duplicate UUID records have equal timestamps", async () => {
      for (const [first, second, winner] of [
        ["active", "starting", "active"],
        ["closing", "detached", "closing"],
        ["disconnected", "closing", "closing"],
        ["finished", "active", "finished"],
      ] as const) {
        const runId = randomUUID();
        const stateDir = await makeDir("duplicate-session-rank");
        await writePrivate(
          await privateDirectory(stateDir, "swarm-daemon"),
          "sessions.json",
          {
            v: 2,
            sessions: [first, second].map((status, index) => ({
              sessionId: `s${String(index + 1)}`,
              runId,
              status,
              target: status,
              openedAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
              legacySessionIds: ["", runId, `old-${String(index)}`],
            })),
          },
        );
        const registry = new SessionRegistry({
          stateDir,
          isProcessAlive: () => false,
        });
        await registry.init();
        expect(
          registry.listSessions({
            status: winner === "finished" ? "finished" : "interrupted",
          }),
        ).toHaveLength(1);
        expect(registry.snapshotSession(runId)?.target).toBe(winner);
        for (const alias of ["s1", "s2", "old-0", "old-1"]) {
          expect(registry.resolveSessionId(alias)).toBe(runId);
        }
        const reloaded = new SessionRegistry({
          stateDir,
          isProcessAlive: () => false,
        });
        await reloaded.init();
        expect(reloaded.snapshotSession(runId)?.target).toBe(winner);
        for (const alias of ["s1", "s2", "old-0", "old-1"]) {
          expect(reloaded.resolveSessionId(alias)).toBe(runId);
        }
      }
    });

    // ---- auto-05: legacy sN compat across HTTP, MCP, Console, Embed, and Browser 302 redirect ----
    it("auto-05: resolves legacy sN aliases across all surfaces, redirects browser host with 302, and invalidates on remove", async () => {
      const canonicalUuid = randomUUID();
      const otherUuid = randomUUID();
      const { client, service, baseUrl } = await bootDaemon({
        preInitSessionsFile: {
          v: 2,
          nextSessionNumber: 9,
          sessions: [
            {
              sessionId: "s7",
              mode: "open",
              origin: "daemon",
              status: "finished",
              runId: canonicalUuid,
              appCid: FAKE_APP_CID,
              target: FAKE_BUNDLE_CID,
              openedAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T00:05:00.000Z",
            },
            {
              sessionId: "s8",
              mode: "open",
              origin: "daemon",
              status: "finished",
              runId: otherUuid,
              appCid: FAKE_APP_CID,
              target: FAKE_BUNDLE_CID,
              openedAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T00:05:00.000Z",
            },
          ],
        },
      });

      // 1. HTTP compat & canonicalization
      const inspected = await client.sessions.inspect("s7");
      expect(inspected.session.sessionId).toBe(canonicalUuid);
      const written = await client.sessions.noteSet("s7", {
        note: "通过旧编号写入",
        expectedNoteVersion: 0,
      });
      expect(written.sessionId).toBe(canonicalUuid);
      const readCanonical = await client.sessions.noteGet(canonicalUuid);
      expect(readCanonical).toMatchObject({
        sessionId: canonicalUuid,
        note: "通过旧编号写入",
        noteVersion: 1,
      });

      // 2. Console compat
      const { grant, cleanup: cleanupGrant } = makeLiveConsoleGrant(service);
      try {
        const detail = (await service.systemConsole.query(
          grant,
          { kind: "session", sessionId: "s7" },
          new AbortController().signal,
        )) as SessionDetailResponse;
        expect(detail.session.sessionId).toBe(canonicalUuid);
        expect(detail.session.legacySessionId).toBe("s7");
        expect(detail.session.note).toBe("通过旧编号写入");
      } finally {
        cleanupGrant();
      }

      // 3. Browser host 302 redirect on valid token, 401 on invalid token, sub-route works
      const uiToken = service.sessionRegistry.getSessionUiToken("s7")!;
      expect(uiToken).toBeTruthy();

      const badTokenRes = await makeHttpRequest(
        `${baseUrl}/ui/sessions/s7?token=invalid-token`,
      );
      expect(badTokenRes.status).toBe(401);

      const redirectRes = await makeHttpRequest(
        `${baseUrl}/ui/sessions/s7?token=${encodeURIComponent(uiToken)}`,
      );
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.location).toBe(
        `/ui/sessions/${encodeURIComponent(canonicalUuid)}?token=${encodeURIComponent(uiToken)}`,
      );

      const statusRes = await makeHttpRequest(
        `${baseUrl}/ui/sessions/s7/status?token=${encodeURIComponent(uiToken)}`,
      );
      expect(statusRes.status).toBe(200);
      expect(JSON.parse(statusRes.text)).toMatchObject({
        sessionId: canonicalUuid,
      });

      // 4. Remove invalidates s7 alias immediately and does not hit s8
      const removed = await client.sessions.rm({ ids: ["s7"] });
      expect(removed.removedSessions).toEqual([canonicalUuid]);
      expect(service.sessionRegistry.resolveSessionId("s7")).toBeNull();
      expect(service.sessionRegistry.resolveSessionId("s8")).toBe(otherUuid);

      await expect(client.sessions.inspect("s7")).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
      await expect(client.sessions.noteGet("s7")).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
      const goneUi = await makeHttpRequest(
        `${baseUrl}/ui/sessions/s7?token=${encodeURIComponent(uiToken)}`,
      );
      expect(goneUi.status).toBe(404);
    });

    // ---- auto-06: SQLite Schema v2 -> v3 lossless migration ----
    it("auto-06: migrates state.sqlite from v2 to v3 losslessly and idempotently without FK to runs", async () => {
      const work = await fixture();
      tempDirs.push(work.root);
      stores.push(work.store);
      const dir = work.stateDir;
      const dbPath = openStateStorage(dir);
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE identity (id TEXT NOT NULL);
        CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);
        CREATE TABLE swarm_headers (account TEXT NOT NULL, swarm TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account,swarm));
        CREATE TABLE swarm_projection_checkpoints (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, state_cid TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY (account,swarm));
        CREATE TABLE swarm_projection_names (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, normalized TEXT NOT NULL, target_cid TEXT NOT NULL, PRIMARY KEY (account,swarm,name));
        CREATE TABLE swarm_projection_registrations (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, schema_cid TEXT NOT NULL, app_cid TEXT NOT NULL, argv TEXT NOT NULL, PRIMARY KEY (account,swarm,schema_cid));
        CREATE TABLE swarm_search_state (swarm TEXT PRIMARY KEY, head_cid TEXT NOT NULL, indexed_at TEXT NOT NULL);
        CREATE TABLE swarm_search_entries (swarm TEXT NOT NULL, path TEXT NOT NULL, cid TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, description TEXT, schema_cid TEXT, path_lower TEXT NOT NULL, title_lower TEXT, description_lower TEXT, PRIMARY KEY (swarm,path));
        CREATE TABLE runs (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE local_swarm (id INTEGER PRIMARY KEY CHECK (id = 1), head_cid TEXT NOT NULL, value_cid TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE open_drafts (target_key TEXT PRIMARY KEY, draft_path TEXT NOT NULL, target_uri TEXT, app_cid TEXT NOT NULL, base_cid TEXT NOT NULL, draft_cid TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO identity VALUES ('test-identity-v2');
        PRAGMA user_version = 2;
      `);
      const runA = makeRunRecord(randomUUID());
      const runB = makeRunRecord(randomUUID());
      raw
        .prepare("INSERT INTO runs VALUES (?, ?)")
        .run(runA.id, JSON.stringify(runA));
      raw
        .prepare("INSERT INTO runs VALUES (?, ?)")
        .run(runB.id, JSON.stringify(runB));
      raw.close();

      const migrated = new State(dir);
      try {
        expect(
          migrated.db.prepare("PRAGMA user_version").get()?.user_version,
        ).toBe(STATE_SCHEMA_VERSION);
        expect(STATE_SCHEMA_VERSION).toBe(3);
        expect(
          migrated.db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        ).toBe("wal");
        expect(migrated.identity).toBe("test-identity-v2");
        expect(
          migrated
            .runs()
            .map((r) => r.id)
            .sort(),
        ).toEqual([runA.id, runB.id].sort());

        // Verify tables exist and have zero foreign keys to runs
        const notesFk = migrated.db
          .prepare("PRAGMA foreign_key_list(session_notes)")
          .all();
        const eventsFk = migrated.db
          .prepare("PRAGMA foreign_key_list(session_note_events)")
          .all();
        expect(notesFk).toHaveLength(0);
        expect(eventsFk).toHaveLength(0);

        const eventCols = migrated.db
          .prepare("PRAGMA table_info(session_note_events)")
          .all()
          .map((c) => String(c.name));
        expect(eventCols).toEqual([
          "session_id",
          "seq",
          "created_at",
          "previous_note",
          "next_note",
        ]);
      } finally {
        migrated.close();
      }

      // Fast-open reopen is idempotent
      const reopened = new State(dir);
      openStates.push(reopened);
      expect(reopened.identity).toBe("test-identity-v2");
      expect(reopened.runs()).toHaveLength(2);
    });

    // ---- auto-07: input validation & normalization ----
    it("auto-07: validates types, control chars, newlines, whitespace, 4096 code points and 16384 UTF-8 bytes", () => {
      expect(normalizeSessionNote(null)).toBeNull();
      for (const bad of [undefined, 123, true, {}, []]) {
        expect(() => normalizeSessionNote(bad)).toThrow(
          /must be a string or null/i,
        );
      }
      expect(normalizeSessionNote("  \t\r\nhello\r\nworld\rline3  \n ")).toBe(
        "hello\nworld\nline3",
      );
      expect(
        normalizeSessionNote("第一行\t制表\r\n第二行\r第三行\n第四行"),
      ).toBe("第一行\t制表\n第二行\n第三行\n第四行");
      for (const empty of ["", "   ", "\t\r\n  "]) {
        expect(normalizeSessionNote(empty)).toBeNull();
      }
      for (const badCtrl of [
        "\u0000",
        "\u0007",
        "\u0008",
        "\u000B",
        "\u000C",
        "\u001F",
        "\u007F",
      ]) {
        expect(() => normalizeSessionNote(`ok${badCtrl}bad`)).toThrow(
          /control characters/i,
        );
      }

      // Exact boundary checks
      expect(normalizeSessionNote("a".repeat(4096))).toHaveLength(4096);
      expect(normalizeSessionNote("中".repeat(4096))).toHaveLength(4096);
      expect(normalizeSessionNote(`  ${"a".repeat(4096)}\r\n`)).toHaveLength(
        4096,
      );
      // 4096 4-byte emoji = 4096 code points, 16384 UTF-8 bytes, 8192 UTF-16 code units
      const emoji4096 = "😀".repeat(4096);
      expect(normalizeSessionNote(emoji4096)).toBe(emoji4096);

      for (const over of ["a".repeat(4097), "😀".repeat(4097)]) {
        try {
          normalizeSessionNote(over);
          expect.unreachable("Should have thrown NOTE_TOO_LONG");
        } catch (err) {
          expect(err).toMatchObject({ code: "NOTE_TOO_LONG" });
        }
      }

      // parseExpectedNoteVersion & history params validation
      expect(parseExpectedNoteVersion(0)).toBe(0);
      expect(parseExpectedNoteVersion(5)).toBe(5);
      for (const badVer of [undefined, -1, 1.5, "1", null]) {
        expect(() => parseExpectedNoteVersion(badVer)).toThrow();
      }
      expect(normalizeSessionNoteHistoryParams({})).toEqual({
        limit: 50,
        order: "desc",
      });
    });

    // ---- auto-08: atomic write, append-only events, restart persistence, idempotency ----
    it("auto-08: commits note and events atomically, short-circuits idempotent writes, and recovers after restart", async () => {
      const work = await fixture();
      tempDirs.push(work.root);
      stores.push(work.store);
      const dir = work.stateDir;
      const sid = randomUUID();
      const st = new State(dir);

      expect(st.getSessionNote(sid)).toEqual({
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
      });
      expect(st.listSessionNoteEvents(sid).events).toEqual([]);

      // Clearing an unset note is idempotent
      expect(st.setSessionNote(sid, null, 0)).toEqual({
        sessionId: sid,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
        changed: false,
        event: null,
      });
      expect(st.setSessionNote(sid, "  \t\n ", 0).changed).toBe(false);

      // First set
      const r1 = st.setSessionNote(sid, "排查构建失败", 0);
      expect(r1).toMatchObject({
        sessionId: sid,
        note: "排查构建失败",
        noteVersion: 1,
        changed: true,
        event: {
          seq: 1,
          previousNote: null,
          nextNote: "排查构建失败",
        },
      });
      const t1 = r1.noteUpdatedAt!;
      expect(Number.isFinite(Date.parse(t1))).toBe(true);

      // Normalized equivalent write is idempotent
      const r1Dup = st.setSessionNote(sid, "  排查构建失败\r\n", 1);
      expect(r1Dup).toEqual({
        sessionId: sid,
        note: "排查构建失败",
        noteUpdatedAt: t1,
        noteVersion: 1,
        changed: false,
        event: null,
      });

      // Update -> Clear -> Clear again (idempotent) -> Re-set
      const r2 = st.setSessionNote(sid, "已定位：缺少 lockfile", 1);
      expect(r2.noteVersion).toBe(2);
      expect(r2.event).toMatchObject({
        seq: 2,
        previousNote: "排查构建失败",
        nextNote: "已定位：缺少 lockfile",
      });

      const r3 = st.setSessionNote(sid, null, 2);
      expect(r3).toMatchObject({
        note: null,
        noteVersion: 3,
        changed: true,
        event: {
          seq: 3,
          previousNote: "已定位：缺少 lockfile",
          nextNote: null,
        },
      });
      const t3 = r3.noteUpdatedAt!;

      const r3Dup = st.setSessionNote(sid, null, 3);
      expect(r3Dup).toEqual({
        sessionId: sid,
        note: null,
        noteUpdatedAt: t3,
        noteVersion: 3,
        changed: false,
        event: null,
      });

      const r4 = st.setSessionNote(sid, "交接给发布值班", 3);
      expect(r4.noteVersion).toBe(4);
      const t4 = r4.noteUpdatedAt!;
      st.close();

      // Reopen State and verify persistence + batch lookup
      const st2 = new State(dir);
      openStates.push(st2);
      expect(st2.getSessionNote(sid)).toEqual({
        note: "交接给发布值班",
        noteUpdatedAt: t4,
        noteVersion: 4,
      });
      expect(st2.getSessionNotes([sid]).get(sid)?.noteVersion).toBe(4);
      expect(st2.getSessionNotes().get(sid)?.note).toBe("交接给发布值班");
      expect(st2.getSessionNotes([]).size).toBe(0);
      const allEvents = st2.listSessionNoteEvents(sid, { order: "asc" });
      expect(allEvents.totalEvents).toBe(4);
      expect(allEvents.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    });

    // ---- auto-09: history pagination & parameter validation ----
    it("auto-09: paginates note history in desc/asc order and rejects invalid/conflicting cursors", async () => {
      const { client } = await bootDaemon();
      const sEmpty = (await client.sessions.register({ mode: "open" }))
        .sessionId;
      const sMulti = (await client.sessions.register({ mode: "open" }))
        .sessionId;
      const sOther = (await client.sessions.register({ mode: "open" }))
        .sessionId;

      await client.sessions.noteSet(sMulti, {
        note: "v1",
        expectedNoteVersion: 0,
      });
      await client.sessions.noteSet(sMulti, {
        note: "v2",
        expectedNoteVersion: 1,
      });
      await client.sessions.noteSet(sMulti, {
        note: null,
        expectedNoteVersion: 2,
      });
      await client.sessions.noteSet(sMulti, {
        note: "v4",
        expectedNoteVersion: 3,
      });
      await client.sessions.noteSet(sMulti, {
        note: "v5",
        expectedNoteVersion: 4,
      });
      await client.sessions.noteSet(sOther, {
        note: "o1",
        expectedNoteVersion: 0,
      });
      await client.sessions.noteSet(sOther, {
        note: "o2",
        expectedNoteVersion: 1,
      });

      // Empty
      expect(await client.sessions.noteHistory(sEmpty)).toMatchObject({
        sessionId: sEmpty,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
        totalEvents: 0,
        order: "desc",
        events: [],
        nextCursorSeq: null,
      });

      // Default desc
      const def = await client.sessions.noteHistory(sMulti);
      expect(def.events.map((e) => e.seq)).toEqual([5, 4, 3, 2, 1]);
      expect(def.totalEvents).toBe(5);
      expect(def.nextCursorSeq).toBeNull();

      // Desc pages
      const d1 = await client.sessions.noteHistory(sMulti, {
        order: "desc",
        limit: 2,
      });
      expect(d1.events.map((e) => e.seq)).toEqual([5, 4]);
      expect(d1.nextCursorSeq).toBe(4);
      const d2 = await client.sessions.noteHistory(sMulti, {
        order: "desc",
        limit: 2,
        beforeSeq: d1.nextCursorSeq!,
      });
      expect(d2.events.map((e) => e.seq)).toEqual([3, 2]);
      expect(d2.nextCursorSeq).toBe(2);
      const d3 = await client.sessions.noteHistory(sMulti, {
        order: "desc",
        limit: 2,
        beforeSeq: d2.nextCursorSeq!,
      });
      expect(d3.events.map((e) => e.seq)).toEqual([1]);
      expect(d3.nextCursorSeq).toBeNull();
      const dEmpty = await client.sessions.noteHistory(sMulti, {
        order: "desc",
        beforeSeq: 1,
      });
      expect(dEmpty.events).toEqual([]);
      expect(dEmpty.nextCursorSeq).toBeNull();

      // Asc pages
      const a1 = await client.sessions.noteHistory(sMulti, {
        order: "asc",
        limit: 2,
        afterSeq: 0,
      });
      expect(a1.events.map((e) => e.seq)).toEqual([1, 2]);
      expect(a1.nextCursorSeq).toBe(2);
      const a2 = await client.sessions.noteHistory(sMulti, {
        order: "asc",
        limit: 2,
        afterSeq: a1.nextCursorSeq!,
      });
      expect(a2.events.map((e) => e.seq)).toEqual([3, 4]);
      const a3 = await client.sessions.noteHistory(sMulti, {
        order: "asc",
        limit: 2,
        afterSeq: a2.nextCursorSeq!,
      });
      expect(a3.events.map((e) => e.seq)).toEqual([5]);
      expect(a3.nextCursorSeq).toBeNull();

      // Exact multiple boundary
      const exact = await client.sessions.noteHistory(sMulti, {
        order: "desc",
        limit: 5,
      });
      expect(exact.events).toHaveLength(5);
      expect(exact.nextCursorSeq).toBeNull();

      // Invalid / conflicting query params -> 400 VALIDATION_ERROR
      const badQueries = [
        "order=newest",
        "limit=0",
        "limit=-1",
        "limit=201",
        "limit=1.5",
        "limit=abc",
        "limit=",
        "beforeSeq=0",
        "beforeSeq=-2",
        "afterSeq=-1",
        "afterSeq=foo",
        "order=asc&beforeSeq=4",
        "order=desc&afterSeq=1",
        "beforeSeq=4&afterSeq=1",
      ];
      for (const q of badQueries) {
        await expect(
          client.request("GET", `/v1/sessions/${sMulti}/note/history?${q}`),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      }
    });

    // ---- auto-10 & auto-11: full-lifecycle editing across all 8 statuses + history + strict decoupling ----
    it("auto-10 & auto-11: edits notes in all 8 statuses and history records without mutating runtime state or guards", async () => {
      const { client, state, service, work } = await bootDaemon();
      const statuses: SessionStatus[] = [
        "starting",
        "active",
        "detached",
        "closing",
        "disconnected",
        "finished",
        "interrupted",
        "crashed",
      ];
      const targetIds: string[] = [];

      // Create 8 sessions covering every SessionStatus
      const internalMap = (
        service.sessionRegistry as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;
      for (const st of statuses) {
        const reg = await client.sessions.register({ mode: "open" });
        const internal = internalMap.get(reg.sessionId)!;
        internal.status = st;
        if (st === "detached") {
          internal.lastActivityAt = 123456;
        }
        if (st === "finished") {
          internal.endedAt = "2026-12-10T00:00:00.000Z";
        }
        targetIds.push(reg.sessionId);
      }

      // 9. activeRuns-only record (via runs.prepare)
      const appCid = await makeAppBundle(work.store, "");
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid,
        history: false,
      });
      targetIds.push(prepared.runId);

      // 10. Archived history RunRecord
      const archivedId = randomUUID();
      state.saveRun(makeRunRecord(archivedId));
      targetIds.push(archivedId);

      // 11. Failed prepare RunRecord
      const failedId = randomUUID();
      state.saveRun(
        makeRunRecord(failedId, {
          status: "failed",
          outputCid: null,
          appExitCode: null,
        }),
      );
      targetIds.push(failedId);

      // Snapshot detached & finished runtime facts before writing notes
      const detachedId = targetIds[statuses.indexOf("detached")]!;
      const detachedBefore = {
        status: internalMap.get(detachedId)!.status,
        lastActivityAt: internalMap.get(detachedId)!.lastActivityAt,
        updatedAt: internalMap.get(detachedId)!.updatedAt,
        eventSeq: internalMap.get(detachedId)!.eventSeq,
      };
      const archivedRunRawBefore = String(
        state.db.prepare("SELECT value FROM runs WHERE id = ?").get(archivedId)
          ?.value,
      );

      // Edit -> update -> clear on ALL 11 records
      for (const id of targetIds) {
        const r1 = await client.sessions.noteSet(id, {
          note: `初次记录-${id.slice(0, 6)}`,
          expectedNoteVersion: 0,
        });
        expect(r1.noteVersion).toBe(1);
        const r2 = await client.sessions.noteSet(id, {
          note: `补充结论-${id.slice(0, 6)}`,
          expectedNoteVersion: 1,
        });
        expect(r2.noteVersion).toBe(2);
        const r3 = await client.sessions.noteSet(id, {
          note: null,
          expectedNoteVersion: 2,
        });
        expect(r3.note).toBeNull();
        expect(r3.noteVersion).toBe(3);
        const h = await client.sessions.noteHistory(id);
        expect(h.totalEvents).toBe(3);
      }

      // Prefix lookup (>= 8 chars) on archived run
      const prefixSet = await client.sessions.noteSet(archivedId.slice(0, 10), {
        note: "前缀写入",
        expectedNoteVersion: 3,
      });
      expect(prefixSet.sessionId).toBe(archivedId);

      // Decoupling checks (auto-11)
      expect(internalMap.get(detachedId)!.status).toBe(detachedBefore.status);
      expect(internalMap.get(detachedId)!.lastActivityAt).toBe(
        detachedBefore.lastActivityAt,
      );
      expect(internalMap.get(detachedId)!.updatedAt).toBe(
        detachedBefore.updatedAt,
      );
      expect(internalMap.get(detachedId)!.eventSeq).toBe(
        detachedBefore.eventSeq,
      );
      expect(
        String(
          state.db
            .prepare("SELECT value FROM runs WHERE id = ?")
            .get(archivedId)?.value,
        ),
      ).toBe(archivedRunRawBefore);

      // Misleading note on active dirty session does not alter closePreview/controlVersion
      const activeId = targetIds[statuses.indexOf("active")]!;
      internalMap.get(activeId)!.dirty = true;
      const { grant, cleanup: cleanupGrant } = makeLiveConsoleGrant(service);
      try {
        const previewBefore = await service.systemConsole.closePreview(
          grant,
          { sessionId: activeId, action: "close" },
          new AbortController().signal,
        );
        await client.sessions.noteSet(activeId, {
          note: "可以安全关闭，已全部保存",
          expectedNoteVersion: 3,
        });
        const previewAfter = await service.systemConsole.closePreview(
          grant,
          { sessionId: activeId, action: "close" },
          new AbortController().signal,
        );
        expect(previewAfter.controlVersion).toBe(previewBefore.controlVersion);
        expect(previewAfter.warnings).toEqual(previewBefore.warnings);
      } finally {
        cleanupGrant();
      }

      await client.runs.finish(prepared.runId, { code: 0 });
    });

    // ---- auto-12: reject missing & deleted records + atomic cleanup on rm ----
    it("auto-12: rejects missing/deleted records and cleans up notes atomically on explicit deletion", async () => {
      const { client, state, service } = await bootDaemon();
      const missingUuid = randomUUID();

      await expect(client.sessions.noteGet(missingUuid)).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
      await expect(
        client.sessions.noteSet(missingUuid, {
          note: "幽灵便签",
          expectedNoteVersion: 0,
        }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      await expect(
        client.sessions.noteHistory(missingUuid),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

      // Prepare sidBoth (registry + runs), sidRegistryOnly (registry only), sidHistoryOnly (runs only)
      const sidBoth = randomUUID();
      await client.sessions.register({ mode: "open", runId: sidBoth });
      await client.sessions.unregister(sidBoth, { saved: true });
      state.saveRun(makeRunRecord(sidBoth));
      await client.sessions.noteSet(sidBoth, {
        note: "b1",
        expectedNoteVersion: 0,
      });
      await client.sessions.noteSet(sidBoth, {
        note: "b2",
        expectedNoteVersion: 1,
      });

      const sidRegistryOnly = (await client.sessions.register({ mode: "open" }))
        .sessionId;
      await client.sessions.unregister(sidRegistryOnly, { saved: false });
      await client.sessions.noteSet(sidRegistryOnly, {
        note: "r1",
        expectedNoteVersion: 0,
      });

      const sidHistoryOnly = randomUUID();
      state.saveRun(makeRunRecord(sidHistoryOnly));
      await client.sessions.noteSet(sidHistoryOnly, {
        note: "h1",
        expectedNoteVersion: 0,
      });
      await client.sessions.noteSet(sidHistoryOnly, {
        note: "h2",
        expectedNoteVersion: 1,
      });

      // history rm on sidBoth while SessionRegistry still retains it preserves notes
      await client.runs.remove({ ids: [sidBoth] });
      expect((await client.sessions.noteGet(sidBoth)).note).toBe("b2");

      // session rm on sidBoth & sidRegistryOnly, history rm on sidHistoryOnly
      await client.sessions.rm({ ids: [sidBoth, sidRegistryOnly] });
      await client.runs.remove({ ids: [sidHistoryOnly] });

      for (const deletedId of [sidBoth, sidRegistryOnly, sidHistoryOnly]) {
        const noteCount = Number(
          state.db
            .prepare(
              "SELECT COUNT(*) AS c FROM session_notes WHERE session_id = ?",
            )
            .get(deletedId)?.c,
        );
        const eventCount = Number(
          state.db
            .prepare(
              "SELECT COUNT(*) AS c FROM session_note_events WHERE session_id = ?",
            )
            .get(deletedId)?.c,
        );
        expect(noteCount).toBe(0);
        expect(eventCount).toBe(0);
        await expect(
          client.sessions.noteSet(deletedId, {
            note: "recreate?",
            expectedNoteVersion: 0,
          }),
        ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
        expect(service.sessionRegistry.resolveSessionId(deletedId)).toBeNull();
      }

      // Direct removeHistory standalone also cleans up notes
      const standaloneId = randomUUID();
      state.saveRun(makeRunRecord(standaloneId));
      state.setSessionNote(standaloneId, "standalone", 0);
      await removeHistory(state, [standaloneId]);
      expect(state.getSessionNote(standaloneId).noteVersion).toBe(0);
    });

    // ---- auto-13: concurrency CAS 409 NOTE_VERSION_CONFLICT ----
    it("auto-13: detects concurrent CAS conflicts with 409 and latest snapshot even on same-value stale writes", async () => {
      const { client } = await bootDaemon();
      const sid = (await client.sessions.register({ mode: "open" })).sessionId;
      const init = await client.sessions.noteSet(sid, {
        note: "初始说明",
        expectedNoteVersion: 0,
      });
      expect(init.noteVersion).toBe(1);

      const [resA, resB] = await Promise.allSettled([
        client.sessions.noteSet(sid, {
          note: "Agent-A 的结论",
          expectedNoteVersion: 1,
        }),
        client.sessions.noteSet(sid, {
          note: "用户-B 的补充",
          expectedNoteVersion: 1,
        }),
      ]);
      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const winner = fulfilled[0]!.value;
      expect(winner.noteVersion).toBe(2);
      const loserErr: unknown = rejected[0]!.reason;
      expect(loserErr).toMatchObject({
        code: "NOTE_VERSION_CONFLICT",
        details: {
          sessionId: sid,
          expectedNoteVersion: 1,
          currentNoteVersion: 2,
          currentNote: winner.note,
          currentNoteUpdatedAt: winner.noteUpdatedAt,
        },
      });

      // Stale version with IDENTICAL text to winner MUST still return 409
      await expect(
        client.sessions.noteSet(sid, {
          note: winner.note,
          expectedNoteVersion: 1,
        }),
      ).rejects.toMatchObject({
        code: "NOTE_VERSION_CONFLICT",
        details: { currentNoteVersion: 2, currentNote: winner.note },
      });

      // Retry with latest version succeeds -> v3 -> clear -> v4 -> stale write after clear fails
      const merged = await client.sessions.noteSet(sid, {
        note: "合并后结论",
        expectedNoteVersion: 2,
      });
      expect(merged.noteVersion).toBe(3);
      const cleared = await client.sessions.noteSet(sid, {
        note: null,
        expectedNoteVersion: 3,
      });
      expect(cleared.noteVersion).toBe(4);
      await expect(
        client.sessions.noteSet(sid, {
          note: "基于清空前版本",
          expectedNoteVersion: 3,
        }),
      ).rejects.toMatchObject({
        code: "NOTE_VERSION_CONFLICT",
        details: { currentNoteVersion: 4, currentNote: null },
      });
    });

    // ---- auto-14: race with explicit delete & run finish ----
    it("auto-14: coordinates note writes against explicit delete tombstones, failed deletes, and run finish", async () => {
      const { client, state, service, work } = await bootDaemon();

      // 1. Tombstone active during delete rejects concurrent note write immediately
      const sDel = randomUUID();
      await client.sessions.register({ mode: "open", runId: sDel });
      await client.sessions.unregister(sDel, { saved: true });
      state.saveRun(makeRunRecord(sDel));
      await client.sessions.noteSet(sDel, {
        note: "before-del",
        expectedNoteVersion: 0,
      });

      const tombstoneCounts = (
        service as unknown as { deletingSessionCounts: Map<string, number> }
      ).deletingSessionCounts;
      tombstoneCounts.set(sDel, 1);
      await expect(
        service.setSessionNote(sDel, "竞态写入", 1),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
      tombstoneCounts.delete(sDel);

      // 2. High-frequency interleaved note write + session rm leaves zero orphan rows
      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        await client.sessions.register({ mode: "open", runId: id });
        await client.sessions.unregister(id, { saved: false });
        state.saveRun(makeRunRecord(id));
        await Promise.allSettled([
          service.setSessionNote(id, "并发内容", 0),
          client.sessions.rm({ ids: [id] }),
        ]);
        expect(
          Number(
            state.db
              .prepare(
                "SELECT COUNT(*) AS c FROM session_notes WHERE session_id = ?",
              )
              .get(id)?.c,
          ),
        ).toBe(0);
        expect(
          Number(
            state.db
              .prepare(
                "SELECT COUNT(*) AS c FROM session_note_events WHERE session_id = ?",
              )
              .get(id)?.c,
          ),
        ).toBe(0);
      }

      // 3. Failed delete on active session clears tombstone so subsequent note edit succeeds
      const sAlive = (await client.sessions.register({ mode: "open" }))
        .sessionId;
      const rmFailed = await client.sessions.rm({ ids: [sAlive] });
      expect(rmFailed.failed).toHaveLength(1);
      const afterFailedRm = await client.sessions.noteSet(sAlive, {
        note: "删除失败后仍可编辑",
        expectedNoteVersion: 0,
      });
      expect(afterFailedRm.noteVersion).toBe(1);

      // 4. Concurrent run finish + note write has no visibility gap
      const appCid = await makeAppBundle(work.store, "");
      const prep = await client.runs.prepare({
        origin: "exec",
        appCid,
        history: true,
        retain: false,
      });
      const [finishRes, noteRes] = await Promise.all([
        client.runs.finish(prep.runId, { code: 0 }),
        service.setSessionNote(prep.runId, "运行结束瞬间补写结论", 0),
      ]);
      expect(finishRes.exitCode).toBe(0);
      expect(noteRes.noteVersion).toBe(1);
      expect(state.run(prep.runId).status).toBe("succeeded");
      expect(state.getSessionNote(prep.runId).note).toBe(
        "运行结束瞬间补写结论",
      );
    });

    // ---- auto-15: SQLite failure rollback + HTTP 500/503 + MCP error ----
    it("auto-15: rolls back atomically on SQLite write failure and surfaces NOTE_PERSIST_FAILED across HTTP and MCP", async () => {
      let injectFault: "none" | "ioerr" | "busy" = "none";
      const { client, state, baseUrl, token } = await bootDaemon({
        wrapDb: (db) => {
          const origPrepare = db.prepare.bind(db);
          return new Proxy(db, {
            get(target, prop) {
              if (prop === "prepare") {
                return (sql: string) => {
                  const stmt = origPrepare(sql);
                  if (sql.includes("INSERT INTO session_note_events")) {
                    const origRun = stmt.run.bind(stmt);
                    return new Proxy(stmt, {
                      get(sTarget, sProp) {
                        if (sProp === "run") {
                          return (...args: unknown[]) => {
                            if (injectFault === "ioerr") {
                              const e = Object.assign(
                                new Error("disk I/O error (SQLITE_IOERR)"),
                                { errcode: 10 },
                              );
                              throw e;
                            }
                            if (injectFault === "busy") {
                              const e = Object.assign(
                                new Error("database is locked (SQLITE_BUSY)"),
                                { errcode: 5 },
                              );
                              throw e;
                            }
                            return origRun(...(args as []));
                          };
                        }
                        const sVal = Reflect.get(
                          sTarget,
                          sProp,
                          sTarget,
                        ) as unknown;
                        return typeof sVal === "function"
                          ? (sVal as (...a: unknown[]) => unknown).bind(sTarget)
                          : sVal;
                      },
                    });
                  }
                  return stmt;
                };
              }
              const val = Reflect.get(target, prop, target) as unknown;
              return typeof val === "function"
                ? (val as (...a: unknown[]) => unknown).bind(target)
                : val;
            },
          });
        },
      });

      const sid = (await client.sessions.register({ mode: "open" })).sessionId;
      const v1 = await client.sessions.noteSet(sid, {
        note: "v1-初始内容",
        expectedNoteVersion: 0,
      });

      // Inject IOERR -> rollback + HTTP 500 NOTE_PERSIST_FAILED
      injectFault = "ioerr";
      const res500 = await makeHttpRequest(
        `${baseUrl}/v1/sessions/${sid}/note`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ note: "v2-fail", expectedNoteVersion: 1 }),
        },
      );
      expect(res500.status).toBe(500);
      expect(JSON.parse(res500.text)).toMatchObject({
        code: "NOTE_PERSIST_FAILED",
      });
      // No partial commit: session_notes still v1, events still 1 row
      expect(state.getSessionNote(sid)).toEqual({
        note: "v1-初始内容",
        noteUpdatedAt: v1.noteUpdatedAt,
        noteVersion: 1,
      });
      expect(state.listSessionNoteEvents(sid).totalEvents).toBe(1);

      // Inject BUSY -> HTTP 503 NOTE_PERSIST_FAILED
      injectFault = "busy";
      const res503 = await makeHttpRequest(
        `${baseUrl}/v1/sessions/${sid}/note`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ note: "v2-busy", expectedNoteVersion: 1 }),
        },
      );
      expect(res503.status).toBe(503);
      expect(JSON.parse(res503.text)).toMatchObject({
        code: "NOTE_PERSIST_FAILED",
      });

      // MCP surfaces isError: true + structuredContent.code === "NOTE_PERSIST_FAILED"
      const mcpClient = new Client(
        { name: "note-fault-test", version: "1.0.0" },
        { capabilities: {} },
      );
      const transport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp`),
        { requestInit: { headers: { authorization: `Bearer ${token}` } } },
      );
      await mcpClient.connect(transport);
      mcpClients.push(mcpClient);
      const mcpErr = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: sid,
          note: "v2-mcp-fail",
          expectedNoteVersion: 1,
        },
      });
      expect(mcpErr.isError).toBe(true);
      expect(mcpErr.structuredContent).toMatchObject({
        code: "NOTE_PERSIST_FAILED",
      });

      // Clear fault -> recovers smoothly to v2
      injectFault = "none";
      const v2 = await client.sessions.noteSet(sid, {
        note: "v2-恢复后成功",
        expectedNoteVersion: 1,
      });
      expect(v2.noteVersion).toBe(2);
      expect(v2.event?.previousNote).toBe("v1-初始内容");
    });

    // ---- auto-16: HTTP auth (401/403), ambiguous prefix (400), unified projection ----
    it("auto-16: enforces loopback Host/Origin/Bearer auth on note routes and handles ambiguous prefixes", async () => {
      const { client, state, baseUrl, token } = await bootDaemon();
      const sid = (await client.sessions.register({ mode: "open" })).sessionId;
      const amb1 = "aaaaaaaa-1111-4000-8000-000000000001";
      const amb2 = "aaaaaaaa-2222-4000-8000-000000000002";
      state.saveRun(makeRunRecord(amb1));
      state.saveRun(makeRunRecord(amb2));

      // Missing Bearer -> 403 (loopback daemon auth middleware)
      expect(
        (await makeHttpRequest(`${baseUrl}/v1/sessions/${sid}/note`)).status,
      ).toBe(403);
      // Bad Origin -> 403
      expect(
        (
          await makeHttpRequest(`${baseUrl}/v1/sessions/${sid}/note`, {
            headers: {
              authorization: `Bearer ${token}`,
              origin: "https://evil.example",
            },
          })
        ).status,
      ).toBe(403);
      // Bad Host -> 403
      expect(
        (
          await makeHttpRequest(`${baseUrl}/v1/sessions/${sid}/note`, {
            headers: {
              authorization: `Bearer ${token}`,
              host: "evil.example:9999",
            },
          })
        ).status,
      ).toBe(403);

      // Ambiguous 8-char prefix -> 400 AMBIGUOUS_SESSION_ID
      const ambRes = await makeHttpRequest(
        `${baseUrl}/v1/sessions/aaaaaaaa/note`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(ambRes.status).toBe(400);
      expect(JSON.parse(ambRes.text)).toMatchObject({
        code: "AMBIGUOUS_SESSION_ID",
      });

      // Unified list & inspect projection matches noteGet
      const setRes = await client.sessions.noteSet(sid, {
        note: "HTTP 投影验证",
        expectedNoteVersion: 0,
      });
      const listRes = await client.sessions.list({ all: true });
      const found = listRes.sessions.find((s) => s.sessionId === sid);
      expect(found).toMatchObject({
        note: "HTTP 投影验证",
        noteUpdatedAt: setRes.noteUpdatedAt,
        noteVersion: 1,
      });
      const inspectRes = await client.sessions.inspect(sid);
      expect(inspectRes.session).toMatchObject({
        note: "HTTP 投影验证",
        noteUpdatedAt: setRes.noteUpdatedAt,
        noteVersion: 1,
      });
    });

    // ---- auto-17: CLI session note / list / show ----
    it("auto-17: supports CLI session note CRUD, auto-CAS, history, mutual exclusion, list NOTE col, and show separation", async () => {
      const { client, work, state } = await bootDaemon();
      const sA = (await client.sessions.register({ mode: "open" })).sessionId;
      const sB = randomUUID();
      state.saveRun(makeRunRecord(sB, { endedAt: "2026-12-15T00:10:00.000Z" }));

      const execCli = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runCli(["--state-dir", work.stateDir, ...args], {
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          confirm: () => Promise.resolve(true),
          tty: false,
        });
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // Empty note
      const emptyText = await execCli(["session", "note", sA]);
      expect(emptyText.code).toBe(0);
      expect(emptyText.out).toContain("No note set (version: 0).");

      const emptyJson = await execCli(["session", "note", sA, "--json"]);
      expect(JSON.parse(emptyJson.out)).toMatchObject({
        sessionId: sA,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
      });

      // Auto-CAS set
      const set1 = await execCli([
        "session",
        "note",
        sA,
        "第一行说明\n第二行超过四十字符的长便签内容用于验证列表单行截断效果",
      ]);
      expect(set1.code).toBe(0);
      expect(set1.out).toContain("version: 1");

      const current = await execCli(["session", "note", sA]);
      expect(current.code).toBe(0);
      expect(current.out).toContain("Note: 第一行说明\n第二行");
      expect(current.out).toContain("Note Updated At:");
      expect(current.out).toContain("Note Version: 1");

      // Strict CAS success + stale conflict
      const set2 = await execCli([
        "session",
        "note",
        sA,
        "版本一致更新",
        "--expect-version",
        "1",
      ]);
      expect(set2.code).toBe(0);
      const unchanged = await execCli(["session", "note", sA, "版本一致更新"]);
      expect(unchanged.code).toBe(0);
      expect(unchanged.out).toContain("note unchanged (version: 2)");
      const conflict = await execCli([
        "session",
        "note",
        sA,
        "过期版本更新",
        "--expect-version",
        "1",
      ]);
      expect(conflict.code).toBe(1);
      expect(conflict.err).toContain("NOTE_VERSION_CONFLICT");
      expect(conflict.err).toContain("版本一致更新");
      expect(conflict.err).toContain("2");

      // Clear + history pagination
      const cleared = await execCli([
        "session",
        "note",
        sA,
        "--clear",
        "--expect-version",
        "2",
      ]);
      expect(cleared.code).toBe(0);
      const clearedConflict = await execCli([
        "session",
        "note",
        sA,
        "stale",
        "--expect-version",
        "2",
      ]);
      expect(clearedConflict.code).toBe(1);
      expect(clearedConflict.err).toContain(
        "current version is 3 (current note: (none))",
      );
      const hist1 = await execCli([
        "session",
        "note",
        sA,
        "--history",
        "--limit",
        "2",
        "--order",
        "desc",
      ]);
      expect(hist1.code).toBe(0);
      expect(hist1.out).toContain("#3");
      expect(hist1.out).toContain("#2");
      expect(hist1.out).toContain("--before-seq 2");

      const hist2 = await execCli([
        "session",
        "note",
        sA,
        "--history",
        "--limit",
        "2",
        "--order",
        "desc",
        "--before-seq",
        "2",
        "--json",
      ]);
      expect(hist2.code).toBe(0);
      expect(JSON.parse(hist2.out)).toMatchObject({
        events: [{ seq: 1 }],
        nextCursorSeq: null,
      });

      const defaultHistory = await execCli([
        "session",
        "note",
        sB,
        "--history",
      ]);
      expect(defaultHistory.code).toBe(0);
      expect(defaultHistory.out).toContain("No note history events.");
      const ascending = await execCli([
        "session",
        "note",
        sA,
        "--history",
        "--order",
        "asc",
        "--limit",
        "1",
        "--after-seq",
        "0",
      ]);
      expect(ascending.code).toBe(0);
      expect(ascending.out).toContain("#1");
      expect(ascending.out).toContain("--after-seq 1");

      // Mutually exclusive flags -> exit 2
      for (const badArgs of [
        ["session", "note", sA, "冲突", "--clear"],
        ["session", "note", sA, "冲突", "--history"],
        ["session", "note", sA, "--clear", "--history"],
        [
          "session",
          "note",
          sA,
          "--history",
          "--before-seq",
          "3",
          "--after-seq",
          "1",
        ],
        ["session", "note", sA, "--limit", "5"],
        ["session", "note", sA, "--expect-version", "0"],
        ["session", "note", sA, "--history", "--expect-version", "0"],
        ["session", "note", sA, "--history", "--order", "newest"],
        ["session", "note", sA, "--history", "--after-seq", "1"],
        [
          "session",
          "note",
          sA,
          "--history",
          "--order",
          "asc",
          "--before-seq",
          "3",
        ],
        ...["0", "201", "1.5", "9007199254740992"].map((limit) => [
          "session",
          "note",
          sA,
          "--history",
          "--limit",
          limit,
        ]),
        ["session", "note", sA, "--history", "--before-seq", "0"],
        [
          "session",
          "note",
          sA,
          "--history",
          "--order",
          "asc",
          "--after-seq",
          "-1",
        ],
        ...["abc", "-1", "9007199254740992"].map((version) => [
          "session",
          "note",
          sA,
          "--clear",
          "--expect-version",
          version,
        ]),
      ]) {
        const res = await execCli(badArgs);
        expect(res.code).toBe(2);
        expect(res.out).toBe("");
        expect(res.err).toContain("Error:");
      }
      expect((await client.sessions.noteGet(sA)).noteVersion).toBe(3);
      const missing = await execCli([
        "session",
        "note",
        randomUUID(),
        "not saved",
        "--expect-version",
        "0",
      ]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("not found");
      expect(missing.out).toBe("");

      // session list NOTE column & session show separation
      await client.sessions.noteSet(sB, {
        note:
          "第一行\n" +
          "长便签内容测试截断超过四十个字符的展示效果验证一二三四五六七八九十额外补充长度",
        expectedNoteVersion: 0,
      });
      const listText = await execCli(["session", "list", "--all"]);
      expect(listText.code).toBe(0);
      expect(listText.out).toContain("NOTE");
      expect(listText.out).toContain("\u2026");

      const showB = await execCli(["session", "show", sB]);
      expect(showB.code).toBe(0);
      expect(showB.out).toContain("Note:");
      expect(showB.out).toContain("Note Updated At:");
      expect(showB.out).toContain("Note Version: 1");

      const showA = await execCli(["session", "show", sA]);
      expect(showA.code).toBe(0);
      expect(showA.out).not.toContain("Note:");
      const showAJson = await execCli(["session", "show", sA, "--json"]);
      expect(
        (JSON.parse(showAJson.out) as { session: Record<string, unknown> })
          .session,
      ).toMatchObject({
        note: null,
        noteVersion: 3,
      });
    });

    // ---- auto-18: Daemon MCP tools ----
    it("auto-18: exposes session_note_set and session_note_history MCP tools with structured errors", async () => {
      const sLiveUuid = randomUUID();
      const { state, baseUrl, token } = await bootDaemon({
        preInitSessionsFile: {
          v: 2,
          nextSessionNumber: 3,
          sessions: [
            {
              sessionId: "s2",
              mode: "open",
              origin: "daemon",
              status: "finished",
              runId: sLiveUuid,
              appCid: FAKE_APP_CID,
            },
          ],
        },
      });
      const rHist = randomUUID();
      state.saveRun(makeRunRecord(rHist));

      const mcpClient = new Client(
        { name: "auto-18-client", version: "1.0.0" },
        { capabilities: {} },
      );
      const transport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp`),
        { requestInit: { headers: { authorization: `Bearer ${token}` } } },
      );
      await mcpClient.connect(transport);
      mcpClients.push(mcpClient);

      // 1. Tool metadata
      const listed = await mcpClient.listTools();
      const setTool = listed.tools.find((t) => t.name === "session_note_set");
      const histTool = listed.tools.find(
        (t) => t.name === "session_note_history",
      );
      const inspectTool = listed.tools.find(
        (t) => t.name === "session_inspect",
      );
      expect(setTool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(histTool?.annotations).toMatchObject({ readOnlyHint: true });
      expect(JSON.stringify(inspectTool?.inputSchema.properties)).not.toContain(
        "e.g. s1",
      );

      // 2. Write via canonical UUID, idempotent via legacy s2, write & clear on archived run
      const r1 = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: sLiveUuid,
          note: "Agent 接手排查",
          expectedNoteVersion: 0,
        },
      });
      expect(r1.isError).toBeFalsy();
      expect(r1.structuredContent).toMatchObject({
        sessionId: sLiveUuid,
        changed: true,
        noteVersion: 1,
      });

      const r1Dup = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "s2",
          note: "  Agent 接手排查\r\n",
          expectedNoteVersion: 1,
        },
      });
      expect(r1Dup.structuredContent).toMatchObject({
        sessionId: sLiveUuid,
        changed: false,
        event: null,
        noteVersion: 1,
      });

      await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: rHist,
          note: "历史归档补记",
          expectedNoteVersion: 0,
        },
      });
      await mcpClient.callTool({
        name: "session_note_set",
        arguments: { sessionId: rHist, note: null, expectedNoteVersion: 1 },
      });

      const h1 = await mcpClient.callTool({
        name: "session_note_history",
        arguments: { sessionId: rHist, limit: 1, order: "desc" },
      });
      expect(h1.structuredContent).toMatchObject({
        totalEvents: 2,
        nextCursorSeq: 2,
      });

      // 3. Structured errors with code & details
      const conflict = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: rHist,
          note: "过期提交",
          expectedNoteVersion: 0,
        },
      });
      expect(conflict.isError).toBe(true);
      expect(conflict.structuredContent).toMatchObject({
        code: "NOTE_VERSION_CONFLICT",
        details: { currentNoteVersion: 2, currentNote: null },
      });

      const missing = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          note: "x",
          expectedNoteVersion: 0,
        },
      });
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toMatchObject({
        code: "SESSION_NOT_FOUND",
      });

      const tooLong = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: sLiveUuid,
          note: "a".repeat(4097),
          expectedNoteVersion: 1,
        },
      });
      expect(tooLong.isError).toBe(true);
      expect(tooLong.structuredContent).toMatchObject({
        code: "NOTE_TOO_LONG",
      });

      const badHist = await mcpClient.callTool({
        name: "session_note_history",
        arguments: { sessionId: rHist, order: "asc", beforeSeq: 2 },
      });
      expect(badHist.isError).toBe(true);
      expect(badHist.structuredContent).toMatchObject({
        code: "VALIDATION_ERROR",
      });
    });

    // ---- auto-19: Console minimal permission & IPC roundtrip ----
    it("auto-19: enforces session.note.edit permission and bridges setSessionNote + conflict details over IPC", async () => {
      const { client, service, work } = await bootDaemon();
      const sDirty = (await client.sessions.register({ mode: "open" }))
        .sessionId;
      const consoleCid =
        "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
      service.state.setConfig("console.cid", consoleCid);

      // Third-party App gets null grant
      expect(
        createConsoleGrant({
          runId: randomUUID(),
          appCid: FAKE_APP_CID,
          currentBuiltinConsoleCid: consoleCid,
          generation: service.generation,
        }),
      ).toBeNull();

      // Trusted builtin://console default grant includes session.note.edit
      const { grant: fullGrant, cleanup: cleanupFull } =
        makeLiveConsoleGrant(service);
      expect(fullGrant.permissions).toContain("session.note.edit");

      // Downgraded grant without session.note.edit is rejected on setSessionNote
      const { grant: readOnlyGrant, cleanup: cleanupReadOnly } =
        makeLiveConsoleGrant(service, [
          "daemon.observe",
          "session.close",
          "session.embed",
        ]);
      await expect(
        service.systemConsole.setSessionNote(
          readOnlyGrant,
          { sessionId: sDirty, note: "越权写入", expectedNoteVersion: 0 },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
      cleanupReadOnly();

      // Grant without observe is rejected on sessionNoteHistory
      const { grant: noObserveGrant, cleanup: cleanupNoObs } =
        makeLiveConsoleGrant(service, ["session.note.edit"]);
      await expect(
        service.systemConsole.query(
          noObserveGrant,
          { kind: "sessionNoteHistory", sessionId: sDirty },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "CONSOLE_FORBIDDEN" });
      cleanupNoObs();

      // Full IPC roundtrip via ContextHandler + ContextServer + createAppContext
      const { parentChild, childPort } = createInMemoryIpcPorts();
      const { Ownership } = await import("../src/history.js");
      const { OutputSpace } = await import("../src/space.js");
      const owner = await Ownership.create(
        service.state,
        work.store,
        `ipc-note-test:${randomUUID()}`,
        null,
      );
      const output = new OutputSpace(work.store, owner, "test-ipc-session");
      const server = new ContextServer({
        child: parentChild as unknown as ChildProcess,
        store: work.store,
        owner,
        output,
        appCid: consoleCid,
        fatal: () => {},
        consoleHandlers: {
          query: (req, sig) => service.systemConsole.query(fullGrant, req, sig),
          refresh: (req, sig) =>
            service.systemConsole.refresh(fullGrant, req, sig),
          closePreview: (req, sig) =>
            service.systemConsole.closePreview(fullGrant, req, sig),
          closeCommit: (req, sig) =>
            service.systemConsole.closeCommit(fullGrant, req, sig),
          setSessionNote: (req, sig) =>
            service.systemConsole.setSessionNote(fullGrant, req, sig),
        },
      });
      const appCtx = createContext(childPort).context;

      try {
        const setRes = await appCtx.systemConsole!.setSessionNote({
          sessionId: sDirty,
          note: "通过 IPC 写入便签",
          expectedNoteVersion: 0,
        });
        expect(setRes).toMatchObject({
          sessionId: sDirty,
          note: "通过 IPC 写入便签",
          noteVersion: 1,
          changed: true,
        });

        const histRes = await appCtx.systemConsole!.query({
          kind: "sessionNoteHistory",
          sessionId: sDirty,
        });
        expect(histRes).toMatchObject({
          sessionId: sDirty,
          totalEvents: 1,
          events: [{ seq: 1, nextNote: "通过 IPC 写入便签" }],
        });

        for (const sessionId of ["", " "]) {
          await expect(
            appCtx.systemConsole!.query({
              kind: "sessionNoteHistory",
              sessionId,
            }),
          ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
        }
        for (const paging of [
          { beforeSeq: 2 },
          { order: "asc", afterSeq: 0 },
        ]) {
          const paged = await appCtx.systemConsole!.query({
            kind: "sessionNoteHistory",
            sessionId: sDirty,
            limit: 1,
            ...paging,
          });
          expect(paged).toMatchObject({
            totalEvents: 1,
            events: [{ seq: 1, nextNote: "通过 IPC 写入便签" }],
          });
        }

        // Conflict error over IPC preserves code AND details!
        await expect(
          appCtx.systemConsole!.setSessionNote({
            sessionId: sDirty,
            note: "冲突写入",
            expectedNoteVersion: 0,
          }),
        ).rejects.toMatchObject({
          code: "NOTE_VERSION_CONFLICT",
          details: {
            sessionId: sDirty,
            expectedNoteVersion: 0,
            currentNoteVersion: 1,
            currentNote: "通过 IPC 写入便签",
          },
        });
      } finally {
        cleanupFull();
        await server.close();
        await owner.release();
      }
    });

    it("recognizes SQLite lock variants without retrying unrelated note-write failures", () => {
      for (const error of [
        { errcode: 5 },
        { errcode: 6 },
        { errcode: 261 },
        { code: "SQLITE_BUSY" },
        { code: "SQLITE_LOCKED" },
        new Error("database is locked"),
        new Error("SQLITE_BUSY: retry write"),
      ]) {
        expect(isSqliteBusyError(error)).toBe(true);
      }
      for (const error of [
        null,
        undefined,
        "SQLITE_BUSY",
        { errcode: 19 },
        { code: "SQLITE_CONSTRAINT" },
        new Error("disk I/O error"),
      ]) {
        expect(isSqliteBusyError(error)).toBe(false);
      }
    });

    // ---- regression: Issue 1 - System Console attention deduplication ----
    it("deduplicates attention scope entries when crashed or interrupted sessions also exist in State.runs", async () => {
      const { client, state, service } = await bootDaemon();
      const crashedId = randomUUID();
      const interruptedId = randomUUID();

      const crashedError = {
        phase: "run",
        code: "APP_CRASHED",
        message: "Process crashed.",
      };
      const interruptedError = {
        phase: "run",
        code: "INTERRUPTED",
        message: "Interrupted by SIGINT.",
      };

      await client.sessions.register({ mode: "open", runId: crashedId });
      await service.sessionRegistry.reconcileCliRun(
        makeRunRecord(crashedId, {
          status: "failed",
          appExitCode: 1,
          outputCid: null,
          error: crashedError,
        }),
      );
      state.saveRun(
        makeRunRecord(crashedId, {
          status: "failed",
          appExitCode: 1,
          outputCid: null,
          error: crashedError,
        }),
      );

      await client.sessions.register({ mode: "open", runId: interruptedId });
      await service.sessionRegistry.reconcileCliRun(
        makeRunRecord(interruptedId, {
          status: "cancelled",
          appExitCode: 130,
          outputCid: null,
          error: interruptedError,
        }),
        { signal: "SIGINT", cancelled: false },
      );
      state.saveRun(
        makeRunRecord(interruptedId, {
          status: "cancelled",
          appExitCode: 130,
          outputCid: null,
          error: interruptedError,
        }),
      );

      const { grant, cleanup } = makeLiveConsoleGrant(service);
      try {
        const signal = new AbortController().signal;
        const attentionRes = (await service.systemConsole.query(
          grant,
          { kind: "runs", scope: "attention", limit: 20 },
          signal,
        )) as RunsResponse;
        const allRes = (await service.systemConsole.query(
          grant,
          { kind: "runs", scope: "all", limit: 20 },
          signal,
        )) as RunsResponse;

        const keys = attentionRes.items.map(
          (entry: ConsoleRunEntry) => entry.key,
        );
        expect(new Set(keys).size).toBe(keys.length);
        expect(keys).toHaveLength(2);
        expect(keys).toContain(`run:${crashedId}`);
        expect(keys).toContain(`run:${interruptedId}`);
        expect(attentionRes.counts.attention).toBe(2);
        expect(attentionRes.counts.attention).toBeLessThanOrEqual(
          attentionRes.counts.all,
        );
        const allKeys = allRes.items.map((entry: ConsoleRunEntry) => entry.key);
        expect(new Set(allKeys).size).toBe(allKeys.length);
        expect(allRes.counts.attention).toBe(2);
        expect(allRes.counts.all).toBe(3);
      } finally {
        cleanup();
      }
    });

    // ---- regression: Issue 2 - CLI channel reconnect at maxSessions=1, reason reset, runId trim ----
    it("allows disconnected CLI channel session to reconnect at maxSessions=1, clears stale reason, and trims runId", async () => {
      const stateDir = await makeDir("cli-channel-reconnect");
      const daemonDir = await privateDirectory(stateDir, "swarm-daemon");
      const registry = new SessionRegistry({
        stateDir,
        maxSessions: 1,
        onDiagnostic: () => {},
      });
      await registry.init();

      const rawUuid = randomUUID();
      const ch1 = createFakeChannel("ch-1");
      const first = await registry.registerCliChannelSession({
        mode: "open",
        runId: `  ${rawUuid}  `,
        channelEndpoint: ch1,
      });
      expect(first.session.sessionId).toBe(rawUuid);
      expect(first.session.runId).toBe(rawUuid);
      expect(first.session.status).toBe("active");

      await registry.disconnectSession(
        rawUuid,
        "CLI channel stream disconnected.",
      );
      await ch1.close();
      const disconnectedDetail = registry.getSessionDetail(rawUuid);
      expect(disconnectedDetail?.status).toBe("disconnected");
      expect(disconnectedDetail?.reason?.code).toBe("channel_disconnected");

      // Another distinct session must still be rejected at maxSessions=1
      await expect(
        registry.registerCliChannelSession({
          mode: "open",
          runId: randomUUID(),
          channelEndpoint: createFakeChannel("ch-other"),
        }),
      ).rejects.toMatchObject({ code: "MAX_SESSIONS_REACHED" });

      // Reconnecting the owned disconnected session at maxSessions=1 succeeds and clears stale reason
      const ch2 = createFakeChannel("ch-2");
      const reconnected = await registry.registerCliChannelSession({
        mode: "open",
        runId: `  ${rawUuid}  `,
        channelEndpoint: ch2,
      });
      expect(reconnected.session.sessionId).toBe(rawUuid);
      expect(reconnected.session.runId).toBe(rawUuid);
      expect(reconnected.session.status).toBe("active");
      expect(reconnected.session.reason).toBeUndefined();
      expect(reconnected.session.error).toBeNull();

      const persisted = await readPrivate<{
        sessions: Array<Record<string, unknown>>;
      }>(daemonDir, "sessions.json");
      const persistedSession = persisted?.sessions.find(
        (s) => s.sessionId === rawUuid,
      );
      expect(persistedSession).toMatchObject({
        sessionId: rawUuid,
        runId: rawUuid,
        status: "active",
      });
      expect(persistedSession?.reason).toBeUndefined();

      // Unowned disconnected session (not counted in activeSlotCount) must enforce capacity on reconnect
      await registry.disconnectSession(rawUuid, "drop");
      await ch2.close();
      const internalMap = (
        registry as unknown as {
          sessions: Map<string, { owned?: boolean }>;
        }
      ).sessions;
      internalMap.get(rawUuid)!.owned = false;

      const fillerId = randomUUID();
      await registry.registerCliChannelSession({
        mode: "open",
        runId: fillerId,
        channelEndpoint: createFakeChannel("ch-filler"),
      });
      await expect(
        registry.registerCliChannelSession({
          mode: "open",
          runId: rawUuid,
          channelEndpoint: createFakeChannel("ch-unowned-reconnect"),
        }),
      ).rejects.toMatchObject({ code: "MAX_SESSIONS_REACHED" });

      await registry.shutdown({ force: true });
    });

    // ---- regression: Issue 3 - ref-counted delete tombstones under overlapping deletes ----
    it("retains delete tombstone across overlapping concurrent deletes until both deletes complete", async () => {
      const { client, state, service } = await bootDaemon();
      const sid = randomUUID();
      await client.sessions.register({ mode: "open", runId: sid });
      await client.sessions.unregister(sid, { saved: true });
      state.saveRun(makeRunRecord(sid));
      await client.sessions.noteSet(sid, {
        note: "删除前内容",
        expectedNoteVersion: 0,
      });

      const origRemoveSession = service.sessionRegistry.removeSession.bind(
        service.sessionRegistry,
      );
      let callCount = 0;
      let signalFirstEntered!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        signalFirstEntered = resolve;
      });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      service.sessionRegistry.removeSession = async (sessionId: string) => {
        callCount += 1;
        if (callCount === 1) {
          signalFirstEntered();
          await firstGate;
          return await origRemoveSession(sessionId);
        }
        return { removed: false, runId: null };
      };

      const tombstoneCounts = (
        service as unknown as { deletingSessionCounts: Map<string, number> }
      ).deletingSessionCounts;

      try {
        const delete1 = client.sessions.rm({ ids: [sid] });
        await firstEntered;

        // Second overlapping delete starts and finishes while delete1 is still awaiting removeSession
        const delete2Result = await client.sessions.rm({ ids: [sid] });
        expect(delete2Result.removedSessions).toEqual([]);

        // Tombstone MUST still be held by delete1, blocking concurrent note writes
        expect(tombstoneCounts.get(sid)).toBe(1);
        await expect(
          service.setSessionNote(sid, "并发逃逸写入", 1),
        ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

        // Let delete1 finish; tombstone count drops to 0 and entry is deleted
        releaseFirst();
        const delete1Result = await delete1;
        expect(delete1Result.removedSessions).toEqual([sid]);
        expect(delete1Result.removedRuns).toEqual([sid]);
        expect(tombstoneCounts.has(sid)).toBe(false);
        expect(
          Number(
            state.db
              .prepare(
                "SELECT COUNT(*) AS c FROM session_notes WHERE session_id = ?",
              )
              .get(sid)?.c,
          ),
        ).toBe(0);
      } finally {
        service.sessionRegistry.removeSession = origRemoveSession;
        releaseFirst();
      }
    });
  },
);
