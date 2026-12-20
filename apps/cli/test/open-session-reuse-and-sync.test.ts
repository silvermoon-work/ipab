import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { buildBundle } from "../src/authoring.js";
import { accountIdentity } from "../src/identity.js";
import {
  createDaemonBrowserHostHandler,
  renderBrowserHostHtml,
  UI_SESSION_COOKIE_NAME,
} from "../src/daemon-browser-host.js";
import { DaemonService } from "../src/daemon-api.js";
import { createSessionHostController } from "../src/daemon-mcp-shell.js";
import {
  SessionRegistry,
  type DownstreamMcpClient,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { DAEMON_STATIC_TOOLS } from "../src/daemon-mcp.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { State } from "../src/state.js";
import { app, content, schemaCar } from "./helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const NOTE_SCHEMA: BundleType = {
  schema: { type: "object" },
  contentType: "application/json",
};

function createMockOpenAppFixture(options?: {
  readonly delayMs?: number;
  readonly failLaunch?: boolean;
}) {
  const launches: Array<{
    sessionId: string;
    runId: string;
    appCid: string;
    targetCid: string | undefined;
    openBrowser: boolean | undefined;
    exit: (res: ManagedDaemonAppExit) => void;
  }> = [];

  const startManagedApp = (
    prepared: { runId: string; appCid: string; targetCid?: string },
    opts: { sessionId: string; openBrowser?: boolean },
  ): ManagedDaemonApp => {
    let resolveExit!: (exit: ManagedDaemonAppExit) => void;
    const exited = new Promise<ManagedDaemonAppExit>((r) => {
      resolveExit = r;
    });
    const entry = {
      sessionId: opts.sessionId,
      runId: prepared.runId,
      appCid: prepared.appCid,
      targetCid: prepared.targetCid,
      openBrowser: opts.openBrowser,
      exit: resolveExit,
    };
    launches.push(entry);

    const ready = (async () => {
      if (options?.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      if (options?.failLaunch) {
        throw new Error("Simulated app launch failure");
      }
      return {
        version: 1 as const,
        bundleCid: prepared.targetCid ?? prepared.appCid,
        appCid: prepared.appCid,
        interfaces: {
          mcp: {
            transport: "streamable-http" as const,
            url: `http://127.0.0.1:43210/mcp/${opts.sessionId}`,
          },
          web: { url: `http://127.0.0.1:43210/web/${opts.sessionId}` },
        },
      };
    })();

    return {
      pid: 90_000 + launches.length,
      ready,
      processExited: exited.then(({ code, signal }) => ({ code, signal })),
      exited,
      requestShutdown(params) {
        queueMicrotask(() => {
          resolveExit({
            code: 0,
            signal: null,
            exitCode: 0,
            cancelled: false,
            outputCid: prepared.targetCid ?? null,
          });
        });
        return Promise.resolve({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: params.requestId,
          decision: "accepted",
        });
      },
      async close() {
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: prepared.targetCid ?? null,
        });
        await exited;
      },
    };
  };

  const createDownstreamClient = (): Promise<DownstreamMcpClient> =>
    Promise.resolve({
      listTools: () =>
        Promise.resolve({
          tools: [
            {
              name: "update_note",
              description: "Update note",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: false },
            },
            {
              name: "finish",
              description: "Finish session",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        }),
      listResources: () =>
        Promise.resolve({
          resources: [
            {
              uri: "ui://note/editor",
              name: "Note Editor",
              mimeType: "text/html;profile=mcp-app",
            },
          ],
        }),
      callTool: ({ name }) =>
        Promise.resolve({
          content: [{ type: "text", text: `ok:${name}` }],
          structuredContent: { ok: true, tool: name },
        }),
      readResource: ({ uri }) =>
        Promise.resolve({
          contents: [
            {
              uri,
              mimeType: "text/html;profile=mcp-app",
              text: "<!doctype html><html><body>note</body></html>",
            },
          ],
        }),
      close: () => Promise.resolve(),
    });

  return { launches, startManagedApp, createDownstreamClient };
}

type SharedDaemonFixture = Awaited<
  ReturnType<typeof createSharedDaemonFixture>
>;

