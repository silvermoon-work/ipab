import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IpabAbiError } from "@ipab/app-protocol";
import {
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_MCP_CHANNEL_NAME,
  IPAB_STATIC_CHANNEL_NAME,
  IPAB_WEB_CHANNEL_NAME,
} from "@ipab/app-protocol/protocol";
import type { CliCommandContext } from "../src/cli/context.js";
import { runSessionCommand } from "../src/cli/session-commands.js";
import type { PreparedRun } from "../src/daemon-client.js";
import {
  SessionRegistry,
  startInProcessManagedApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import * as daemonModule from "../src/daemon.js";
import type {
  ContextServer,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "../src/ipc.js";
import { FAKE_APP_CID, FakeDownstreamApp } from "./daemon-mcp-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

class FakeChildProcess extends EventEmitter {
  pid = 51234;
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  sent: unknown[] = [];
  kills: Array<NodeJS.Signals | undefined> = [];

  send(frame: unknown, cb?: (err: Error | null) => void): boolean {
    this.sent.push(frame);
    cb?.(null);
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

function makeEndpoint(name: string): {
  readonly endpoint: KernelChannelEndpoint;
  readonly triggerClose: (reason?: string) => void;
} {
  let closed = false;
  const closeListeners = new Set<(reason?: string) => void>();
  const endpoint: KernelChannelEndpoint = {
    channelId: `ch-${name}-${randomUUID()}`,
    name,
    get closed() {
      return closed;
    },
    send: () => Promise.resolve(),
    onMessage: () => () => {},
    onClose: (listener) => {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close: (reason?: string) => {
      if (!closed) {
        closed = true;
        for (const listener of [...closeListeners]) {
          listener(reason);
        }
      }
      return Promise.resolve();
    },
  };
  return {
    endpoint,
    triggerClose: (reason?: string) => {
      void endpoint.close(reason);
    },
  };
}

function makePrepared(
  origin: "exec" | "open",
  runId = `run-${randomUUID()}`,
): PreparedRun {
  return {
    runId,
    origin,
    appCid: FAKE_APP_CID,
    entryPath: resolve(".test-work", "fake-entry.cjs"),
    argv: [],
    supportedSchemas: [],
    logConfig: { enabled: false },
  };
}

function createMockRunHostWithContextServer(): {
  readonly runHost: SessionRunHost;
  readonly getChannels: () => ReadonlyMap<string, KernelChannelHandler>;
  readonly getContextServerClosed: () => boolean;
} {
  let capturedChannels: ReadonlyMap<string, KernelChannelHandler> = new Map();
  let contextServerClosed = false;
  const runHost: SessionRunHost = {
    prepareRun: (params) =>
      Promise.resolve(makePrepared(params.origin, `run-${randomUUID()}`)),
    runIpc: () => Promise.resolve(null),
    finishRun: () =>
      Promise.resolve({
        exitCode: 0,
        record: { status: "succeeded", outputCid: null } as never,
      }),
    cancelRun: () =>
      Promise.resolve({
        exitCode: 130,
        record: { status: "cancelled", outputCid: null } as never,
      }),
    attachContextServer: (_runId, _child, options) => {
      capturedChannels = options.channels ?? new Map();
      const fakeServer = {
        supportsShutdownNegotiation: true,
        hasActivatedOpenSession: false,
        requestShutdown: () => Promise.resolve(null),
        cancelShutdown: () => {},
        close: () => {
          contextServerClosed = true;
          return Promise.resolve();
        },
      };
      return fakeServer as unknown as ContextServer;
    },
  };
  return {
    runHost,
    getChannels: () => capturedChannels,
    getContextServerClosed: () => contextServerClosed,
  };
}

describe(
  "managed exec Web readiness channel (ipab.web/v1)",
  { tags: ["mock"] },
  () => {
    it("resolves Web readiness before any browser connection and keeps session alive after one-shot channel close", async () => {
      const stateDir = await makeTempDir("web-ready-ok");
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      const fakeChild = new FakeChildProcess();
      const openedUrls: Array<{
        readonly url: string;
        readonly kind: string | undefined;
      }> = [];

      const registry = new SessionRegistry({
        stateDir,
        runHost,
        startupTimeoutMs: 2_000,
        getDaemonPort: () => 41000,
        openBrowserUrl: (url, kind) => {
          openedUrls.push({ url, kind });
        },
        startManagedApp: (prepared, opts) => {
          const managed = startInProcessManagedApp(runHost, prepared, {
            ...opts,
            daemonPort: 41000,
            spawnChild: () => fakeChild as unknown as ChildProcess,
          });
          // Announce Web readiness asynchronously before any browser opens
          queueMicrotask(() => {
            const webHandler = getChannels().get(IPAB_WEB_CHANNEL_NAME);
            expect(webHandler).toBeDefined();
            const { endpoint, triggerClose } = makeEndpoint(
              IPAB_WEB_CHANNEL_NAME,
            );
            void Promise.resolve(
              webHandler!.onOpen(endpoint, {
                appCid: FAKE_APP_CID,
                metadata: { port: 43210 },
                signal: new AbortController().signal,
              }),
            ).then(() => {
              // Closing the one-shot handle after ACK must NOT disconnect the session
              triggerClose("web_ready_acknowledged");
            });
          });
          return managed;
        },
      });
      cleanups.push(async () => {
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        await registry.shutdown({ force: true }).catch(() => {});
      });

      const launched = await registry.execSession({
        app: FAKE_APP_CID,
        openBrowser: false,
      });

      expect(launched.reused).toBe(false);
      expect(launched.session.status).toBe("active");
      expect(launched.session.webUrl).toBe("http://127.0.0.1:43210/");
      expect(launched.session.viewUri).toBeNull();
      expect(launched.tools).toEqual([]);
      expect(launched.views).toEqual([]);
      expect(
        registry.getSessionBrowserHostPath(launched.session.sessionId),
      ).toBeNull();
      expect(
        registry.getSessionDetail(launched.session.sessionId)?.mcpUrl,
      ).toBeNull();
      expect(openedUrls).toHaveLength(0);

      // Session remains active after the one-shot channel closed
      const inspected = await registry.inspectSession(
        launched.session.sessionId,
      );
      expect(inspected.session.status).toBe("active");
      expect(inspected.session.webUrl).toBe("http://127.0.0.1:43210/");
    });

    it("rejects invalid metadata, daemon port collision, duplicate Web, and competing MCP announcements while keeping auxiliary channels working", async () => {
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      const fakeChild = new FakeChildProcess();
      const auxOpened: string[] = [];
      const extraChannels = new Map<string, KernelChannelHandler>([
        [
          IPAB_EMBED_CHANNEL_NAME,
          {
            onOpen() {
              auxOpened.push(IPAB_EMBED_CHANNEL_NAME);
            },
          },
        ],
        [
          IPAB_STATIC_CHANNEL_NAME,
          {
            onOpen() {
              auxOpened.push(IPAB_STATIC_CHANNEL_NAME);
            },
          },
        ],
      ]);

      const managed = startInProcessManagedApp(runHost, makePrepared("exec"), {
        sessionId: "sess-web-guards",
        daemonPort: 45555,
        graceMs: 200,
        onDiagnostic: () => {},
        extraChannels,
        spawnChild: () => fakeChild as unknown as ChildProcess,
      });
      cleanups.push(async () => {
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        await managed.exited;
      });

      const webHandler = getChannels().get(IPAB_WEB_CHANNEL_NAME)!;
      const mcpHandler = getChannels().get(IPAB_MCP_CHANNEL_NAME)!;
      expect(webHandler).toBeDefined();
      expect(mcpHandler).toBeDefined();

      // Invalid metadata payloads never settle readiness
      const invalidPayloads: ReadonlyArray<
        Readonly<Record<string, unknown>> | undefined
      > = [
        undefined,
        {},
        { port: 0 },
        { port: 65536 },
        { port: "43210" },
        { port: 43210, host: "127.0.0.1" },
        { port: 45555 }, // daemon's own port
      ];
      for (const metadata of invalidPayloads) {
        const { endpoint } = makeEndpoint(IPAB_WEB_CHANNEL_NAME);
        expect(() =>
          webHandler.onOpen(endpoint, {
            appCid: FAKE_APP_CID,
            ...(metadata !== undefined ? { metadata } : {}),
            signal: new AbortController().signal,
          }),
        ).toThrow(IpabAbiError);
      }

      // Aborted signal is rejected without claiming readiness
      const aborted = new AbortController();
      aborted.abort();
      expect(() =>
        webHandler.onOpen(makeEndpoint(IPAB_WEB_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          metadata: { port: 43211 },
          signal: aborted.signal,
        }),
      ).toThrow(/inactive or cancelled/);

      // Auxiliary channels work before and after Web claim
      await getChannels()
        .get(IPAB_STATIC_CHANNEL_NAME)!
        .onOpen(makeEndpoint(IPAB_STATIC_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          signal: new AbortController().signal,
        });

      // Valid announcement claims primary Web interface once
      const first = makeEndpoint(IPAB_WEB_CHANNEL_NAME);
      await webHandler.onOpen(first.endpoint, {
        appCid: FAKE_APP_CID,
        metadata: { port: 43211 },
        signal: new AbortController().signal,
      });
      first.triggerClose("web_ready_acknowledged");

      const readyResult = await managed.ready;
      expect(readyResult).toEqual({
        version: 1,
        interfaces: { web: { url: "http://127.0.0.1:43211/" } },
      });

      // Duplicate Web announcement after one-shot close is rejected
      let duplicateErr: unknown;
      try {
        await webHandler.onOpen(makeEndpoint(IPAB_WEB_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          metadata: { port: 43212 },
          signal: new AbortController().signal,
        });
      } catch (err) {
        duplicateErr = err;
      }
      expect(duplicateErr).toBeInstanceOf(IpabAbiError);
      expect((duplicateErr as IpabAbiError).code).toBe("CHANNEL_ALREADY_OPEN");

      // Competing MCP announcement after Web is rejected
      let competingErr: unknown;
      try {
        await mcpHandler.onOpen(makeEndpoint(IPAB_MCP_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          signal: new AbortController().signal,
        });
      } catch (err) {
        competingErr = err;
      }
      expect(competingErr).toBeInstanceOf(IpabAbiError);
      expect((competingErr as IpabAbiError).code).toBe("CHANNEL_FORBIDDEN");

      // Auxiliary embed channel still works after Web claim
      await getChannels()
        .get(IPAB_EMBED_CHANNEL_NAME)!
        .onOpen(makeEndpoint(IPAB_EMBED_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          signal: new AbortController().signal,
        });
      expect(auxOpened).toEqual([
        IPAB_STATIC_CHANNEL_NAME,
        IPAB_EMBED_CHANNEL_NAME,
      ]);
    });

    it("rejects competing Web announcement after MCP and duplicate MCP announcements", async () => {
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      const fakeChild = new FakeChildProcess();

      const managed = startInProcessManagedApp(runHost, makePrepared("exec"), {
        sessionId: "sess-mcp-first",
        daemonPort: 45555,
        graceMs: 200,
        onDiagnostic: () => {},
        spawnChild: () => fakeChild as unknown as ChildProcess,
      });
      cleanups.push(async () => {
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        await managed.exited;
      });

      const webHandler = getChannels().get(IPAB_WEB_CHANNEL_NAME)!;
      const mcpHandler = getChannels().get(IPAB_MCP_CHANNEL_NAME)!;

      const mcpEndpoint = makeEndpoint(IPAB_MCP_CHANNEL_NAME).endpoint;
      await mcpHandler.onOpen(mcpEndpoint, {
        appCid: FAKE_APP_CID,
        signal: new AbortController().signal,
      });
      const readyResult = await managed.ready;
      expect(readyResult).toMatchObject({ kind: "channel" });

      let dupMcpErr: unknown;
      try {
        await mcpHandler.onOpen(makeEndpoint(IPAB_MCP_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          signal: new AbortController().signal,
        });
      } catch (err) {
        dupMcpErr = err;
      }
      expect(dupMcpErr).toBeInstanceOf(IpabAbiError);
      expect((dupMcpErr as IpabAbiError).code).toBe("CHANNEL_ALREADY_OPEN");

      let competingWebErr: unknown;
      try {
        await webHandler.onOpen(makeEndpoint(IPAB_WEB_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          metadata: { port: 43222 },
          signal: new AbortController().signal,
        });
      } catch (err) {
        competingWebErr = err;
      }
      expect(competingWebErr).toBeInstanceOf(IpabAbiError);
      expect((competingWebErr as IpabAbiError).code).toBe("CHANNEL_FORBIDDEN");
    });

    it("does not enable ipab.web/v1 in open mode even if supplied via extraChannels", () => {
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      const fakeChild = new FakeChildProcess();

      const managed = startInProcessManagedApp(runHost, makePrepared("open"), {
        sessionId: "sess-open-no-web",
        graceMs: 200,
        onDiagnostic: () => {},
        extraChannels: new Map([
          [
            IPAB_WEB_CHANNEL_NAME,
            {
              onOpen() {},
            },
          ],
        ]),
        spawnChild: () => fakeChild as unknown as ChildProcess,
      });
      cleanups.push(async () => {
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        await managed.exited;
      });

      expect(getChannels().has(IPAB_WEB_CHANNEL_NAME)).toBe(false);
      expect(getChannels().has(IPAB_MCP_CHANNEL_NAME)).toBe(true);
    });

    it("rejects late announcements after cancellation or exit and preserves timeout and batch exit", async () => {
      // 1. Late announcement after cancellation never publishes readiness or revives child
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      const fakeChild = new FakeChildProcess();
      const managed = startInProcessManagedApp(runHost, makePrepared("exec"), {
        sessionId: "sess-cancelled",
        graceMs: 200,
        onDiagnostic: () => {},
        spawnChild: () => fakeChild as unknown as ChildProcess,
      });
      let readySettled = false;
      void managed.ready.then(
        () => {
          readySettled = true;
        },
        () => {
          readySettled = true;
        },
      );

      // Stdout/stderr Web URL logs never trigger readiness
      fakeChild.stdout.emit(
        "data",
        Buffer.from("Web App URL: http://127.0.0.1:49999/\n"),
      );
      fakeChild.stderr.emit(
        "data",
        Buffer.from("Web App URL: http://127.0.0.1:49999/\n"),
      );
      await Promise.resolve();
      expect(readySettled).toBe(false);

      const closePromise = managed.close({
        cancel: true,
        reason: "startup timed out",
      });
      expect(fakeChild.kills).toContain("SIGTERM");

      const webHandler = getChannels().get(IPAB_WEB_CHANNEL_NAME)!;
      let lateErr: unknown;
      try {
        await webHandler.onOpen(makeEndpoint(IPAB_WEB_CHANNEL_NAME).endpoint, {
          appCid: FAKE_APP_CID,
          metadata: { port: 49999 },
          signal: new AbortController().signal,
        });
      } catch (err) {
        lateErr = err;
      }
      expect(lateErr).toBeInstanceOf(IpabAbiError);
      expect((lateErr as IpabAbiError).code).toBe("OPERATION_ABORTED");

      fakeChild.exitCode = 1;
      fakeChild.emit("close", 1, null);
      await closePromise;

      // 2. Batch exec exit-before-channel still resolves kind: "exited"
      const batchHost = createMockRunHostWithContextServer();
      const batchChild = new FakeChildProcess();
      const batchManaged = startInProcessManagedApp(
        batchHost.runHost,
        makePrepared("exec"),
        {
          sessionId: "sess-batch",
          graceMs: 200,
          onDiagnostic: () => {},
          spawnChild: () => batchChild as unknown as ChildProcess,
        },
      );
      batchChild.exitCode = 0;
      batchChild.emit("exit", 0, null);
      batchChild.emit("close", 0, null);
      expect(await batchManaged.ready).toEqual({
        kind: "exited",
        code: 0,
        signal: null,
      });
      expect((await batchManaged.exited).exitCode).toBe(0);

      // 3. Startup timeout cleans up a silent Web child that never announces
      const stateDir = await makeTempDir("web-ready-timeout");
      const silentHost = createMockRunHostWithContextServer();
      const silentChild = new FakeChildProcess();
      const registry = new SessionRegistry({
        stateDir,
        runHost: silentHost.runHost,
        startupTimeoutMs: 60,
        startManagedApp: (prepared, opts) => {
          const app = startInProcessManagedApp(silentHost.runHost, prepared, {
            ...opts,
            spawnChild: () => silentChild as unknown as ChildProcess,
          });
          // Simulate child exiting promptly after receiving SIGTERM on timeout
          const origKill = silentChild.kill.bind(silentChild);
          silentChild.kill = (sig?: NodeJS.Signals) => {
            const ok = origKill(sig);
            queueMicrotask(() => {
              silentChild.exitCode = 1;
              silentChild.emit("close", 1, null);
            });
            return ok;
          };
          return app;
        },
      });
      cleanups.push(async () => {
        await registry.shutdown({ force: true });
      });

      await expect(
        registry.execSession({ app: FAKE_APP_CID, openBrowser: false }),
      ).rejects.toThrow(/timed out/i);
      expect(registry.listSessions()).toHaveLength(0);
    });

    it("enforces single browser ownership for fresh and reused Web sessions and logs opener errors", async () => {
      const stateDir = await makeTempDir("web-browser-owner");
      const { runHost, getChannels } = createMockRunHostWithContextServer();
      runHost.resolveExecAppReference = () => Promise.resolve(FAKE_APP_CID);
      runHost.readExecAppSessionPolicy = () => Promise.resolve(true);

      const fakeChild = new FakeChildProcess();
      const opens: Array<{
        readonly url: string;
        readonly kind: string | undefined;
      }> = [];
      const diagnostics: string[] = [];
      let throwOnOpen = false;

      const registry = new SessionRegistry({
        stateDir,
        runHost,
        startupTimeoutMs: 2_000,
        isProcessAlive: () => true,
        getDaemonPort: () => 41000,
        onDiagnostic: (text) => {
          diagnostics.push(text);
        },
        openBrowserUrl: (url, kind) => {
          opens.push({ url, kind });
          if (throwOnOpen) {
            throw new Error("opener failed");
          }
        },
        startManagedApp: (prepared, opts) => {
          const managed = startInProcessManagedApp(runHost, prepared, {
            ...opts,
            daemonPort: 41000,
            spawnChild: () => fakeChild as unknown as ChildProcess,
          });
          queueMicrotask(() => {
            const webHandler = getChannels().get(IPAB_WEB_CHANNEL_NAME)!;
            void webHandler.onOpen(
              makeEndpoint(IPAB_WEB_CHANNEL_NAME).endpoint,
              {
                appCid: FAKE_APP_CID,
                metadata: { port: 43250 },
                signal: new AbortController().signal,
              },
            );
          });
          return managed;
        },
      });
      cleanups.push(async () => {
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        await registry.shutdown({ force: true }).catch(() => {});
      });

      // Fresh Web launch with openBrowser: true opens once with kind "web-app"
      const first = await registry.execSession({
        app: FAKE_APP_CID,
        openBrowser: true,
      });
      expect(first.reused).toBe(false);
      expect(first.session.webUrl).toBe("http://127.0.0.1:43250/");
      expect(opens).toEqual([
        { url: "http://127.0.0.1:43250/", kind: "web-app" },
      ]);

      // Reuse with openBrowser: false does not open
      const second = await registry.execSession({
        app: FAKE_APP_CID,
        openBrowser: false,
      });
      expect(second.reused).toBe(true);
      expect(opens).toHaveLength(1);

      // Reuse with openBrowser: true opens via the same validated opener (and survives opener throw)
      throwOnOpen = true;
      const third = await registry.execSession({
        app: FAKE_APP_CID,
        openBrowser: true,
      });
      expect(third.reused).toBe(true);
      expect(opens).toHaveLength(2);
      expect(
        diagnostics.some((d) =>
          d.includes("Failed to open browser URL: opener failed"),
        ),
      ).toBe(true);

      // Verify MCP downstream path still passes kind "daemon-session"
      const mcpDownstream = new FakeDownstreamApp();
      const mcpStateDir = await makeTempDir("mcp-browser-owner");
      const mcpOpens: Array<{
        readonly url: string;
        readonly kind: string | undefined;
      }> = [];
      const mcpHost = createMockRunHostWithContextServer();
      const mcpChild = new FakeChildProcess();
      const mcpRegistry = new SessionRegistry({
        stateDir: mcpStateDir,
        runHost: mcpHost.runHost,
        startupTimeoutMs: 2_000,
        getDaemonPort: () => 41001,
        openBrowserUrl: (url, kind) => {
          mcpOpens.push({ url, kind });
        },
        createDownstreamClientFromChannel: () =>
          Promise.resolve(mcpDownstream.asClient()),
        startManagedApp: (prepared, opts) => {
          const managed = startInProcessManagedApp(mcpHost.runHost, prepared, {
            ...opts,
            daemonPort: 41001,
            spawnChild: () => mcpChild as unknown as ChildProcess,
          });
          queueMicrotask(() => {
            const mcpHandler = mcpHost
              .getChannels()
              .get(IPAB_MCP_CHANNEL_NAME)!;
            void mcpHandler.onOpen(
              makeEndpoint(IPAB_MCP_CHANNEL_NAME).endpoint,
              {
                appCid: FAKE_APP_CID,
                signal: new AbortController().signal,
              },
            );
          });
          return managed;
        },
      });
      cleanups.push(async () => {
        mcpChild.exitCode = 0;
        mcpChild.emit("close", 0, null);
        await mcpRegistry.shutdown({ force: true }).catch(() => {});
      });

      const mcpLaunched = await mcpRegistry.execSession({
        app: FAKE_APP_CID,
        openBrowser: true,
      });
      expect(mcpLaunched.session.webUrl).toBeNull();
      expect(mcpOpens).toHaveLength(1);
      expect(mcpOpens[0]?.kind).toBe("daemon-session");
      expect(mcpOpens[0]?.url).toContain(
        `http://127.0.0.1:41001/ui/sessions/${mcpLaunched.session.sessionId}`,
      );
    });

    it("routes CLI exec and session view live Web URLs through openWebAppUrl while keeping daemon UI strict", async () => {
      const openWebSpy = vi
        .spyOn(daemonModule, "openWebAppUrl")
        .mockImplementation(() => {});
      const openSessionSpy = vi
        .spyOn(daemonModule, "openBrowserSessionUrl")
        .mockImplementation(() => {});

      const makeCliCtx = (overrides: {
        path: string;
        first: string;
        options?: Record<string, unknown>;
        client: Record<string, unknown>;
      }) => {
        const errLines: string[] = [];
        const emitted: Array<{ payload: unknown; text: string }> = [];
        const ctx = {
          parsed: {
            path: overrides.path,
            positional: [overrides.first],
            options: overrides.options ?? {},
            flags: { json: false },
          },
          io: {
            tty: false,
            out: () => {},
            err: (line: string) => errLines.push(line),
            confirm: vi.fn(() => Promise.resolve(true)),
          },
          env: {},
          client: overrides.client,
          emit: (payload: unknown, text: string) => {
            emitted.push({ payload, text });
          },
          registeredSwarms: [],
          resolveSwarm: (ref: string) => ref,
          items: [],
          value: () => "",
          selection: () => ({
            effectiveCurrent: null,
            savedCurrent: null,
            source: "default",
          }),
          selectedSwarm: undefined,
          requireSwarm: () => "local",
          explicitRefresh: undefined,
          first: overrides.first,
          second: undefined,
        } as unknown as CliCommandContext;
        return { ctx, errLines, emitted };
      };

      // 1. CLI exec live Web session (default browser open) -> openWebAppUrl with daemon excludePort
      const execLive = makeCliCtx({
        path: "exec",
        first: FAKE_APP_CID,
        client: {
          resolveEndpoint: vi.fn(() => Promise.resolve({ port: 41000 })),
          sessions: {
            exec: vi.fn(() =>
              Promise.resolve({
                session: {
                  sessionId: "sess-cli-web",
                  runId: "sess-cli-web",
                  status: "active",
                  appCid: FAKE_APP_CID,
                  webUrl: "http://127.0.0.1:43299/",
                  viewUri: null,
                },
                reused: false,
                tools: [],
                views: [],
                browserHostPath: null,
              }),
            ),
          },
        },
      });
      await runSessionCommand(execLive.ctx);
      expect(openWebSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:43299/",
        {},
        { excludePort: 41000 },
      );
      expect(openSessionSpy).not.toHaveBeenCalled();

      // 2. CLI exec --no-browser suppresses opener
      openWebSpy.mockClear();
      const execNoBrowser = makeCliCtx({
        path: "exec",
        first: FAKE_APP_CID,
        options: { "no-browser": true },
        client: execLive.ctx.client as unknown as Record<string, unknown>,
      });
      await runSessionCommand(execNoBrowser.ctx);
      expect(openWebSpy).not.toHaveBeenCalled();
      expect(openSessionSpy).not.toHaveBeenCalled();

      // 3. CLI session view on live exec Web session -> openWebAppUrl with daemon excludePort
      const viewWeb = makeCliCtx({
        path: "session view",
        first: "sess-cli-web",
        client: {
          resolveEndpoint: vi.fn(() => Promise.resolve({ port: 41000 })),
          sessions: {
            view: vi.fn(() =>
              Promise.resolve({
                sessionId: "sess-cli-web",
                mode: "exec",
                status: "active",
                webUrl: "http://127.0.0.1:43299/",
                browserHostPath: null,
              }),
            ),
          },
        },
      });
      await runSessionCommand(viewWeb.ctx);
      expect(openWebSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:43299/",
        {},
        { excludePort: 41000 },
      );

      // 4. CLI session view on daemon browserHostPath -> strict openBrowserSessionUrl
      openWebSpy.mockClear();
      openSessionSpy.mockClear();
      const viewDaemonUi = makeCliCtx({
        path: "session view",
        first: "sess-cli-mcp",
        client: {
          resolveEndpoint: vi.fn(() => Promise.resolve({ port: 41000 })),
          sessions: {
            view: vi.fn(() =>
              Promise.resolve({
                sessionId: "sess-cli-mcp",
                mode: "exec",
                status: "active",
                webUrl: null,
                browserHostPath: "/ui/sessions/sess-cli-mcp?token=abcdef",
              }),
            ),
          },
        },
      });
      await runSessionCommand(viewDaemonUi.ctx);
      expect(openSessionSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:41000/ui/sessions/sess-cli-mcp?token=abcdef",
        {},
      );
      expect(openWebSpy).not.toHaveBeenCalled();

      // 5. CLI session view on non-exec mode with webUrl stays on strict openBrowserSessionUrl
      openSessionSpy.mockClear();
      const viewNonExec = makeCliCtx({
        path: "session view",
        first: "sess-cli-open",
        client: {
          sessions: {
            view: vi.fn(() =>
              Promise.resolve({
                sessionId: "sess-cli-open",
                mode: "open",
                status: "active",
                webUrl: "http://127.0.0.1:41000/ui/sessions/sess-cli-open",
                browserHostPath: null,
              }),
            ),
          },
        },
      });
      await runSessionCommand(viewNonExec.ctx);
      expect(openSessionSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:41000/ui/sessions/sess-cli-open",
        {},
      );

      // 6. Opener error emits warning without throwing
      openWebSpy.mockImplementationOnce(() => {
        throw new Error("cannot open browser");
      });
      const viewWarn = makeCliCtx({
        path: "session view",
        first: "sess-cli-web",
        client: viewWeb.ctx.client as unknown as Record<string, unknown>,
      });
      await runSessionCommand(viewWarn.ctx);
      expect(
        viewWarn.errLines.some((line) =>
          line.includes("Warning: failed to open browser: cannot open browser"),
        ),
      ).toBe(true);
    });
  },
);