async function createSharedDaemonFixture() {
  const rootWork = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-reuse-shared-"),
  );
  const stateDir = join(rootWork, "state");
  const storeDir = join(rootWork, "store");
  const state = new State(stateDir);
  const store = new IpfsStore({
    backend: "local",
    dataDir: storeDir,
    singleProcessCoordination: true,
  });

  const note = await content(store, { title: "Hello" });
  const schemaCid = note.schema;
  const schemaEncoded = await encodeSchema(note.definition);
  const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);

  const appA = await app(store, `console.log("appA");`, supported);
  let appBCache: string | undefined;
  let standaloneAppCache: string | undefined;
  const createAppB = async (): Promise<string> => {
    appBCache ??= await app(store, `console.log("appB");`, supported);
    return appBCache;
  };
  const createStandaloneApp = async (): Promise<string> => {
    standaloneAppCache ??= await app(store, `console.log("standalone");`);
    return standaloneAppCache;
  };

  const api = await DaemonService.create({
    stateDir,
    state,
    store,
    env: { ...process.env, IPAB_NO_OPEN_BROWSER: "1" },
  });
  api.setDaemonPort(43210);

  // Bind note to ipab://local/demo/note and register appA for NOTE_SCHEMA
  const mcp = api.createMcpBackend();
  await mcp.bindingSet({
    schemaCid,
    appRef: appA,
    swarm: LOCAL_SWARM_URL,
  });
  await mcp.fsSet({
    target: "ipab://local/demo/note",
    cid: note.root,
  });

  const runHost = (
    api as unknown as { createSessionRunHost(): SessionRunHost }
  ).createSessionRunHost();

  return {
    rootWork,
    state,
    store,
    api,
    runHost,
    noteCid: note.root,
    schemaCid,
    appA,
    createAppB,
    createStandaloneApp,
    close: async () => {
      await api.close();
      await store.close();
      state.close();
      await rm(rootWork, { recursive: true, force: true }).catch(() => {});
    },
  };
}

let sharedFixture: SharedDaemonFixture | undefined;

async function setupDaemonApiForReuse(options?: {
  readonly delayMs?: number;
  readonly failLaunch?: boolean;
}) {
  const shared = sharedFixture;
  if (!shared) {
    throw new Error("Shared daemon fixture not initialized.");
  }
  const work = await makeTempDir("reuse");
  const fixture = createMockOpenAppFixture(options);
  const browserOpens: string[] = [];
  const alivePids = new Set<number>();
  const registry = new SessionRegistry({
    stateDir: work,
    runHost: shared.runHost,
    startManagedApp: (prepared, opts) => {
      const m = fixture.startManagedApp(prepared, opts);
      if (m.pid !== null) alivePids.add(m.pid);
      void m.exited.then(() => {
        if (m.pid !== null) alivePids.delete(m.pid);
      });
      return m;
    },
    createDownstreamClient: fixture.createDownstreamClient,
    isProcessAlive: (pid) => alivePids.has(pid),
    getDaemonPort: () => 43210,
    openBrowserUrl: (url) => {
      browserOpens.push(url);
    },
  });

  return {
    work,
    state: shared.state,
    store: shared.store,
    api: shared.api,
    registry,
    runHost: shared.runHost,
    noteCid: shared.noteCid,
    schemaCid: shared.schemaCid,
    appA: shared.appA,
    createAppB: shared.createAppB,
    createStandaloneApp: shared.createStandaloneApp,
    launches: fixture.launches,
    browserOpens,
    alivePids,
    close: async () => {
      await registry.shutdown();
    },
  };
}

async function writeLocalBundleDir(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, ".bundle.yaml"),
    `type: .bundle-type.yaml\nentry: data.json\ntitle: Local Note\ndescription: Local Note\n`,
  );
  await writeFile(join(dir, ".bundle-type.yaml"), JSON.stringify(NOTE_SCHEMA));
  await writeFile(join(dir, "data.json"), JSON.stringify({ title: text }));
}

describe(
  "Open Session Reuse, Coalescing & Event Sync",
  { tags: ["unit"] },
  () => {
    beforeAll(async () => {
      sharedFixture = await createSharedDaemonFixture();
    });

    afterAll(async () => {
      if (sharedFixture) {
        await sharedFixture.close();
        sharedFixture = undefined;
      }
    });

    it("TC-01: normalizes equivalent URI forms and reuses the active Open Session", async () => {
      const env = await setupDaemonApiForReuse();
      try {
        const first = await env.registry.openSession({
          target: "ipab://local/demo/note",
        });
        expect(first.reused).toBe(false);
        expect(first.session.bundleCid).toBe(env.noteCid);
        expect(first.session.appCid).toBe(env.appA);

        // Update revision via SDK report to verify it is preserved on reuse
        env.registry.reportOpenSessionMetadata(first.session.runId!, {
          sequence: 1,
          revision: 3,
          status: "open",
          inputCid: env.noteCid,
          lastSavedRevision: null,
          dirty: true,
          changedFromInput: true,
        });

        const second = await env.registry.openSession({
          target: "ipab://local/demo/note/",
        });
        expect(second.reused).toBe(true);
        expect(second.session.sessionId).toBe(first.session.sessionId);
        expect(second.session.pid).toBe(first.session.pid);
        expect(second.session.revision).toBe(3);

        const third = await env.registry.openSession({
          target: "/demo/note",
          swarm: "local",
        });
        expect(third.reused).toBe(true);
        expect(third.session.sessionId).toBe(first.session.sessionId);

        expect(env.launches).toHaveLength(1);
        expect(env.registry.listSessions()).toHaveLength(1);
      } finally {
        await env.close();
      }
    });

    it(
      "TC-02: reuses bare CID and unchanged local directory / .car snapshots independently",
      { timeout: 30_000 },
      async () => {
        const env = await setupDaemonApiForReuse();
        try {
          // 1. Bare CID
          const cid1 = await env.registry.openSession({ target: env.noteCid });
          const cid2 = await env.registry.openSession({ target: env.noteCid });
          expect(cid1.reused).toBe(false);
          expect(cid2.reused).toBe(true);
          expect(cid2.session.sessionId).toBe(cid1.session.sessionId);

          // 2. Local directory
          const localDir = join(env.work, "local-note");
          await writeLocalBundleDir(localDir, "v1");
          const dir1 = await env.registry.openSession({ target: localDir });
          const dir2 = await env.registry.openSession({
            target: `${localDir}${sep}`,
          });
          expect(dir1.reused).toBe(false);
          expect(dir2.reused).toBe(true);
          expect(dir2.session.sessionId).toBe(dir1.session.sessionId);
          expect(dir1.session.sessionId).not.toBe(cid1.session.sessionId);

          // 3. Local .car file
          const carPath = join(env.work, "note.car");
          await buildBundle(localDir, { output: carPath });
          const car1 = await env.registry.openSession({ target: carPath });
          const car2 = await env.registry.openSession({ target: carPath });
          expect(car1.reused).toBe(false);
          expect(car2.reused).toBe(true);
          expect(car2.session.sessionId).toBe(car1.session.sessionId);
          expect(car1.session.sessionId).not.toBe(dir1.session.sessionId);
          expect(car1.session.sessionId).not.toBe(cid1.session.sessionId);
        } finally {
          await env.close();
        }
      },
    );

    it("TC-03: does not reuse across different app, changed local snapshot, or finished/crashed/closing sessions", async () => {
      const env = await setupDaemonApiForReuse();
      try {
        const appB = await env.createAppB();
        // Different App
        const s1 = await env.registry.openSession({
          target: "ipab://local/demo/note",
          app: env.appA,
        });
        const s2 = await env.registry.openSession({
          target: "ipab://local/demo/note",
          app: appB,
        });
        expect(s2.reused).toBe(false);
        expect(s2.session.sessionId).not.toBe(s1.session.sessionId);

        // Local directory modified -> new snapshot CID
        const localDir = join(env.work, "mutable-note");
        await writeLocalBundleDir(localDir, "v1");
        const s3 = await env.registry.openSession({ target: localDir });
        await writeLocalBundleDir(localDir, "v2-changed");
        const s4 = await env.registry.openSession({ target: localDir });
        expect(s4.reused).toBe(false);
        expect(s4.session.sessionId).not.toBe(s3.session.sessionId);
        expect(s4.session.bundleCid).not.toBe(s3.session.bundleCid);

        // Finished session is not reused
        await env.registry.closeSession({
          sessionId: s1.session.sessionId,
          save: false,
        });
        const s5 = await env.registry.openSession({
          target: "ipab://local/demo/note",
          app: env.appA,
        });
        expect(s5.reused).toBe(false);
        expect(s5.session.sessionId).not.toBe(s1.session.sessionId);

        // Crashed session is not reused
        const s5Launch = env.launches.find(
          (l) => l.sessionId === s5.session.sessionId,
        )!;
        s5Launch.exit({
          code: 1,
          signal: null,
          exitCode: 1,
          cancelled: false,
          outputCid: null,
        });
        await new Promise((r) => setTimeout(r, 20));
        const s6 = await env.registry.openSession({
          target: "ipab://local/demo/note",
          app: env.appA,
        });
        expect(s6.reused).toBe(false);
        expect(s6.session.sessionId).not.toBe(s5.session.sessionId);
      } finally {
        await env.close();
      }
    });

    it("TC-04: honors newSession: true and excludes exec sessions from reuse", async () => {
      const env = await setupDaemonApiForReuse();
      try {
        const standaloneApp = await env.createStandaloneApp();
        const s1 = await env.registry.openSession({
          target: "ipab://local/demo/note",
        });
        const s2 = await env.registry.openSession({
          target: "ipab://local/demo/note",
          newSession: true,
        });
        expect(s2.reused).toBe(false);
        expect(s2.session.sessionId).not.toBe(s1.session.sessionId);

        const e1 = await env.registry.execSession({ app: standaloneApp });
        const e2 = await env.registry.execSession({ app: standaloneApp });
        expect(e1.session.mode).toBe("exec");
        expect(e2.session.mode).toBe("exec");
        expect(e2.session.sessionId).not.toBe(e1.session.sessionId);
      } finally {
        await env.close();
      }
    });

    it("TC-05a: coalesces concurrent opens into a single launch with no noisy run history", async () => {
      const env = await setupDaemonApiForReuse({ delayMs: 50 });
      try {
        const [a, b] = await Promise.all([
          env.registry.openSession({ target: "ipab://local/demo/note" }),
          env.registry.openSession({ target: "ipab://local/demo/note" }),
        ]);
        expect(a.session.sessionId).toBe(b.session.sessionId);
        expect([a.reused, b.reused].sort()).toEqual([false, true]);
        expect(env.launches).toHaveLength(1);

        const c = await env.registry.openSession({
          target: "ipab://local/demo/note",
        });
        expect(c.reused).toBe(true);
        expect(c.session.sessionId).toBe(a.session.sessionId);
        expect(env.launches).toHaveLength(1);
      } finally {
        await env.close();
      }
    });

    it("TC-05b: cleans up failed launch state and allows subsequent retry", async () => {
      // Failure cleanup allows subsequent retry
      let shouldFail = true;
      const failEnv = await setupDaemonApiForReuse();
      try {
        const retryRegistry = new SessionRegistry({
          stateDir: failEnv.work,
          runHost: failEnv.runHost,
          startManagedApp: (prepared, opts) => {
            if (shouldFail) {
              return {
                pid: null,
                ready: Promise.reject(new Error("boom")),
                processExited: Promise.resolve({ code: 1, signal: null }),
                exited: Promise.resolve({
                  code: 1,
                  signal: null,
                  exitCode: 1,
                  cancelled: true,
                  outputCid: null,
                }),
                close: () => Promise.resolve(),
              };
            }
            return {
              pid: 99999,
              ready: Promise.resolve({
                version: 1 as const,
                bundleCid: prepared.targetCid ?? prepared.appCid,
                appCid: prepared.appCid,
                interfaces: {
                  mcp: {
                    transport: "streamable-http" as const,
                    url: `http://127.0.0.1:43210/mcp/${opts.sessionId}`,
                  },
                },
              }),
              processExited: new Promise(() => {}),
              exited: new Promise(() => {}),
              close: () => Promise.resolve(),
            };
          },
          createDownstreamClient: () =>
            Promise.resolve({
              listTools: () => Promise.resolve({ tools: [] }),
              listResources: () => Promise.resolve({ resources: [] }),
              callTool: () => Promise.resolve({ content: [] }),
              readResource: () => Promise.resolve({ contents: [] }),
              close: () => Promise.resolve(),
            }),
          isProcessAlive: () => true,
        });

        try {
          await expect(
            retryRegistry.openSession({ target: "ipab://local/demo/note" }),
          ).rejects.toThrow("boom");

          shouldFail = false;
          const recovered = await retryRegistry.openSession({
            target: "ipab://local/demo/note",
          });
          expect(recovered.reused).toBe(false);
          expect(recovered.session.status).toBe("active");
        } finally {
          await retryRegistry.shutdown();
        }
      } finally {
        await failEnv.close();
      }
    });

    it("TC-06: merges attachedViewports, restores detached -> active, and honors caller openBrowser", async () => {
      const env = await setupDaemonApiForReuse();
      try {
        const s1 = await env.registry.openSession(
          { target: "ipab://local/demo/note", openBrowser: false },
          "mcp-vp-1",
        );
        expect(s1.reused).toBe(false);
        expect(env.browserOpens).toHaveLength(0);

        await env.registry.onViewportDisconnected("mcp-vp-1");
        expect(env.registry.snapshotSession(s1.session.sessionId)?.status).toBe(
          "detached",
        );

        // CLI reuses with openBrowser: true
        const cliReuse = await env.registry.openSession({
          target: "ipab://local/demo/note",
          openBrowser: true,
        });
        expect(cliReuse.reused).toBe(true);
        expect(cliReuse.session.sessionId).toBe(s1.session.sessionId);
        expect(cliReuse.session.status).toBe("active");
        expect(env.browserOpens).toHaveLength(1);

        // Second MCP client reuses with openBrowser: false
        const mcpReuse = await env.registry.openSession(
          { target: "ipab://local/demo/note", openBrowser: false },
          "mcp-vp-2",
        );
        expect(mcpReuse.reused).toBe(true);
        expect(env.browserOpens).toHaveLength(1);
        expect(
          env.registry.snapshotSession(s1.session.sessionId)?.attachedViewports,
        ).toContain("mcp-vp-2");
      } finally {
        await env.close();
      }
    });

    it("TC-10: Browser Host SSE enforces auth/origin and pushes monotonic session_state events", async () => {
      const env = await setupDaemonApiForReuse();
      const server = createServer((req, res) => {
        void handler(req, res);
      });
      let port = 0;
      const handler = createDaemonBrowserHostHandler(env.registry, {
        getPort: () => port,
      });

      try {
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            resolve();
          });
        });
        port = (server.address() as AddressInfo).port;

        const opened = await env.registry.openSession({
          target: "ipab://local/demo/note",
        });
        const sid = opened.session.sessionId;
        const token = env.registry.getSessionUiToken(sid)!;

        // Unauthenticated request rejected with 401
        const unauth = await fetch(
          `http://127.0.0.1:${port}/ui/sessions/${sid}/events`,
        );
        expect(unauth.status).toBe(401);

        // Invalid Origin rejected with 403
        const badOrigin = await fetch(
          `http://127.0.0.1:${port}/ui/sessions/${sid}/events`,
          {
            headers: {
              origin: "http://evil.example",
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          },
        );
        expect(badOrigin.status).toBe(403);

        // Authenticated SSE stream receives monotonic events
        const controller = new AbortController();
        const sseRes = await fetch(
          `http://127.0.0.1:${port}/ui/sessions/${sid}/events`,
          {
            headers: {
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
            signal: controller.signal,
          },
        );
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get("content-type")).toContain(
          "text/event-stream",
        );

        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const received: Array<{
          eventSeq: number;
          status: string;
          revision: number | null;
          targetBaseCid: string | null;
        }> = [];

        const readUntil = async (count: number) => {
          while (received.length < count) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value as Uint8Array, {
              stream: true,
            });
            const frames = buffer.split("\n\n");
            buffer = frames.pop()!;
            for (const frame of frames) {
              const dataLine = frame
                .split("\n")
                .find((l) => l.startsWith("data: "));
              if (dataLine) {
                received.push(
                  JSON.parse(dataLine.slice(6)) as {
                    eventSeq: number;
                    status: string;
                    revision: number | null;
                    targetBaseCid: string | null;
                  },
                );
              }
            }
          }
        };

        // Initial snapshot
        await readUntil(1);
        // Revision update
        env.registry.reportOpenSessionMetadata(opened.session.runId!, {
          sequence: 1,
          revision: 1,
          status: "open",
          inputCid: env.noteCid,
          lastSavedRevision: null,
          dirty: true,
          changedFromInput: true,
        });
        await readUntil(2);
        expect(received[1]!.revision).toBe(1);
        expect(received[1]!.eventSeq).toBeGreaterThan(received[0]!.eventSeq);

        // Target save update
        env.registry.notifyOpenTargetSaved(opened.session.runId!, env.appA);
        await readUntil(3);
        expect(received[2]!.targetBaseCid).toBe(env.appA);
        expect(received[2]!.eventSeq).toBeGreaterThan(received[1]!.eventSeq);

        // Terminal finish (emits closing then finished)
        await env.registry.closeSession({ sessionId: sid, save: false });
        while (!received.some((e) => e.status === "finished")) {
          await readUntil(received.length + 1);
        }
        const last = received[received.length - 1]!;
        expect(last.status).toBe("finished");
        controller.abort();

        // Verify Browser Host HTML includes SSE wiring
        const html = renderBrowserHostHtml({
          sessionId: sid,
          nonce: "testnonce",
          viewToken: "vt",
          mode: "open",
          status: "active",
          target: "ipab://local/demo/note",
          views: [],
          activeViewUri: null,
        });
        expect(html).toContain(`/ui/sessions/${sid}/events`);
        expect(html).toContain("ui/notifications/session-updated");
      } finally {
        server.close();
        await env.close();
      }
    });

    it("TC-11: session_ui_wait wakes on updates, handles custom apps without reportOpenSession, and MCP Shell forwards notifications", async () => {
      const env = await setupDaemonApiForReuse();
      try {
        const s1 = await env.registry.openSession({
          target: "ipab://local/demo/note",
        });
        const seq0 = env.registry.getSessionStateEvent(
          s1.session.sessionId,
        )!.eventSeq;

        // 1. Long-poll wakes immediately on SDK report
        const waitPromise = env.registry.waitForSessionEvent(
          s1.session.sessionId,
          seq0,
          5_000,
        );
        setTimeout(() => {
          env.registry.reportOpenSessionMetadata(s1.session.runId!, {
            sequence: 1,
            revision: 2,
            status: "open",
            inputCid: env.noteCid,
            lastSavedRevision: null,
            dirty: true,
            changedFromInput: true,
          });
        }, 20);
        const woken = await waitPromise;
        expect(woken.changed).toBe(true);
        expect(woken.event.eventSeq).toBeGreaterThan(seq0);
        expect(woken.event.revision).toBe(2);

        // 2. Behind afterSeq returns immediately
        const immediate = await env.registry.waitForSessionEvent(
          s1.session.sessionId,
          seq0,
          5_000,
        );
        expect(immediate.changed).toBe(true);
        expect(immediate.event.eventSeq).toBe(woken.event.eventSeq);

        // 3. Short timeout returns changed: false without throwing
        const timedOut = await env.registry.waitForSessionEvent(
          s1.session.sessionId,
          woken.event.eventSeq,
          50,
        );
        expect(timedOut.changed).toBe(false);

        // 4. Custom app without reportOpenSession: non-readonly tools/call still increments eventSeq
        const seqBeforeCustom = timedOut.event.eventSeq;
        const customWait = env.registry.waitForSessionEvent(
          s1.session.sessionId,
          seqBeforeCustom,
          5_000,
        );
        await env.registry.callTool(s1.session.sessionId, "update_note", {});
        const customWoken = await customWait;
        expect(customWoken.changed).toBe(true);
        expect(customWoken.event.eventSeq).toBeGreaterThan(seqBeforeCustom);

        // 5. MCP Shell controller runs session_ui_wait loop and forwards ui/notifications/session-updated
        const outerMessages: Array<Record<string, unknown>> = [];
        const innerMessages: Array<Record<string, unknown>> = [];
        const outerParent = {
          postMessage: vi.fn((msg: unknown) => {
            outerMessages.push(msg as Record<string, unknown>);
          }),
        };
        const innerWin = {
          postMessage: vi.fn((msg: unknown) => {
            innerMessages.push(msg as Record<string, unknown>);
          }),
        };
        const controller = createSessionHostController({
          outerParent,
          innerFrame: {
            contentWindow: innerWin,
            setSrcdoc: vi.fn(),
          },
        });
        const startPromise = controller.start();
        const initReq = outerMessages[0]!;
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            id: initReq.id,
            result: { hostContext: {}, hostCapabilities: {} },
          },
          outerParent,
        );
        await startPromise;

        // Built-in session results explicitly authorize Shell routing.
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              content: [],
              _meta: { "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: "s1",
                viewUri: "ui://note/editor",
              },
            },
          },
          outerParent,
        );
        const fetchReq = outerMessages.find(
          (m) =>
            m.method === "tools/call" &&
            (m.params as { name?: string } | undefined)?.name ===
              "session_ui_fetch",
        )!;
        expect(fetchReq).toBeDefined();
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            id: fetchReq.id,
            result: {
              content: [],
              structuredContent: {
                html: "<html></html>",
                viewUri: "ui://note/editor",
              },
            },
          },
          outerParent,
        );
        await new Promise((r) => setTimeout(r, 10));

        // Inner iframe finishes handshake -> triggers session_ui_wait loop
        controller.handleMessage(
          { jsonrpc: "2.0", method: "ui/notifications/initialized" },
          innerWin,
        );
        await new Promise((r) => setTimeout(r, 10));
        const waitReq = outerMessages.find(
          (m) =>
            m.method === "tools/call" &&
            (m.params as { name?: string } | undefined)?.name ===
              "session_ui_wait",
        );
        expect(waitReq).toBeDefined();

        // Reply with terminal update -> forwards ui/notifications/session-updated & stops loop
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            id: waitReq!.id,
            result: {
              content: [],
              structuredContent: {
                sessionId: "s1",
                eventSeq: 5,
                changed: true,
                status: "finished",
                revision: 2,
                targetBaseCid: env.noteCid,
                saved: true,
                outputCid: env.noteCid,
                error: null,
              },
            },
          },
          outerParent,
        );
        await new Promise((r) => setTimeout(r, 20));
        const forwarded = innerMessages.find(
          (m) => m.method === "ui/notifications/session-updated",
        );
        expect(forwarded).toBeDefined();
        expect(forwarded!.params).toMatchObject({
          sessionId: "s1",
          eventSeq: 5,
          status: "finished",
          revision: 2,
        });

        // Verify no second session_ui_wait was issued after terminal status
        const waitCalls = outerMessages.filter(
          (m) =>
            m.method === "tools/call" &&
            (m.params as { name?: string } | undefined)?.name ===
              "session_ui_wait",
        );
        expect(waitCalls).toHaveLength(1);
        controller.dispose();

        // Verify DAEMON_STATIC_TOOLS exposes session_ui_wait as app-only tool
        const waitTool = DAEMON_STATIC_TOOLS.find(
          (t) => t.name === "session_ui_wait",
        );
        expect(waitTool).toBeDefined();
        expect(
          (waitTool?._meta as { ui?: { visibility?: string[] } } | undefined)
            ?.ui?.visibility,
        ).toEqual(["app"]);
      } finally {
        await env.close();
      }
    });
  },
);

describe(
  "Open document target reuse across local & loopback Hub (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "BUG-014 & BUG-015: normalizes Hub relative paths, encoded Hub URIs, detached reuse, and ipfs:// CIDs to one launch",
      { timeout: 60_000 },
      async () => {
        const root = await makeTempDir("reuse-hub-d1");
        const ownerHome = join(root, "owner-home");
        const memberHome = join(root, "member-home");
        const memberState = join(root, "member-state");
        const hubDir = join(root, "hub-data");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
        };
        const memberEnv: NodeJS.ProcessEnv = {
          HOME: memberHome,
          USERPROFILE: memberHome,
        };

        const ownerIdentity = await accountIdentity(ownerEnv, true);
        const initialized = await initHub({
          hubDir,
          name: "D1 Reuse Hub",
          ownerIdentity,
        });
        const hub = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
        });
        const service = await DaemonService.create({
          stateDir: memberState,
          env: memberEnv,
        });

        try {
          const mcp = service.createMcpBackend();
          const joined = await service.hubManager.join({
            url: hub.url,
            owner: initialized.owner,
            name: "Member",
            alias: "team",
          });
          await hub.engine.reviewJoinRequest(initialized.owner, {
            requestId: joined.requestId,
            decision: "approve",
          });
          await service.hubManager.connect({
            url: hub.url,
            owner: initialized.owner,
            alias: "team",
          });

          const store = await service.getStore();
          const note = await content(store, { title: "Hub Note" });
          const schemaCid = note.schema;
          const schemaEncoded = await encodeSchema(note.definition);
          const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
          const editorA = await app(store, "/* editor-a */", supported);
          const editorB = await app(store, "/* editor-b */", supported);

          await mcp.fsSet({
            target: "ipab://team/notes/a",
            cid: note.root,
          });
          await mcp.appSet({
            name: "editor",
            appRef: editorA,
            swarm: "team",
          });
          await mcp.bindingSet({
            schemaCid,
            appRef: editorA,
            swarm: "team",
          });

          const fixture = createMockOpenAppFixture();
          const alivePids = new Set<number>();
          const runHost = (
            service as unknown as { createSessionRunHost(): SessionRunHost }
          ).createSessionRunHost();
          const registry = new SessionRegistry({
            stateDir: join(root, "reg"),
            runHost,
            startManagedApp: (prepared, opts) => {
              const m = fixture.startManagedApp(prepared, opts);
              if (m.pid !== null) alivePids.add(m.pid);
              void m.exited.then(() => {
                if (m.pid !== null) alivePids.delete(m.pid);
              });
              return m;
            },
            createDownstreamClient: fixture.createDownstreamClient,
            isProcessAlive: (pid) => alivePids.has(pid),
            getDaemonPort: () => 43210,
          });

          try {
            // 1. Hub: ipab://team/notes/a, notes/a + swarm:"team", and notes/a + swarm:hub.url share ONE session
            const openUri = await registry.openSession(
              {
                target: "ipab://team/notes/a",
                app: "editor",
              },
              "vp-hub",
            );
            expect(openUri.reused).toBe(false);
            expect(openUri.session.target).toBe("ipab://team/notes/a");
            expect(openUri.session.bundleCid).toBe(note.root);

            const openRel = await registry.openSession({
              target: "notes/a",
              swarm: "team",
              swarmExplicit: true,
              app: "editor",
            });
            expect(openRel.reused).toBe(true);
            expect(openRel.session.sessionId).toBe(openUri.session.sessionId);

            const openByUrl = await registry.openSession({
              target: "notes/a",
              swarm: hub.url,
              app: "editor",
            });
            expect(openByUrl.reused).toBe(true);
            expect(openByUrl.session.sessionId).toBe(openUri.session.sessionId);

            // Detached reuse for Hub relative path
            await registry.onViewportDisconnected("vp-hub");
            expect(
              registry.snapshotSession(openUri.session.sessionId)?.status,
            ).toBe("detached");
            const openDetachedRel = await registry.openSession({
              target: "notes/a",
              swarm: "team",
              app: "editor",
            });
            expect(openDetachedRel.reused).toBe(true);
            expect(openDetachedRel.session.sessionId).toBe(
              openUri.session.sessionId,
            );
            expect(openDetachedRel.session.status).toBe("active");
            expect(fixture.launches).toHaveLength(1);

            // 2. Immutable CID: bare CID and ipfs://CID share one reuse key distinct from Hub named URI
            const openBare = await registry.openSession(
              {
                target: note.root,
                swarm: "team",
                app: editorA,
              },
              "vp-cid",
            );
            expect(openBare.reused).toBe(false);
            expect(openBare.session.sessionId).not.toBe(
              openUri.session.sessionId,
            );

            const openIpfs = await registry.openSession({
              target: `ipfs://${note.root}`,
              swarm: "team",
              app: editorA,
            });
            expect(openIpfs.reused).toBe(true);
            expect(openIpfs.session.sessionId).toBe(openBare.session.sessionId);

            // Detached reuse for ipfs://CID
            await registry.onViewportDisconnected("vp-cid");
            expect(
              registry.snapshotSession(openBare.session.sessionId)?.status,
            ).toBe("detached");
            const openIpfsDetached = await registry.openSession({
              target: `IPFS://${CID.parse(note.root).toV1().toString()}`,
              swarm: "team",
              app: editorA,
            });
            expect(openIpfsDetached.reused).toBe(true);
            expect(openIpfsDetached.session.sessionId).toBe(
              openBare.session.sessionId,
            );
            expect(openIpfsDetached.session.status).toBe("active");

            // Different editor does NOT reuse
            const openOtherApp = await registry.openSession({
              target: `ipfs://${note.root}`,
              swarm: "team",
              app: editorB,
            });
            expect(openOtherApp.reused).toBe(false);
            expect(openOtherApp.session.sessionId).not.toBe(
              openBare.session.sessionId,
            );
            expect(fixture.launches).toHaveLength(3);
          } finally {
            await registry.shutdown();
          }
        } finally {
          await service.close();
          await hub.close();
        }
      },
    );
  },
);
