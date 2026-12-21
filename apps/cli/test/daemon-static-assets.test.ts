import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import {
  createDaemonBrowserHostHandler,
  UI_RPC_HEADER_NAME,
  UI_SESSION_COOKIE_NAME,
} from "../src/daemon-browser-host.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { MCP_APPS_MIME_TYPE } from "../src/daemon-mcp-shell.js";
import {
  createKernelChannelTransport,
  SessionRegistry,
  type ManagedDaemonApp,
} from "../src/daemon-session-registry.js";
import {
  buildStaticAssetCsp,
  handleStaticAssetRequest,
  mimeTypeForAssetPath,
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
  resolveStaticAssetCspPolicy,
} from "../src/daemon-static-assets.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { State } from "../src/state.js";
import { privateDirectory } from "../src/swarm-files.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";
import { FAKE_BUNDLE_CID } from "./daemon-mcp-harness.js";

const TEST_WORK_ROOT = resolve(import.meta.dirname, "..", ".test-work");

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
  readonly bodyBytes: Buffer;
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
            bodyBytes,
            body: bodyBytes.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCookieValue(
  setCookie: string | string[] | undefined,
  name: string,
): string | null {
  const list = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  for (const header of list) {
    const first = header.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return null;
}

interface MockViewDef {
  readonly uri: string;
  readonly name: string;
  readonly html: string;
  readonly assetRoot?: string;
  readonly assetEntry?: string;
  readonly omitFromListMeta?: boolean;
}

interface MockAppInstance {
  readonly managed: ManagedDaemonApp;
  triggerExit(exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitCode: number;
    readonly cancelled: boolean;
  }): void;
}

async function createMockChannelApp(
  views: readonly MockViewDef[],
): Promise<MockAppInstance> {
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
    { name: "static-assets-test-app", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: "ping",
        description: "Ping test tool",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        ...(views[0] ? { _meta: { ui: { resourceUri: views[0].uri } } } : {}),
      },
    ],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: views.map((v) => {
      const uiMeta: Record<string, unknown> = {
        ...(!v.omitFromListMeta && v.assetRoot !== undefined
          ? { assetRoot: v.assetRoot }
          : {}),
        ...(!v.omitFromListMeta && v.assetEntry !== undefined
          ? { assetEntry: v.assetEntry }
          : {}),
      };
      return {
        uri: v.uri,
        name: v.name,
        mimeType: MCP_APPS_MIME_TYPE,
        ...(Object.keys(uiMeta).length > 0 ? { _meta: { ui: uiMeta } } : {}),
      };
    }),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, (req) => {
    const view = views.find((v) => v.uri === req.params.uri);
    if (!view) {
      throw new Error(`Unknown view: ${req.params.uri}`);
    }
    return {
      contents: [
        {
          uri: view.uri,
          mimeType: MCP_APPS_MIME_TYPE,
          text: view.html,
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              ...(view.assetRoot !== undefined
                ? { assetRoot: view.assetRoot }
                : {}),
              ...(view.assetEntry !== undefined
                ? { assetEntry: view.assetEntry }
                : {}),
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, () => ({
    content: [{ type: "text", text: "pong" }],
    structuredContent: { ok: true },
  }));

  await server.connect(createKernelChannelTransport(pair.serverSide));

  const managed: ManagedDaemonApp = {
    pid: process.pid,
    ready: Promise.resolve({
      kind: "channel",
      endpoint: pair.clientSide,
    }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
    requestShutdown(params) {
      queueMicrotask(() => {
        void pair.clientSide.close("closed");
        void server.close().catch(() => {});
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: null,
        });
      });
      return Promise.resolve({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: params.requestId,
        decision: "accepted",
      });
    },
    async close(opts) {
      await pair.clientSide.close("closed");
      await server.close().catch(() => {});
      resolveExit({
        code: opts?.cancel ? 130 : 0,
        signal: null,
        exitCode: opts?.cancel ? 130 : 0,
        cancelled: Boolean(opts?.cancel),
        outputCid: null,
      });
    },
    async kill() {
      await pair.clientSide.close("killed");
      await server.close().catch(() => {});
      resolveExit({
        code: null,
        signal: "SIGKILL",
        exitCode: 137,
        cancelled: false,
        outputCid: null,
      });
    },
  };

  return {
    managed,
    triggerExit(exit) {
      void pair.clientSide.close("exited");
      void server.close().catch(() => {});
      resolveExit({ ...exit, outputCid: null });
    },
  };
}

interface StaticAssetTestHarness {
  readonly stateDir: string;
  readonly store: IpfsStore;
  readonly service: DaemonService;
  readonly mcpServer: DaemonMcpServer;
  readonly endpoint: DaemonClientEndpointInfo;
  connectMcpClient(name?: string): Promise<Client>;
  installMockAppQueue(
    apps: ReadonlyMap<string, () => Promise<MockAppInstance>>,
  ): void;
  close(): Promise<void>;
}

const activeHarnesses: Array<{ close(): Promise<void> }> = [];

interface StaticAssetHarnessOptions {
  readonly maxStaticAssetBytes?: number;
  readonly serveHttp?: boolean;
  readonly afterStartupStep?: (
    step: "service" | "endpoint",
    workDir: string,
  ) => Promise<void>;
}

async function startStaticAssetHarness(
  options?: StaticAssetHarnessOptions,
): Promise<StaticAssetTestHarness> {
  await mkdir(TEST_WORK_ROOT, { recursive: true });
  const workDir = await mkdtemp(join(TEST_WORK_ROOT, "static-assets-"));
  const cleanups: Array<() => Promise<void>> = [];
  const own = (cleanup: () => Promise<void> | void) => {
    cleanups.push(async () => {
      await cleanup();
    });
  };
  own(() => rm(workDir, { recursive: true, force: true }));
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      // Startup can still acquire resources; wait before deleting its directory.
      await startup.catch(() => {});
      for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup().catch(() => {});
      }
    })();
    return closing;
  };
  activeHarnesses.push({ close });

  const startup = initializeStaticAssetHarness(workDir, own, close, options);
  try {
    return await startup;
  } catch (cause) {
    await close();
    throw cause;
  }
}

async function initializeStaticAssetHarness(
  workDir: string,
  own: (cleanup: () => Promise<void> | void) => void,
  close: () => Promise<void>,
  options?: StaticAssetHarnessOptions,
): Promise<StaticAssetTestHarness> {
  const stateDir = join(workDir, "state");
  const store = new IpfsStore({ dataDir: join(workDir, "store") });
  own(() => store.close());
  const env = { ...process.env, IPAB_NO_OPEN_BROWSER: "1" };
  const state = new State(stateDir, env);
  own(() => {
    state.close();
  });
  const service = await DaemonService.create({ stateDir, store, state, env });
  own(() => service.close());
  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });
  own(() => mcpServer.close());
  if (options?.serveHttp === false) {
    await privateDirectory(stateDir, "swarm-daemon");
  }
  await options?.afterStartupStep?.("service", workDir);

  let endpoint: DaemonClientEndpointInfo | undefined;
  if (options?.serveHttp !== false) {
    const closeDaemon = await serveDaemon(stateDir, {
      port: 0,
      onEndpoint: (info) => {
        endpoint = info;
        service.setDaemonPort(info.port);
      },
      apiHandler: createDaemonApiHandler(service),
      mcpHandler: createDaemonMcpHandler(mcpServer),
      browserHostHandler: createDaemonBrowserHostHandler(
        service.sessionRegistry,
        {
          ...(options?.maxStaticAssetBytes !== undefined
            ? { maxStaticAssetBytes: options.maxStaticAssetBytes }
            : {}),
        },
      ),
    });
    own(closeDaemon);
    if (!endpoint) {
      throw new Error("Daemon endpoint was not emitted.");
    }
    await options?.afterStartupStep?.("endpoint", workDir);
  }

  let runSeq = 0;
  const harness: StaticAssetTestHarness = {
    stateDir,
    store,
    service,
    mcpServer,
    get endpoint() {
      if (!endpoint) throw new Error("Static asset fixture HTTP is disabled.");
      return endpoint;
    },
    async connectMcpClient(name = "tc-client") {
      const readyEndpoint = harness.endpoint;
      const client = new Client({ name, version: "1.0.0" });
      own(() => client.close());
      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${String(readyEndpoint.port)}/mcp`),
        {
          requestInit: {
            headers: {
              authorization: `Bearer ${readyEndpoint.token}`,
            },
          },
        },
      );
      await client.connect(transport);
      return client;
    },
    installMockAppQueue(apps) {
      const regAny = service.sessionRegistry as unknown as {
        runHost: {
          resolveAppAssetsBundle?: (appCid: string) => Promise<unknown>;
          readAssetBundleFile?: (
            cid: string,
            relPath: string,
            opts?: { maxBytes?: number; signal?: AbortSignal },
          ) => Promise<unknown>;
          resolveOpenTarget?: (params: {
            target: string;
            appCid?: string;
          }) => Promise<unknown>;
          prepareRun: (params: {
            origin: "open" | "exec";
            target?: string;
            appCid?: string;
          }) => Promise<unknown>;
          runIpc: () => Promise<unknown>;
          finishRun: () => Promise<unknown>;
          cancelRun: () => Promise<unknown>;
        };
        startManagedAppFn?: (prepared: { appCid: string }) => ManagedDaemonApp;
        isProcessAlive: () => boolean;
      };
      const origResolve = regAny.runHost.resolveAppAssetsBundle;
      const origRead = regAny.runHost.readAssetBundleFile;
      const createdByApp = new Map<string, MockAppInstance[]>();

      regAny.isProcessAlive = () => true;
      regAny.runHost = {
        ...(origResolve ? { resolveAppAssetsBundle: origResolve } : {}),
        ...(origRead ? { readAssetBundleFile: origRead } : {}),
        resolveOpenTarget: (params) => {
          const appCid = params.appCid ?? [...apps.keys()][0]!;
          return Promise.resolve({
            reuseKey: `reuse:${params.target}:${appCid}`,
            kind: "cid",
            targetLabel: params.target,
            normalizedTarget: params.target,
            bundleCid: FAKE_BUNDLE_CID,
            appCid,
            swarmUrl: null,
            openTarget: null,
          });
        },
        prepareRun: async (params) => {
          const appCid = params.appCid ?? [...apps.keys()][0]!;
          const factory = apps.get(appCid);
          if (!factory) {
            throw new Error(`No mock app registered for appCid=${appCid}`);
          }
          const instance = await factory();
          const queue = createdByApp.get(appCid) ?? [];
          queue.push(instance);
          createdByApp.set(appCid, queue);
          return {
            runId: `run-${++runSeq}`,
            origin: params.origin,
            entryPath: "app.cjs",
            argv: [],
            appCid,
            targetCid: params.origin === "open" ? FAKE_BUNDLE_CID : null,
            logConfig: { enabled: false, stateDir, runId: `run-${runSeq}` },
          };
        },
        runIpc: () => Promise.resolve(null),
        finishRun: () =>
          Promise.resolve({ exitCode: 0, record: { outputCid: null } }),
        cancelRun: () =>
          Promise.resolve({ exitCode: 130, record: { outputCid: null } }),
      };
      regAny.startManagedAppFn = (prepared) => {
        const queue = createdByApp.get(prepared.appCid);
        const instance = queue?.shift();
        if (!instance) {
          throw new Error(
            `No prepared mock app instance for ${prepared.appCid}`,
          );
        }
        return instance.managed;
      };
    },
    close,
  };
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.close();
  }
});

describe(
  "TC-02..TC-08: Daemon Assets Bundle CID static hosting and Browser Host alignment",
  { tags: ["mock"], timeout: 30_000 },
  () => {
    it.each(["service", "endpoint"] as const)(
      "regression: cleans up an interrupted fixture after %s startup",
      async (step) => {
        let workDir: string | undefined;
        await expect(
          startStaticAssetHarness({
            async afterStartupStep(current, directory) {
              if (current !== step) return;
              workDir = directory;
              await expect(
                access(join(directory, "state", "state.sqlite")),
              ).resolves.toBeUndefined();
              if (step === "endpoint") {
                await expect(
                  access(
                    join(directory, "state", "swarm-daemon", "endpoint.json"),
                  ),
                ).resolves.toBeUndefined();
              }
              throw new Error("intentional fixture startup failure");
            },
          }),
        ).rejects.toThrow("intentional fixture startup failure");
        expect(workDir).toBeDefined();
        await expect(access(workDir!)).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    );

    it("regression: registered cleanup waits for in-flight fixture startup before deleting its directory", async () => {
      let entered!: () => void;
      let release!: () => void;
      const atService = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let workDir: string | undefined;
      const startup = startStaticAssetHarness({
        async afterStartupStep(step, directory) {
          if (step !== "service") return;
          workDir = directory;
          entered();
          await gate;
          throw new Error("intentional fixture startup failure");
        },
      });
      const failure = expect(startup).rejects.toThrow(
        "intentional fixture startup failure",
      );
      await atService;
      const registered = activeHarnesses.at(-1)!;
      let cleanupFinished = false;
      const cleanup = registered.close().then(() => {
        cleanupFinished = true;
      });
      await Promise.resolve();
      expect(cleanupFinished).toBe(false);
      await expect(access(workDir!)).resolves.toBeUndefined();
      release();
      await failure;
      await cleanup;
      expect(cleanupFinished).toBe(true);
      await expect(access(workDir!)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("TC-02: derives assetsBundleCids from resources/mcp, keeps active/detached exposed, handles concurrent sessions, and releases on terminal states", async () => {
      const h = await startStaticAssetHarness({ serveHttp: false });
      const mcpDir = await putUnixfsTree(h.store, {
        "viewer.html": "<!doctype html><html><body>viewer</body></html>",
      });
      const resourcesDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resourcesDir.cid, resourcesDir.bytes);
      const appCjsBytes = new TextEncoder().encode("module.exports = {};");
      const appCjsCid = CID.createV1(0x55, await sha256.digest(appCjsBytes));
      await h.store.put(appCjsCid, appCjsBytes);
      const ipabYamlBytes = new TextEncoder().encode("name: test-app\n");
      const ipabYamlCid = CID.createV1(
        0x55,
        await sha256.digest(ipabYamlBytes),
      );
      await h.store.put(ipabYamlCid, ipabYamlBytes);
      const appRoot = await encodeUnixfsDirectory([
        { Name: "app.cjs", Hash: appCjsCid, Tsize: appCjsBytes.byteLength },
        {
          Name: "ipab.yaml",
          Hash: ipabYamlCid,
          Tsize: ipabYamlBytes.byteLength,
        },
        {
          Name: "resources",
          Hash: resourcesDir.cid,
          Tsize: resourcesDir.bytes.byteLength,
        },
      ]);
      await h.store.put(appRoot.cid, appRoot.bytes);

      const appCid = appRoot.cid.toV1().toString();
      const assetsBundleCid = mcpDir.cid.toV1().toString();

      const instances: MockAppInstance[] = [];
      h.installMockAppQueue(
        new Map([
          [
            appCid,
            async () => {
              const inst = await createMockChannelApp([
                {
                  uri: "ui://tc02/main",
                  name: "Main",
                  html: "<!doctype html><body>viewer</body>",
                },
              ]);
              instances.push(inst);
              return inst;
            },
          ],
        ]),
      );

      const registry = h.service.sessionRegistry;

      // 1. Start S1 -> active
      const s1Res = await registry.execSession({ app: appCid }, "vp-1");
      const s1Id = s1Res.session.sessionId;
      expect(s1Res.session.status).toBe("active");
      expect(s1Res.session.assetsBundleCids).toEqual([assetsBundleCid]);
      expect(s1Res.session.assetsBundleCids).not.toContain(appCid);
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(true);
      expect(registry.hasActiveAssetBundleCid(appCid)).toBe(false);

      // 2. Detach S1 -> still exposed
      await registry.onViewportDisconnected("vp-1");
      expect(registry.snapshotSession(s1Id)?.status).toBe("detached");
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(true);

      // 3. Start S2 on same appCid, then gracefully close S1 -> S2 keeps CID exposed
      const s2Res = await registry.execSession({ app: appCid }, "vp-2");
      const s2Id = s2Res.session.sessionId;
      await registry.closeSession({ sessionId: s1Id });
      expect(registry.snapshotSession(s1Id)?.status).toBe("finished");
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(true);

      // 4a. Gracefully close last active session (finished) -> false
      await registry.closeSession({ sessionId: s2Id });
      expect(registry.snapshotSession(s2Id)?.status).toBe("finished");
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(false);

      // 4b. Interrupt via killSession (interrupted) -> false
      const s3Res = await registry.execSession({ app: appCid }, "vp-3");
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(true);
      await registry.killSession(s3Res.session.sessionId);
      expect(registry.snapshotSession(s3Res.session.sessionId)?.status).toBe(
        "interrupted",
      );
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(false);

      // 4c. Crash via unexpected non-zero exit (crashed) -> false
      const s4Res = await registry.execSession({ app: appCid }, "vp-4");
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(true);
      const s4Inst = instances.at(-1)!;
      s4Inst.triggerExit({
        code: 1,
        signal: null,
        exitCode: 1,
        cancelled: false,
      });
      await registry.waitForSessionExit(s4Res.session.sessionId);
      expect(registry.snapshotSession(s4Res.session.sessionId)?.status).toBe(
        "crashed",
      );
      expect(registry.hasActiveAssetBundleCid(assetsBundleCid)).toBe(false);
    });

    it("TC-03: resolves assetEntry and single-HTML fallback and emits frameUrl on session_open/exec/view/ui_fetch", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;

      // App A: explicit multi-view with main.html & detail.html
      const appAMcp = await putUnixfsTree(h.store, {
        "main.html": "<!doctype html><body>app-a-main</body>",
        "detail.html": "<!doctype html><body>app-a-detail</body>",
      });
      const appARoot = await putUnixfsTree(h.store, {
        "app.cjs": "module.exports = {};",
      });
      // Build full appA with resources/mcp properly linked
      const appARes = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: appAMcp.cid, Tsize: appAMcp.bytesLength },
      ]);
      await h.store.put(appARes.cid, appARes.bytes);
      const appA = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: appARes.cid,
          Tsize: appARes.bytes.byteLength,
        },
      ]);
      await h.store.put(appA.cid, appA.bytes);
      void appARoot;

      // App B: index.html without explicit assetEntry
      const appBMcp = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>app-b-index</body>",
        "extra.html": "<!doctype html><body>app-b-extra</body>",
      });
      const appBRes = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: appBMcp.cid, Tsize: appBMcp.bytesLength },
      ]);
      await h.store.put(appBRes.cid, appBRes.bytes);
      const appB = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: appBRes.cid,
          Tsize: appBRes.bytes.byteLength,
        },
      ]);
      await h.store.put(appB.cid, appB.bytes);

      // App C: sole non-index HTML viewer.html without explicit assetEntry
      const appCMcp = await putUnixfsTree(h.store, {
        "viewer.html": "<!doctype html><body>app-c-viewer</body>",
      });
      const appCRes = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: appCMcp.cid, Tsize: appCMcp.bytesLength },
      ]);
      await h.store.put(appCRes.cid, appCRes.bytes);
      const appC = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: appCRes.cid,
          Tsize: appCRes.bytes.byteLength,
        },
      ]);
      await h.store.put(appC.cid, appC.bytes);

      // App D1: no resources/mcp directory; App D2: multiple HTML files without index.html or assetEntry
      const appD1 = await putUnixfsTree(h.store, {
        "app.cjs": "module.exports = {};",
      });
      const appD2Mcp = await putUnixfsTree(h.store, {
        "a.html": "<!doctype html><body>a</body>",
        "b.html": "<!doctype html><body>b</body>",
      });
      const appD2Res = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: appD2Mcp.cid, Tsize: appD2Mcp.bytesLength },
      ]);
      await h.store.put(appD2Res.cid, appD2Res.bytes);
      const appD2 = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: appD2Res.cid,
          Tsize: appD2Res.bytes.byteLength,
        },
      ]);
      await h.store.put(appD2.cid, appD2.bytes);

      const appACid = appA.cid.toV1().toString();
      const appAMcpCid = appAMcp.cid.toV1().toString();
      const appBCid = appB.cid.toV1().toString();
      const appBMcpCid = appBMcp.cid.toV1().toString();
      const appCCid = appC.cid.toV1().toString();
      const appCMcpCid = appCMcp.cid.toV1().toString();
      const appD1Cid = appD1.cid.toV1().toString();
      const appD2Cid = appD2.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            appACid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://app-a/main",
                  name: "Main",
                  assetEntry: "resources/mcp/main.html",
                  html: "<!doctype html><body>app-a-main</body>",
                },
                {
                  uri: "ui://app-a/detail",
                  name: "Detail",
                  assetEntry: "detail.html",
                  html: "<!doctype html><body>app-a-detail</body>",
                },
              ]),
          ],
          [
            appBCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://app-b/main",
                  name: "Index",
                  html: "<!doctype html><body>app-b-index</body>",
                },
              ]),
          ],
          [
            appCCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://app-c/main",
                  name: "Viewer",
                  html: "<!doctype html><body>app-c-viewer</body>",
                },
              ]),
          ],
          [
            appD1Cid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://app-d1/main",
                  name: "InlineOnly",
                  html: "<!doctype html><body>inline-d1</body>",
                },
              ]),
          ],
          [
            appD2Cid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://app-d2/main",
                  name: "Ambiguous",
                  html: "<!doctype html><body>inline-d2</body>",
                },
              ]),
          ],
        ]),
      );

      const client = await h.connectMcpClient("tc03");

      // App A via session_open + session_view + session_ui_fetch
      const openA = await client.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID, app: appACid },
      });
      const scOpenA = openA.structuredContent as {
        sessionId: string;
        frameUrl?: string;
        webUrl?: string | null;
      };
      expect(scOpenA.frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${appAMcpCid}/main.html`,
      );
      expect("webUrl" in scOpenA).toBe(true);
      const mainFrame = await sendRawHttp({
        port,
        method: "GET",
        path: new URL(scOpenA.frameUrl!).pathname,
        headers: { host: `127.0.0.1:${String(port)}` },
      });
      expect(mainFrame.status).toBe(200);
      expect(mainFrame.body).toContain("app-a-main");

      const viewADetail = await client.callTool({
        name: "session_view",
        arguments: {
          sessionId: scOpenA.sessionId,
          viewUri: "ui://app-a/detail",
        },
      });
      expect(
        (viewADetail.structuredContent as { frameUrl?: string }).frameUrl,
      ).toBe(`http://127.0.0.1:${String(port)}/ui/r/${appAMcpCid}/detail.html`);

      const fetchADetail = await client.callTool({
        name: "session_ui_fetch",
        arguments: {
          sessionId: scOpenA.sessionId,
          viewUri: "ui://app-a/detail",
        },
      });
      expect(fetchADetail.structuredContent).toMatchObject({
        frameUrl: `http://127.0.0.1:${String(port)}/ui/r/${appAMcpCid}/detail.html`,
        mimeType: MCP_APPS_MIME_TYPE,
      });

      // App B (index.html auto-resolved)
      const execB = await client.callTool({
        name: "session_exec",
        arguments: { app: appBCid },
      });
      const scB = execB.structuredContent as {
        sessionId: string;
        frameUrl?: string;
      };
      expect(scB.frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${appBMcpCid}/index.html`,
      );
      const fetchB = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: scB.sessionId },
      });
      expect((fetchB.structuredContent as { frameUrl?: string }).frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${appBMcpCid}/index.html`,
      );

      // App C (sole viewer.html auto-resolved)
      const execC = await client.callTool({
        name: "session_exec",
        arguments: { app: appCCid },
      });
      const scC = execC.structuredContent as {
        sessionId: string;
        frameUrl?: string;
      };
      expect(scC.frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${appCMcpCid}/viewer.html`,
      );
      const viewC = await client.callTool({
        name: "session_view",
        arguments: { sessionId: scC.sessionId },
      });
      expect((viewC.structuredContent as { frameUrl?: string }).frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${appCMcpCid}/viewer.html`,
      );

      // App D1 (no resources/mcp) & App D2 (ambiguous multiple HTML without assetEntry)
      for (const [appCid, expectedHtml] of [
        [appD1Cid, "inline-d1"],
        [appD2Cid, "inline-d2"],
      ] as const) {
        const execD = await client.callTool({
          name: "session_exec",
          arguments: { app: appCid },
        });
        const scD = execD.structuredContent as {
          sessionId: string;
          frameUrl?: string;
        };
        expect(scD.frameUrl).toBeUndefined();

        const viewD = await client.callTool({
          name: "session_view",
          arguments: { sessionId: scD.sessionId },
        });
        expect(
          (viewD.structuredContent as { frameUrl?: string }).frameUrl,
        ).toBeUndefined();

        const fetchD = await client.callTool({
          name: "session_ui_fetch",
          arguments: { sessionId: scD.sessionId },
        });
        const scFetchD = fetchD.structuredContent as {
          frameUrl?: string;
          html: string;
        };
        expect(scFetchD.frameUrl).toBeUndefined();
        expect(scFetchD.html).toContain(expectedHtml);
      }
    }, 30_000);

    it("TC-04: serves directory root index.html, relative sub-resources with exact MIME types, HEAD with empty body, and 404 for missing entries", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;

      const wasmBytes = new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ]);
      const binBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

      const mcpDir1 = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>root-index</body>",
        "viewer.html": "<!doctype html><body>viewer-page</body>",
        assets: {
          "main.js": "export const x = 1;",
          "chunk.mjs": "export const y = 2;",
          "main.js.map": '{"version":3}',
          "raw.bin": binBytes,
        },
        styles: { "app.css": "body { color: red; }" },
        pkg: { "core.wasm": wasmBytes },
        icons: { "logo.svg": "<svg></svg>" },
        data: { "config.json": '{"ok":true}' },
      });
      const resDir1 = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir1.cid, Tsize: mcpDir1.bytesLength },
      ]);
      await h.store.put(resDir1.cid, resDir1.bytes);
      const app1 = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: resDir1.cid,
          Tsize: resDir1.bytes.byteLength,
        },
      ]);
      await h.store.put(app1.cid, app1.bytes);

      // Bundle without index.html
      const mcpDir2 = await putUnixfsTree(h.store, {
        "viewer.html": "<!doctype html><body>no-index</body>",
      });
      const resDir2 = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir2.cid, Tsize: mcpDir2.bytesLength },
      ]);
      await h.store.put(resDir2.cid, resDir2.bytes);
      const app2 = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: resDir2.cid,
          Tsize: resDir2.bytes.byteLength,
        },
      ]);
      await h.store.put(app2.cid, app2.bytes);

      const app1Cid = app1.cid.toV1().toString();
      const assetsCid1 = mcpDir1.cid.toV1().toString();
      const app2Cid = app2.cid.toV1().toString();
      const assetsCid2 = mcpDir2.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            app1Cid,
            () =>
              createMockChannelApp([
                { uri: "ui://t4/1", name: "One", html: "<html>1</html>" },
              ]),
          ],
          [
            app2Cid,
            () =>
              createMockChannelApp([
                { uri: "ui://t4/2", name: "Two", html: "<html>2</html>" },
              ]),
          ],
        ]),
      );

      await h.service.sessionRegistry.execSession({ app: app1Cid });
      await h.service.sessionRegistry.execSession({ app: app2Cid });

      const rootRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid1}/`,
        headers: { host: hostHeader },
      });
      expect(rootRes.status).toBe(200);
      expect(rootRes.body).toBe("<!doctype html><body>root-index</body>");
      expect(rootRes.headers["content-type"]).toBe("text/html; charset=utf-8");

      const expectations: Array<
        readonly [string, string, string | Uint8Array]
      > = [
        [
          "viewer.html",
          "text/html; charset=utf-8",
          "<!doctype html><body>viewer-page</body>",
        ],
        [
          "assets/main.js",
          "text/javascript; charset=utf-8",
          "export const x = 1;",
        ],
        [
          "assets/chunk.mjs",
          "text/javascript; charset=utf-8",
          "export const y = 2;",
        ],
        ["styles/app.css", "text/css; charset=utf-8", "body { color: red; }"],
        ["pkg/core.wasm", "application/wasm", wasmBytes],
        ["icons/logo.svg", "image/svg+xml", "<svg></svg>"],
        ["data/config.json", "application/json; charset=utf-8", '{"ok":true}'],
        [
          "assets/main.js.map",
          "application/json; charset=utf-8",
          '{"version":3}',
        ],
        ["assets/raw.bin", "application/octet-stream", binBytes],
      ];

      for (const [relPath, expectedMime, expectedContent] of expectations) {
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${assetsCid1}/${relPath}`,
          headers: { host: hostHeader },
        });
        expect(res.status, relPath).toBe(200);
        expect(res.headers["content-type"], relPath).toBe(expectedMime);
        if (typeof expectedContent === "string") {
          expect(res.body, relPath).toBe(expectedContent);
        } else {
          expect(new Uint8Array(res.bodyBytes), relPath).toEqual(
            expectedContent,
          );
        }
      }

      // HEAD requests match GET headers with 0-length body
      for (const subPath of ["/", "/assets/main.js"]) {
        const getRes = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${assetsCid1}${subPath}`,
          headers: { host: hostHeader },
        });
        const headRes = await sendRawHttp({
          port,
          method: "HEAD",
          path: `/ui/r/${assetsCid1}${subPath}`,
          headers: { host: hostHeader },
        });
        expect(headRes.status).toBe(200);
        expect(headRes.bodyBytes.byteLength).toBe(0);
        expect(headRes.headers["content-type"]).toBe(
          getRes.headers["content-type"],
        );
        expect(headRes.headers["cache-control"]).toBe(
          getRes.headers["cache-control"],
        );
        expect(headRes.headers["content-security-policy"]).toBe(
          getRes.headers["content-security-policy"],
        );
        expect(headRes.headers["access-control-allow-origin"]).toBe(
          getRes.headers["access-control-allow-origin"],
        );
      }

      // Missing file & bundle without index.html return 404
      const missingRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid1}/missing.js`,
        headers: { host: hostHeader },
      });
      expect(missingRes.status).toBe(404);

      const noIndexRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid2}/`,
        headers: { host: hostHeader },
      });
      expect(noIndexRes.status).toBe(404);
    });

    it("TC-05: enforces OPTIONS CORS preflight, 405 on write methods, immutable cache, and strict loopback CSP", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;
      const localhostHeader = `localhost:${String(port)}`;

      const mcpDir = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>ok</body>",
        assets: { "main.js": "export default 1;" },
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const app = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(app.cid, app.bytes);

      const otherMcpDir = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>other</body>",
      });
      const otherResDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: otherMcpDir.cid, Tsize: otherMcpDir.bytesLength },
      ]);
      await h.store.put(otherResDir.cid, otherResDir.bytes);
      const otherApp = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: otherResDir.cid,
          Tsize: otherResDir.bytes.byteLength,
        },
      ]);
      await h.store.put(otherApp.cid, otherApp.bytes);

      const appCid = app.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();
      const otherAppCid = otherApp.cid.toV1().toString();
      const otherAssetsCid = otherMcpDir.cid.toV1().toString();
      const expectedScope = `http://127.0.0.1:${String(port)}/ui/r/${assetsCid}/`;
      const expectedLocalhostScope = `http://localhost:${String(port)}/ui/r/${assetsCid}/`;
      const expectedOtherScope = `http://127.0.0.1:${String(port)}/ui/r/${otherAssetsCid}/`;
      const bareLoopbackOriginPattern = new RegExp(
        `http://127\\.0\\.0\\.1:${String(port)}(?:;|\\s|$)`,
      );
      const bareLocalhostOriginPattern = new RegExp(
        `http://localhost:${String(port)}(?:;|\\s|$)`,
      );

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                { uri: "ui://t5/main", name: "Main", html: "<html>ok</html>" },
              ]),
          ],
          [
            otherAppCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://t5/other",
                  name: "Other",
                  html: "<html>other</html>",
                },
              ]),
          ],
        ]),
      );
      await h.service.sessionRegistry.execSession({ app: appCid });
      await h.service.sessionRegistry.execSession({ app: otherAppCid });

      // 1. OPTIONS preflight with Origin: null
      const optRes = await sendRawHttp({
        port,
        method: "OPTIONS",
        path: `/ui/r/${assetsCid}/assets/main.js`,
        headers: {
          host: hostHeader,
          origin: "null",
          "access-control-request-method": "GET",
        },
      });
      expect(optRes.status).toBe(204);
      expect(optRes.headers["access-control-allow-origin"]).toBe("*");
      expect(optRes.headers["access-control-allow-methods"]).toBe(
        "GET, HEAD, OPTIONS",
      );
      expect(
        optRes.headers["access-control-allow-credentials"],
      ).toBeUndefined();

      // 2. Write methods -> 405 with Allow: GET, HEAD, OPTIONS
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        const res = await sendRawHttp({
          port,
          method,
          path: `/ui/r/${assetsCid}/index.html`,
          headers: { host: hostHeader },
        });
        expect(res.status, method).toBe(405);
        expect(res.headers.allow, method).toBe("GET, HEAD, OPTIONS");
        expect(res.headers["x-frame-options"]).toBe("DENY");
        expect(String(res.headers["content-security-policy"] ?? "")).toContain(
          "frame-ancestors 'none'",
        );
      }

      // 3. GET security & caching headers (127.0.0.1 Host, scoped to own CID prefix)
      for (const subPath of ["/index.html", "/assets/main.js"]) {
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${assetsCid}${subPath}`,
          headers: { host: hostHeader, origin: "null" },
        });
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe(
          "private, max-age=31536000, immutable",
        );
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(res.headers["access-control-allow-origin"]).toBe("*");
        expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
        expect(res.headers["x-frame-options"]).toBeUndefined();

        const csp = String(res.headers["content-security-policy"] ?? "");
        expect(csp).toContain("sandbox allow-scripts allow-forms;");
        expect(csp).not.toContain("allow-same-origin");
        expect(csp).not.toContain("frame-ancestors");
        expect(csp).not.toContain("'unsafe-eval'");
        expect(csp).not.toMatch(bareLoopbackOriginPattern);
        expect(csp).not.toContain(otherAssetsCid);
        expect(csp).toContain("default-src 'none';");
        expect(csp).toContain(
          `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${expectedScope};`,
        );
        expect(csp).toContain(`style-src 'unsafe-inline' ${expectedScope};`);
        expect(csp).toContain(`img-src data: blob: ${expectedScope};`);
        expect(csp).not.toContain("/ui/preview/");
        expect(csp).toContain(`font-src data: ${expectedScope};`);
        expect(csp).toContain(`media-src data: blob: ${expectedScope};`);
        expect(csp).toContain(`worker-src blob: ${expectedScope};`);
        expect(csp).toContain(`connect-src ${expectedScope};`);
        expect(csp).toContain("frame-src 'none';");
        expect(csp).toContain("object-src 'none';");
        expect(csp).toContain("base-uri 'none';");
        expect(csp).toContain("form-action 'none'");
      }

      // 4. GET with localhost Host header scopes CSP to localhost:<port>/ui/r/<canonicalCid>/
      const localhostRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid}/index.html`,
        headers: { host: localhostHeader, origin: "null" },
      });
      expect(localhostRes.status).toBe(200);
      const localhostCsp = String(
        localhostRes.headers["content-security-policy"] ?? "",
      );
      expect(localhostCsp).not.toMatch(bareLocalhostOriginPattern);
      expect(localhostCsp).not.toContain(otherAssetsCid);
      expect(localhostCsp).toContain(
        `img-src data: blob: ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).not.toContain("/ui/preview/");
      expect(localhostCsp).not.toContain("127.0.0.1");
      expect(localhostCsp).toContain(
        `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(`connect-src ${expectedLocalhostScope};`);
      expect(localhostCsp).toContain("frame-src 'none';");

      // 5. Cross-CID bundle emits CSP scoped exclusively to its own prefix
      const otherRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${otherAssetsCid}/index.html`,
        headers: { host: hostHeader },
      });
      expect(otherRes.status).toBe(200);
      const otherCsp = String(
        otherRes.headers["content-security-policy"] ?? "",
      );
      expect(otherCsp).not.toMatch(bareLoopbackOriginPattern);
      expect(otherCsp).not.toContain(assetsCid);
      expect(otherCsp).toContain(`connect-src ${expectedOtherScope};`);
    });

    it("TC-06: blocks undeclared/invalid CIDs, directory listing, traversal, invalid Host, oversized files, and post-close access", async () => {
      const h = await startStaticAssetHarness({ maxStaticAssetBytes: 1024 });
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;

      const mcpDir = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>ok</body>",
        "oversized.bin": new Uint8Array(2048).fill(0x41),
        assets: { "main.js": "export const a = 1;" },
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const appCjsBytes = new TextEncoder().encode("secret-server-code");
      const appCjsCid = CID.createV1(0x55, await sha256.digest(appCjsBytes));
      await h.store.put(appCjsCid, appCjsBytes);
      const ipabYamlBytes = new TextEncoder().encode("name: secret-app\n");
      const ipabYamlCid = CID.createV1(
        0x55,
        await sha256.digest(ipabYamlBytes),
      );
      await h.store.put(ipabYamlCid, ipabYamlBytes);
      const app = await encodeUnixfsDirectory([
        { Name: "app.cjs", Hash: appCjsCid, Tsize: appCjsBytes.byteLength },
        {
          Name: "ipab.yaml",
          Hash: ipabYamlCid,
          Tsize: ipabYamlBytes.byteLength,
        },
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(app.cid, app.bytes);

      const userDoc = await putUnixfsTree(h.store, {
        "secret.txt": "private-user-secret",
      });

      const appCid = app.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();
      const userDocCid = userDoc.cid.toV1().toString();
      const undeclaredCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("undeclared")),
      ).toString();

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                { uri: "ui://t6/main", name: "Main", html: "<html>ok</html>" },
              ]),
          ],
        ]),
      );
      const sessionRes = await h.service.sessionRegistry.execSession({
        app: appCid,
      });

      // 1. Whitelist isolation
      for (const blockedPath of [
        `/ui/r/${undeclaredCid}/index.html`,
        `/ui/r/not-a-valid-cid/index.html`,
        `/ui/r/${appCid}/app.cjs`,
        `/ui/r/${appCid}/ipab.yaml`,
        `/ui/r/${userDocCid}/secret.txt`,
      ]) {
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: blockedPath,
          headers: { host: hostHeader },
        });
        expect(res.status, blockedPath).toBe(404);
        expect(res.body).not.toContain("secret");
      }

      // 2. Directory listing forbidden
      for (const dirPath of [
        `/ui/r/${assetsCid}/assets`,
        `/ui/r/${assetsCid}/assets/`,
      ]) {
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: dirPath,
          headers: { host: hostHeader },
        });
        expect(res.status, dirPath).toBe(404);
        expect(res.body).not.toContain("main.js");
      }

      // 3. Traversal, encoded separators, backslashes, NUL, invalid percent encoding
      for (const badPath of [
        `/ui/r/${assetsCid}/../app.cjs`,
        `/ui/r/${assetsCid}/assets%2f..%2f..%2fapp.cjs`,
        `/ui/r/${assetsCid}/assets%5cmain.js`,
        `/ui/r/${assetsCid}/assets\\main.js`,
        `/ui/r/${assetsCid}/index.html%00.js`,
        `/ui/r/${assetsCid}/%E0%A4%A`,
      ]) {
        const res = await sendRawHttp({
          port,
          method: "GET",
          path: badPath,
          headers: { host: hostHeader },
        });
        expect([400, 404], badPath).toContain(res.status);
        expect(res.body).not.toContain("secret");
      }

      // 4. Invalid Host header -> 403
      const badHostRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid}/index.html`,
        headers: { host: "evil.example:1234" },
      });
      expect(badHostRes.status).toBe(403);

      // 5. Oversized file -> 413
      const oversizedRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid}/oversized.bin`,
        headers: { host: hostHeader },
      });
      expect(oversizedRes.status).toBe(413);

      // 6. Close session -> previously accessible path returns 404 immediately
      const beforeClose = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid}/index.html`,
        headers: { host: hostHeader },
      });
      expect(beforeClose.status).toBe(200);

      await h.service.sessionRegistry.closeSession({
        sessionId: sessionRes.session.sessionId,
      });

      const afterClose = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${assetsCid}/index.html`,
        headers: { host: hostHeader },
      });
      expect(afterClose.status).toBe(404);
    });

    it("TC-07: browser pseudo-host mounts /ui/r/:assetsBundleCid/ and switches tabs between multi-view entries", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;

      const mcpDir = await putUnixfsTree(h.store, {
        "main.html": "<!doctype html><body>MULTI-MAIN</body>",
        "detail.html": "<!doctype html><body>MULTI-DETAIL</body>",
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const app = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(app.cid, app.bytes);

      const appCid = app.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://multi/main",
                  name: "Main",
                  assetEntry: "main.html",
                  html: "<!doctype html><body>MULTI-MAIN</body>",
                },
                {
                  uri: "ui://multi/detail",
                  name: "Detail",
                  assetEntry: "detail.html",
                  html: "<!doctype html><body>MULTI-DETAIL</body>",
                },
              ]),
          ],
        ]),
      );

      const sessionRes = await h.service.sessionRegistry.execSession({
        app: appCid,
      });
      const sessionId = sessionRes.session.sessionId;
      const token = h.service.sessionRegistry.getSessionUiToken(sessionId)!;

      // 1. Load outer Browser Host page
      const pageRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/sessions/${sessionId}?token=${token}`,
        headers: { host: hostHeader },
      });
      expect(pageRes.status).toBe(200);
      expect(
        extractCookieValue(
          pageRes.headers["set-cookie"],
          UI_SESSION_COOKIE_NAME,
        ),
      ).toBe(token);

      // 2. Check <iframe id="app-frame"> sandbox and initial src
      const iframeMatch = /<iframe\s+id="app-frame"[^>]*>/i.exec(pageRes.body);
      expect(iframeMatch).not.toBeNull();
      const iframeTag = iframeMatch![0];
      expect(iframeTag).toContain('sandbox="allow-scripts allow-forms"');
      expect(iframeTag).not.toContain("allow-same-origin");

      const expectedMainPath = `/ui/r/${assetsCid}/main.html`;
      const expectedDetailPath = `/ui/r/${assetsCid}/detail.html`;
      expect(iframeTag).toContain(`src="${expectedMainPath}"`);
      expect(iframeTag).not.toContain(`/ui/sessions/${sessionId}/view`);

      // 3. Execute inline script in VM sandbox to verify clicking secondary tab switches frame.src
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/i.exec(
        pageRes.body,
      );
      expect(scriptMatch).not.toBeNull();

      class FakeButton {
        private readonly attrs: Record<string, string>;
        readonly classList = {
          active: false,
          toggle: (_name: string, force?: boolean) => {
            this.classList.active = Boolean(force);
          },
        };
        constructor(uri: string) {
          this.attrs = { "data-view-uri": uri };
        }
        getAttribute(name: string): string | null {
          return this.attrs[name] ?? null;
        }
      }

      const mainBtn = new FakeButton("ui://multi/main");
      const detailBtn = new FakeButton("ui://multi/detail");
      let tabsClickHandler: ((ev: { target: unknown }) => void) | undefined;
      const frameObj = {
        src: expectedMainPath,
        style: { minHeight: "" },
        contentWindow: { postMessage: () => {} },
      };
      const tabsEl = {
        addEventListener(type: string, fn: (ev: { target: unknown }) => void) {
          if (type === "click") tabsClickHandler = fn;
        },
        querySelectorAll: () => [mainBtn, detailBtn],
      };

      runInNewContext(scriptMatch![1]!, {
        URL,
        HTMLButtonElement: FakeButton,
        window: {
          location: {
            href: `http://127.0.0.1:${String(port)}/ui/sessions/${sessionId}?token=${token}`,
          },
          history: { replaceState: () => {} },
          matchMedia: () => ({ matches: false }),
          addEventListener: () => {},
        },
        document: {
          visibilityState: "hidden",
          getElementById(id: string) {
            if (id === "app-frame") return frameObj;
            if (id === "view-tabs") return tabsEl;
            return {
              textContent: "",
              classList: { add: () => {}, toggle: () => {} },
            };
          },
        },
        setInterval: () => 0,
        clearInterval: () => {},
        fetch: () =>
          Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({}),
          }),
      });

      expect(tabsClickHandler).toBeDefined();
      tabsClickHandler!({ target: detailBtn });
      expect(frameObj.src).toBe(expectedDetailPath);
      expect(detailBtn.classList.active).toBe(true);
      expect(mainBtn.classList.active).toBe(false);

      // 4. Fetch frame.src without Cookie and with Origin: null -> 200
      const mainRes = await sendRawHttp({
        port,
        method: "GET",
        path: expectedMainPath,
        headers: { host: hostHeader, origin: "null" },
      });
      expect(mainRes.status).toBe(200);
      expect(mainRes.body).toContain("MULTI-MAIN");

      const detailRes = await sendRawHttp({
        port,
        method: "GET",
        path: expectedDetailPath,
        headers: { host: hostHeader, origin: "null" },
      });
      expect(detailRes.status).toBe(200);
      expect(detailRes.body).toContain("MULTI-DETAIL");
    });

    it("TC-08: falls back to legacy /view when no assetsBundleCid exists and preserves control-plane Cookie/Origin/Header guards", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;
      const originHeader = `http://127.0.0.1:${String(port)}`;

      // Legacy app without resources/mcp
      const legacyApp = await putUnixfsTree(h.store, {
        "app.cjs": "module.exports = {};",
      });
      // Static app with resources/mcp
      const staticMcp = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>STATIC-OK</body>",
      });
      const staticRes = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: staticMcp.cid, Tsize: staticMcp.bytesLength },
      ]);
      await h.store.put(staticRes.cid, staticRes.bytes);
      const staticApp = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: staticRes.cid,
          Tsize: staticRes.bytes.byteLength,
        },
      ]);
      await h.store.put(staticApp.cid, staticApp.bytes);

      const legacyAppCid = legacyApp.cid.toV1().toString();
      const staticAppCid = staticApp.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            legacyAppCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://legacy/main",
                  name: "Legacy",
                  html: "<!doctype html><body>LEGACY-VIEW-HTML</body>",
                },
              ]),
          ],
          [
            staticAppCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://static/main",
                  name: "Static",
                  html: "<!doctype html><body>STATIC-OK</body>",
                },
              ]),
          ],
        ]),
      );

      const legacySession = await h.service.sessionRegistry.execSession({
        app: legacyAppCid,
      });
      const staticSession = await h.service.sessionRegistry.execSession({
        app: staticAppCid,
      });

      const legacyId = legacySession.session.sessionId;
      const legacyToken =
        h.service.sessionRegistry.getSessionUiToken(legacyId)!;

      // 1. Legacy session falls back to /ui/sessions/:id/view?... and serves 200
      const legacyPage = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/sessions/${legacyId}?token=${legacyToken}`,
        headers: { host: hostHeader },
      });
      expect(legacyPage.status).toBe(200);
      const srcMatch = /<iframe\s+id="app-frame"[^>]*\ssrc="([^"]+)"/i.exec(
        legacyPage.body,
      );
      expect(srcMatch).not.toBeNull();
      const legacyViewSrc = srcMatch![1]!.replaceAll("&amp;", "&");
      expect(legacyViewSrc).toContain(`/ui/sessions/${legacyId}/view?`);

      const legacyViewRes = await sendRawHttp({
        port,
        method: "GET",
        path: legacyViewSrc,
        headers: { host: hostHeader },
      });
      expect(legacyViewRes.status).toBe(200);
      expect(legacyViewRes.body).toContain("LEGACY-VIEW-HTML");

      // 2. Control-plane access matrix on S_static
      const staticId = staticSession.session.sessionId;
      const staticToken =
        h.service.sessionRegistry.getSessionUiToken(staticId)!;
      const rpcBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ping", arguments: {} },
      });

      // 2a. Sandboxed iframe perspective: no Cookie, Origin: null -> rejected (403)
      const nullOriginRpc = await sendRawHttp({
        port,
        method: "POST",
        path: `/ui/sessions/${staticId}/rpc`,
        headers: {
          host: hostHeader,
          origin: "null",
          "content-type": "application/json",
        },
        body: rpcBody,
      });
      expect([401, 403]).toContain(nullOriginRpc.status);

      const nullOriginEvents = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/sessions/${staticId}/events`,
        headers: { host: hostHeader, origin: "null" },
      });
      expect([401, 403]).toContain(nullOriginEvents.status);

      // 2b. No Cookie, no Origin -> 401 on /events, 403 on /rpc
      const noCookieEvents = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/sessions/${staticId}/events`,
        headers: { host: hostHeader },
      });
      expect(noCookieEvents.status).toBe(401);

      // 2c. Valid Cookie, missing both X-IPAB-UI-RPC and Origin -> 403
      const missingRpcHeader = await sendRawHttp({
        port,
        method: "POST",
        path: `/ui/sessions/${staticId}/rpc`,
        headers: {
          host: hostHeader,
          cookie: `${UI_SESSION_COOKIE_NAME}=${staticToken}`,
          "content-type": "application/json",
        },
        body: rpcBody,
      });
      expect(missingRpcHeader.status).toBe(403);

      // 2d. Valid Cookie + evil Origin -> 403
      const evilOriginRpc = await sendRawHttp({
        port,
        method: "POST",
        path: `/ui/sessions/${staticId}/rpc`,
        headers: {
          host: hostHeader,
          origin: "https://evil.example",
          cookie: `${UI_SESSION_COOKIE_NAME}=${staticToken}`,
          [UI_RPC_HEADER_NAME]: "1",
          "content-type": "application/json",
        },
        body: rpcBody,
      });
      expect(evilOriginRpc.status).toBe(403);

      // 2e. Valid Cookie + X-IPAB-UI-RPC: 1 + loopback Origin -> 200
      const okRpc = await sendRawHttp({
        port,
        method: "POST",
        path: `/ui/sessions/${staticId}/rpc`,
        headers: {
          host: hostHeader,
          origin: originHeader,
          cookie: `${UI_SESSION_COOKIE_NAME}=${staticToken}`,
          [UI_RPC_HEADER_NAME]: "1",
          "content-type": "application/json",
        },
        body: rpcBody,
      });
      expect(okRpc.status).toBe(200);
      expect(JSON.parse(okRpc.body)).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { structuredContent: { ok: true } },
      });

      // Valid Cookie + loopback Origin on /events -> 200 text/event-stream
      const sseStatus = await new Promise<{
        status: number;
        contentType: string;
        chunk: string;
      }>((resolveSse, rejectSse) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "GET",
            path: `/ui/sessions/${staticId}/events`,
            headers: {
              host: hostHeader,
              origin: originHeader,
              cookie: `${UI_SESSION_COOKIE_NAME}=${staticToken}`,
            },
          },
          (res) => {
            res.once("data", (buf: Buffer) => {
              const result = {
                status: res.statusCode ?? 0,
                contentType: String(res.headers["content-type"] ?? ""),
                chunk: buf.toString("utf8"),
              };
              req.destroy();
              resolveSse(result);
            });
            res.on("error", () => {});
          },
        );
        req.on("error", (err) => {
          if (!req.destroyed) rejectSse(err);
        });
        req.end();
      });
      expect(sseStatus.status).toBe(200);
      expect(sseStatus.contentType).toContain("text/event-stream");
      expect(sseStatus.chunk).toContain("event: session_state");
    });

    it("regression: multi-view sessions return null framePath for views without assetEntry and fall back to legacy /view", async () => {
      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;

      // Include index.html in resources/mcp so single-view fallback WOULD have picked it if not guarded!
      const mcpDir = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>WRONG-INDEX</body>",
        "main.html": "<!doctype html><body>MAIN-VIEW-STATIC</body>",
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const app = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(app.cid, app.bytes);

      const appCid = app.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://mv/declared",
                  name: "Declared",
                  assetEntry: "main.html",
                  html: "<!doctype html><body>MAIN-VIEW-STATIC</body>",
                },
                {
                  uri: "ui://mv/undeclared",
                  name: "Undeclared",
                  html: "<!doctype html><body>UNDECLARED-LEGACY-HTML</body>",
                },
              ]),
          ],
        ]),
      );

      const sessionRes = await h.service.sessionRegistry.execSession({
        app: appCid,
      });
      const sessionId = sessionRes.session.sessionId;
      const registry = h.service.sessionRegistry;

      // View A (declared assetEntry) resolves to /ui/r/<cid>/main.html
      expect(registry.resolveViewFramePath(sessionId, "ui://mv/declared")).toBe(
        `/ui/r/${assetsCid}/main.html`,
      );
      // View B (missing assetEntry in a multi-view app) MUST return null, NOT /ui/r/<cid>/index.html
      expect(
        registry.resolveViewFramePath(sessionId, "ui://mv/undeclared"),
      ).toBeNull();

      // Browser Host page links view A to /ui/r/... and view B falls back to legacy /view
      const token = registry.getSessionUiToken(sessionId)!;
      const pageRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/sessions/${sessionId}?token=${token}&view=${encodeURIComponent("ui://mv/undeclared")}`,
        headers: { host: hostHeader },
      });
      expect(pageRes.status).toBe(200);
      const srcMatch = /<iframe\s+id="app-frame"[^>]*\ssrc="([^"]+)"/i.exec(
        pageRes.body,
      );
      expect(srcMatch).not.toBeNull();
      const viewBSrc = srcMatch![1]!.replaceAll("&amp;", "&");
      expect(viewBSrc).toContain(`/ui/sessions/${sessionId}/view?`);
      expect(viewBSrc).not.toContain("/ui/r/");

      const legacyViewRes = await sendRawHttp({
        port,
        method: "GET",
        path: viewBSrc,
        headers: { host: hostHeader },
      });
      expect(legacyViewRes.status).toBe(200);
      expect(legacyViewRes.body).toContain("UNDECLARED-LEGACY-HTML");
    });

    it("regression: coalesces concurrent assetsBundle resolution and retries after transient errors", async () => {
      const h = await startStaticAssetHarness();
      const mcpDir = await putUnixfsTree(h.store, {
        "viewer.html": "<!doctype html><body>ok</body>",
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const app = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(app.cid, app.bytes);

      const appCid = app.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();

      const registry = h.service.sessionRegistry;
      const regAny = registry as unknown as {
        runHost: {
          resolveAppAssetsBundle?: (cid: string) => Promise<{
            assetsBundleCid: string;
            htmlEntries: string[];
          } | null>;
        };
      };

      // 1. Transient error on first attempt MUST NOT be cached; retry must succeed
      let calls = 0;
      let releaseConcurrent!: () => void;
      const gate = new Promise<void>((res) => {
        releaseConcurrent = res;
      });
      const origResolve = regAny.runHost.resolveAppAssetsBundle!;
      regAny.runHost.resolveAppAssetsBundle = async (cid: string) => {
        calls++;
        if (calls === 1) {
          throw new Error("transient store busy");
        }
        if (calls === 2) {
          await gate;
        }
        return await origResolve(cid);
      };

      const registered = await registry.registerCliSession({
        mode: "exec",
        appCid,
      });
      // First attempt threw -> not yet resolved, NOT cached as permanently absent
      expect(calls).toBe(1);
      expect(registry.hasActiveAssetBundleCid(assetsCid)).toBe(false);

      // 2. Two concurrent callers trigger a single retry and BOTH await its completion
      const p1 = registry.ensureSessionReady(registered.sessionId);
      const p2 = registry.ensureSessionReady(registered.sessionId);
      // Still only 1 in-flight retry call (calls === 2)
      expect(calls).toBe(2);
      releaseConcurrent();
      await Promise.all([p1, p2]);

      expect(calls).toBe(2);
      expect(registry.hasActiveAssetBundleCid(assetsCid)).toBe(true);
      expect(
        registry.snapshotSession(registered.sessionId)?.assetsBundleCids,
      ).toEqual([assetsCid]);
      expect(registry.resolveViewFramePath(registered.sessionId)).toBe(
        `/ui/r/${assetsCid}/viewer.html`,
      );
    });

    it("normalizes bundle-relative resources/mcp/ assetEntry prefixes onto /ui/r/<assetsBundleCid>/", async () => {
      const h = await startStaticAssetHarness();
      const mcpDir = await putUnixfsTree(h.store, {
        "viewer.html": "<!doctype html><body>PREFIXED-VIEWER</body>",
      });
      const resDir = await encodeUnixfsDirectory([
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const appDir = await encodeUnixfsDirectory([
        {
          Name: "resources",
          Hash: resDir.cid,
          Tsize: resDir.bytes.byteLength,
        },
      ]);
      await h.store.put(appDir.cid, appDir.bytes);
      const appCid = appDir.cid.toV1().toString();
      const assetsCid = mcpDir.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://prefixed/viewer",
                  name: "Viewer",
                  assetEntry: "resources/mcp/viewer.html",
                  html: "<!doctype html><body>INLINE-FALLBACK</body>",
                },
              ]),
          ],
        ]),
      );

      const opened = await h.service.sessionRegistry.execSession({
        app: appCid,
      });
      const framePath = h.service.sessionRegistry.resolveViewFramePath(
        opened.session.sessionId,
        "ui://prefixed/viewer",
      );
      expect(framePath).toBe(`/ui/r/${assetsCid}/viewer.html`);

      const assetRes = await sendRawHttp({
        port: h.endpoint.port,
        method: "GET",
        path: framePath!,
        headers: { host: `127.0.0.1:${String(h.endpoint.port)}` },
      });
      expect(assetRes.status).toBe(200);
      expect(assetRes.body).toContain("PREFIXED-VIEWER");
    });

    it("covers static asset path/MIME/CSP helpers and handleStaticAssetRequest edge branches", async () => {
      // normalizeRelativeAssetPath guards
      expect(normalizeRelativeAssetPath("")).toBeNull();
      expect(normalizeRelativeAssetPath(123)).toBeNull();
      expect(normalizeRelativeAssetPath("a\x00b")).toBeNull();
      expect(normalizeRelativeAssetPath("a\\b.html")).toBeNull();
      expect(normalizeRelativeAssetPath("/abs.html")).toBeNull();
      expect(normalizeRelativeAssetPath("a/../b.html")).toBeNull();
      expect(normalizeRelativeAssetPath("././")).toBeNull();
      expect(normalizeRelativeAssetPath("./sub//index.html")).toBe(
        "sub/index.html",
      );

      // mimeTypeForAssetPath guards
      expect(mimeTypeForAssetPath("LICENSE")).toBe("application/octet-stream");
      expect(mimeTypeForAssetPath("dir/.hidden")).toBe(
        "application/octet-stream",
      );
      expect(mimeTypeForAssetPath("file.unknownext")).toBe(
        "application/octet-stream",
      );
      expect(mimeTypeForAssetPath("dir/app.wasm")).toBe("application/wasm");

      // buildStaticAssetCsp guards
      const expectedLoopbackScope = `http://127.0.0.1:4321/ui/r/${FAKE_BUNDLE_CID}/`;
      const expectedLocalhostScope = `http://localhost:4321/ui/r/${FAKE_BUNDLE_CID}/`;

      const localhostCsp = buildStaticAssetCsp(
        4321,
        "LOCALHOST:4321",
        FAKE_BUNDLE_CID,
      );
      expect(localhostCsp).toContain("sandbox allow-scripts allow-forms;");
      expect(localhostCsp).not.toContain("allow-same-origin");
      expect(localhostCsp).toContain(
        `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(
        `style-src 'unsafe-inline' ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(
        `img-src data: blob: ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).not.toContain("/ui/preview/");
      expect(localhostCsp).toContain("frame-src 'none';");
      expect(localhostCsp).toContain(
        `font-src data: ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(
        `media-src data: blob: ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(
        `worker-src blob: ${expectedLocalhostScope};`,
      );
      expect(localhostCsp).toContain(`connect-src ${expectedLocalhostScope};`);
      expect(localhostCsp).not.toMatch(/http:\/\/localhost:4321(?:;|\s|$)/);

      const localhostPreviewCsp = buildStaticAssetCsp(
        4321,
        "LOCALHOST:4321",
        FAKE_BUNDLE_CID,
        { allowPreviewImages: true },
      );
      expect(localhostPreviewCsp).toContain(
        `img-src data: blob: ${expectedLocalhostScope} http://localhost:4321/ui/preview/thumbnail/ http://127.0.0.1:4321/ui/preview/thumbnail/ http://localhost:4321/ui/preview/snapshot/ http://127.0.0.1:4321/ui/preview/snapshot/;`,
      );
      expect(
        localhostPreviewCsp
          .split(";")
          .filter((d) => !d.trim().startsWith("img-src"))
          .join(";"),
      ).not.toContain("/ui/preview/");

      const loopbackCsp = buildStaticAssetCsp(
        4321,
        "127.0.0.1:4321",
        FAKE_BUNDLE_CID,
      );
      expect(loopbackCsp).toContain(
        `img-src data: blob: ${expectedLoopbackScope};`,
      );
      expect(loopbackCsp).not.toContain("/ui/preview/");
      expect(loopbackCsp).toContain(`connect-src ${expectedLoopbackScope};`);
      expect(loopbackCsp).not.toMatch(/http:\/\/127\.0\.0\.1:4321(?:;|\s|$)/);

      const loopbackPreviewCsp = buildStaticAssetCsp(
        4321,
        "127.0.0.1:4321",
        FAKE_BUNDLE_CID,
        { allowPreviewImages: true },
      );
      expect(loopbackPreviewCsp).toContain(
        `img-src data: blob: ${expectedLoopbackScope} http://127.0.0.1:4321/ui/preview/thumbnail/ http://127.0.0.1:4321/ui/preview/snapshot/;`,
      );
      expect(
        loopbackPreviewCsp
          .split(";")
          .filter((d) => !d.trim().startsWith("img-src"))
          .join(";"),
      ).not.toContain("/ui/preview/");

      expect(buildStaticAssetCsp(4321, undefined, FAKE_BUNDLE_CID)).toContain(
        `connect-src ${expectedLoopbackScope};`,
      );
      expect(
        buildStaticAssetCsp(4321, undefined, FAKE_BUNDLE_CID, {
          allowPreviewImages: true,
        }),
      ).not.toContain("/ui/preview/");

      // Invalid/missing port falls back to 'none'
      for (const badPort of [undefined, 0, -1, 1.5, 65536, Number.NaN]) {
        const csp = buildStaticAssetCsp(
          badPort,
          "127.0.0.1:4321",
          FAKE_BUNDLE_CID,
        );
        expect(csp, String(badPort)).toContain("connect-src 'none';");
        expect(csp, String(badPort)).toContain("img-src data: blob: 'none';");
        expect(csp, String(badPort)).not.toContain("http://");
        expect(csp, String(badPort)).not.toContain("/ui/preview/");
      }

      // Missing, invalid, or injection-attempt CIDs fall back to 'none'
      for (const badCid of [
        undefined,
        "",
        "notavalidcid",
        "../other",
        `${FAKE_BUNDLE_CID}/sub`,
        `${FAKE_BUNDLE_CID}; script-src *`,
        `${FAKE_BUNDLE_CID}\r\nX-Injected: 1`,
        `${FAKE_BUNDLE_CID} http://evil.example`,
      ]) {
        const csp = buildStaticAssetCsp(4321, "127.0.0.1:4321", badCid);
        expect(csp, String(badCid)).toContain("connect-src 'none';");
        expect(csp, String(badCid)).toContain("img-src data: blob: 'none';");
        expect(csp, String(badCid)).not.toContain("http://");
        expect(csp, String(badCid)).not.toContain("/ui/preview/");
        expect(csp, String(badCid)).not.toContain("script-src *");
        expect(csp, String(badCid)).not.toContain("X-Injected");
      }

      // Direct handleStaticAssetRequest edge cases with mock IncomingMessage / ServerResponse
      const tempDir = await mkdtemp(join(TEST_WORK_ROOT, "static-unit-"));
      try {
        const reg = new SessionRegistry({ stateDir: tempDir });
        const invoke = async (req: {
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          localPort?: number;
        }) => {
          let statusCode = 0;
          let headers: Record<string, string> = {};
          let body = "";
          const res = {
            writeHead(code: number, hdrs?: Record<string, string>) {
              statusCode = code;
              headers = hdrs ?? {};
              return res;
            },
            end(chunk?: string | Uint8Array) {
              if (chunk !== undefined) {
                body =
                  typeof chunk === "string"
                    ? chunk
                    : Buffer.from(chunk).toString("utf8");
              }
              return res;
            },
          };
          const handled = await handleStaticAssetRequest(
            {
              url: req.url,
              method: req.method,
              headers: req.headers ?? {},
              socket: { localPort: req.localPort },
            } as unknown as Parameters<typeof handleStaticAssetRequest>[0],
            res as unknown as Parameters<typeof handleStaticAssetRequest>[1],
            reg,
            { getPort: () => req.localPort ?? null },
          );
          return { handled, statusCode, headers, body };
        };

        expect((await invoke({ url: "/other/path" })).handled).toBe(false);
        expect((await invoke({})).handled).toBe(false);
        expect(
          (
            await invoke({
              url: "/ui/r/",
              method: "GET",
              headers: {},
              localPort: 8080,
            })
          ).statusCode,
        ).toBe(403);
        expect(
          (
            await invoke({
              url: "/ui/r/",
              headers: { host: "127.0.0.1:8080" },
              localPort: 8080,
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await invoke({
              url: "/ui/r//a.html",
              headers: { host: "127.0.0.1:8080" },
              localPort: 8080,
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await invoke({
              url: "/ui/r/%E0%A4%A/a.html",
              headers: { host: "127.0.0.1:8080" },
              localPort: 8080,
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await invoke({
              url: "/ui/r/not-a-valid-cid/a.html",
              headers: { host: "127.0.0.1:8080" },
              localPort: 8080,
            })
          ).statusCode,
        ).toBe(404);

        // Active CID with bad trailing-slash percent encoding -> 400
        const regWithActive = new SessionRegistry({
          stateDir: tempDir,
          runHost: {
            resolveAppAssetsBundle: () =>
              Promise.resolve({
                assetsBundleCid: FAKE_BUNDLE_CID,
                htmlEntries: ["index.html"],
              }),
            readAssetBundleFile: () => Promise.resolve({ kind: "not-found" }),
            resolveOpenTarget: () => Promise.reject(new Error("unused")),
            prepareRun: () => Promise.reject(new Error("unused")),
            runIpc: () => Promise.reject(new Error("unused")),
            finishRun: () => Promise.reject(new Error("unused")),
            cancelRun: () => Promise.reject(new Error("unused")),
          },
        });
        const regSession = await regWithActive.registerCliSession({
          mode: "exec",
          appCid: FAKE_BUNDLE_CID,
        });
        await regWithActive.ensureSessionReady(regSession.sessionId);
        expect(regWithActive.hasActiveAssetBundleCid("invalid-cid")).toBe(
          false,
        );
        expect(
          await regWithActive.readActiveAssetBundleFile(
            "invalid-cid",
            "index.html",
          ),
        ).toEqual({ kind: "not-found" });
        expect(
          regWithActive.resolveViewFramePath("missing-session"),
        ).toBeNull();
        expect(
          regWithActive.resolveViewFrameUrl(regSession.sessionId),
        ).toBeNull();

        const invokeActive = async (url: string) => {
          let statusCode = 0;
          const res = {
            writeHead(code: number) {
              statusCode = code;
              return res;
            },
            end() {
              return res;
            },
          };
          await handleStaticAssetRequest(
            {
              url,
              method: "GET",
              headers: { host: "127.0.0.1:8080" },
              socket: { localPort: 8080 },
            } as unknown as Parameters<typeof handleStaticAssetRequest>[0],
            res as unknown as Parameters<typeof handleStaticAssetRequest>[1],
            regWithActive,
            { getPort: () => 8080 },
          );
          return statusCode;
        };
        expect(
          await invokeActive(`/ui/r/${FAKE_BUNDLE_CID}/bad%E0%A4%A/`),
        ).toBe(400);
        expect(await invokeActive(`/ui/r/${FAKE_BUNDLE_CID}/bad%E0%A4%A`)).toBe(
          400,
        );
        expect(await invokeActive(`/ui/r/${FAKE_BUNDLE_CID}`)).toBe(307);

        // Policy sanitization, custom cacheControl, allowEmbedFrames/allowPreviewImages CSP, duplicate viewGrant, legacy verifyViewGrant fallback, and async grant revocation
        const validToken = "a".repeat(48);
        expect(
          resolveStaticAssetCspPolicy({
            staticAssetsPrefix: "/ui/s/too-short/a/",
            staticDocumentPrefix: `/ui/s/${validToken}/a/`,
            cacheControl: "  private, max-age=60  ",
          }),
        ).toEqual({
          allowEmbedFrames: false,
          allowPreviewImages: false,
          cacheControl: "private, max-age=60",
        });
        expect(
          resolveStaticAssetCspPolicy({
            staticAssetsPrefix: `/ui/s/${validToken}/d/`,
            allowEmbedFrames: true,
          }),
        ).toEqual({
          allowEmbedFrames: true,
          allowPreviewImages: false,
          cacheControl: "private, no-cache",
        });
        expect(
          resolveStaticAssetCspPolicy({
            allowPreviewImages: true,
          }),
        ).toEqual({
          allowEmbedFrames: false,
          allowPreviewImages: true,
          cacheControl: "private, no-cache",
        });

        const embedCsp = buildStaticAssetCsp(
          4321,
          "127.0.0.1:4321",
          FAKE_BUNDLE_CID,
          { allowEmbedFrames: true },
        );
        expect(embedCsp).toContain(
          "frame-src http://127.0.0.1:4321/ui/r/ http://localhost:4321/ui/r/;",
        );
        expect(embedCsp).not.toContain("/ui/preview/");
        expect(
          buildStaticAssetCsp(0, "127.0.0.1:4321", FAKE_BUNDLE_CID, {
            allowEmbedFrames: true,
          }),
        ).toContain("frame-src 'none';");

        // Duplicate or empty viewGrant query params -> 404
        expect(
          await invokeActive(
            `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=g1&viewGrant=g2`,
          ),
        ).toBe(404);
        expect(
          await invokeActive(`/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=`),
        ).toBe(404);

        // Mock registry for handleStaticAssetRequest grant/method/revocation matrix
        const invokeMockRegistry = async (
          url: string,
          mockReg: Record<string, unknown>,
          opts?: {
            method?: string;
            headers?: Record<string, string>;
          },
        ) => {
          let statusCode = 0;
          let headers: Record<string, string> = {};
          const res = {
            writeHead(code: number, hdrs?: Record<string, string>) {
              statusCode = code;
              headers = hdrs ?? {};
              return res;
            },
            end() {
              return res;
            },
          };
          await handleStaticAssetRequest(
            {
              url,
              method: opts?.method ?? "GET",
              headers: {
                host: "127.0.0.1:8080",
                ...(opts?.headers ?? {}),
              },
              socket: { localPort: 8080 },
            } as unknown as Parameters<typeof handleStaticAssetRequest>[0],
            res as unknown as Parameters<typeof handleStaticAssetRequest>[1],
            mockReg as unknown as SessionRegistry,
            { getPort: () => 8080 },
          );
          return { statusCode, headers };
        };

        const htmlBytes = Buffer.from(
          "<html><body>ok-preview-test</body></html>",
          "utf8",
        );
        const makeMockFileReg = (
          extra: Record<string, unknown>,
        ): Record<string, unknown> => ({
          hasActiveAssetBundleCid: () => true,
          readActiveAssetBundleFile: () =>
            Promise.resolve({ kind: "file", bytes: htmlBytes }),
          ...extra,
        });

        // Bare request with forged query params/headers -> 200 immutable, NO /ui/preview/
        const forgedBare = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?allowPreviewImages=true&preview=1`,
          makeMockFileReg({ resolveViewGrant: () => null }),
          { headers: { "x-ipab-allow-preview": "true" } },
        );
        expect(forgedBare.statusCode).toBe(200);
        expect(forgedBare.headers["cache-control"]).toBe(
          "private, max-age=31536000, immutable",
        );
        expect(forgedBare.headers["content-security-policy"]).not.toContain(
          "/ui/preview/",
        );

        // Ordinary issued key (embed-only, allowPreviewImages: false) -> NO /ui/preview/
        const ordinaryKey = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=ordinary-embed`,
          makeMockFileReg({
            resolveViewGrant: () => ({
              allowEmbedFrames: true,
              allowPreviewImages: false,
            }),
          }),
        );
        expect(ordinaryKey.statusCode).toBe(200);
        expect(ordinaryKey.headers["cache-control"]).toBe("private, no-cache");
        expect(ordinaryKey.headers["content-security-policy"]).not.toContain(
          "/ui/preview/",
        );

        // Preview-only key -> exact /ui/preview/ img-src across GET, HEAD, and Range 206
        const previewReg = makeMockFileReg({
          resolveViewGrant: (key: string, path: string) =>
            key === "preview-ok" &&
            path === `/ui/r/${FAKE_BUNDLE_CID}/index.html`
              ? { allowEmbedFrames: false, allowPreviewImages: true }
              : null,
        });
        const previewGet = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=preview-ok`,
          previewReg,
        );
        const previewHead = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=preview-ok`,
          previewReg,
          { method: "HEAD" },
        );
        const previewRange = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=preview-ok`,
          previewReg,
          { headers: { range: "bytes=0-9" } },
        );
        expect(previewGet.statusCode).toBe(200);
        expect(previewHead.statusCode).toBe(200);
        expect(previewRange.statusCode).toBe(206);
        expect(previewGet.headers["cache-control"]).toBe("private, no-cache");
        expect(previewGet.headers["content-security-policy"]).toContain(
          `img-src data: blob: http://127.0.0.1:8080/ui/r/${FAKE_BUNDLE_CID}/ http://127.0.0.1:8080/ui/preview/thumbnail/ http://127.0.0.1:8080/ui/preview/snapshot/;`,
        );
        expect(previewGet.headers["content-security-policy"]).toContain(
          "frame-src 'none';",
        );
        expect(previewHead.headers["content-security-policy"]).toBe(
          previewGet.headers["content-security-policy"],
        );
        expect(previewRange.headers["content-security-policy"]).toBe(
          previewGet.headers["content-security-policy"],
        );

        // Wrong path with valid preview key -> 404, no-store, frame-src 'none', no /ui/preview/
        const wrongPathPreview = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/other.html?viewGrant=preview-ok`,
          previewReg,
        );
        expect(wrongPathPreview.statusCode).toBe(404);
        expect(wrongPathPreview.headers["cache-control"]).toBe("no-store");
        expect(wrongPathPreview.headers["content-security-policy"]).toContain(
          "frame-src 'none';",
        );
        expect(
          wrongPathPreview.headers["content-security-policy"],
        ).not.toContain("/ui/preview/");

        // Legacy registry exposing only verifyViewGrant (without resolveViewGrant) -> embed only, NEVER preview
        const legacyOk = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=legacy-ok`,
          makeMockFileReg({ verifyViewGrant: () => true }),
        );
        expect(legacyOk.statusCode).toBe(200);
        expect(legacyOk.headers["content-security-policy"]).toContain(
          "frame-src http://127.0.0.1:8080/ui/r/ http://localhost:8080/ui/r/;",
        );
        expect(legacyOk.headers["content-security-policy"]).not.toContain(
          "/ui/preview/",
        );

        const legacyDenied = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=legacy-no`,
          {
            verifyViewGrant: () => false,
            hasActiveAssetBundleCid: () => true,
            readActiveAssetBundleFile: () =>
              Promise.resolve({ kind: "not-found" }),
          },
        );
        expect(legacyDenied.statusCode).toBe(404);
        expect(legacyDenied.headers["cache-control"]).toBe("no-store");

        // Async preview grant revocation mid-read -> 404, no-store, no /ui/preview/
        let grantAlive = true;
        const revokedMidRead = await invokeMockRegistry(
          `/ui/r/${FAKE_BUNDLE_CID}/index.html?viewGrant=race`,
          {
            resolveViewGrant: () =>
              grantAlive
                ? { allowEmbedFrames: false, allowPreviewImages: true }
                : null,
            hasActiveAssetBundleCid: () => true,
            readActiveAssetBundleFile: () => {
              grantAlive = false;
              return Promise.resolve({
                kind: "file",
                bytes: Buffer.from("<html>race</html>", "utf8"),
              });
            },
          },
        );
        expect(revokedMidRead.statusCode).toBe(404);
        expect(revokedMidRead.headers["cache-control"]).toBe("no-store");
        expect(revokedMidRead.headers["content-security-policy"]).not.toContain(
          "/ui/preview/",
        );

        // No readAssetBundleFile on runHost -> returns not-found
        expect(
          await reg.readActiveAssetBundleFile(FAKE_BUNDLE_CID, "index.html"),
        ).toEqual({ kind: "not-found" });

        // Exercise DaemonService's real resolveAppAssetsBundleFromStore & readAssetBundleFileFromStore branches
        const h2 = await startStaticAssetHarness();
        const regAny = h2.service.sessionRegistry as unknown as {
          runHost: {
            resolveAppAssetsBundle: (appCid: string) => Promise<{
              assetsBundleCid: string;
              htmlEntries: string[];
            } | null>;
            readAssetBundleFile: (
              cid: string,
              relPath: string,
              opts?: { maxBytes?: number; signal?: AbortSignal },
            ) => Promise<{ kind: string; bytes?: Uint8Array }>;
          };
        };
        expect(
          await regAny.runHost.resolveAppAssetsBundle("bad-cid"),
        ).toBeNull();
        // resources/mcp is a file (not a directory) -> null
        const fileMcpApp = await putUnixfsTree(h2.store, {
          resources: { mcp: "not-a-dir" },
        });
        expect(
          await regAny.runHost.resolveAppAssetsBundle(
            fileMcpApp.cid.toV1().toString(),
          ),
        ).toBeNull();
        // Nested directory with html + non-html files
        const nestedApp = await putUnixfsTree(h2.store, {
          resources: {
            mcp: {
              "index.html": "<html>root</html>",
              "style.css": "body{}",
              sub: {
                "nested.html": "<html>nested-body-content</html>",
              },
            },
          },
        });
        const resolvedNested = await regAny.runHost.resolveAppAssetsBundle(
          nestedApp.cid.toV1().toString(),
        );
        expect(resolvedNested?.htmlEntries).toEqual([
          "index.html",
          "sub/nested.html",
        ]);
        const nestedCid = resolvedNested!.assetsBundleCid;
        expect(
          await regAny.runHost.readAssetBundleFile("bad-cid", "index.html"),
        ).toEqual({ kind: "not-found" });
        expect(
          await regAny.runHost.readAssetBundleFile(nestedCid, "../escape"),
        ).toEqual({ kind: "not-found" });
        expect(
          await regAny.runHost.readAssetBundleFile(nestedCid, "sub"),
        ).toEqual({ kind: "directory" });
        expect(
          await regAny.runHost.readAssetBundleFile(
            nestedCid,
            "sub/nested.html",
            {
              maxBytes: 4,
            },
          ),
        ).toMatchObject({ kind: "too-large" });
        const abortCtrl = new AbortController();
        abortCtrl.abort(new Error("aborted-read"));
        await expect(
          regAny.runHost.readAssetBundleFile(nestedCid, "index.html", {
            signal: abortCtrl.signal,
          }),
        ).rejects.toThrow();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it("supports custom per-view assetRoot, multi-root authorization/revocation, entry prefix stripping, and defense-in-depth rejection", async () => {
      // 1. Unit checks for normalizeAssetRootPath
      expect(normalizeAssetRootPath("resources/mcp")).toBe("resources/mcp");
      expect(normalizeAssetRootPath("./resources/ui/")).toBe("resources/ui");
      expect(normalizeAssetRootPath("resources/web/app")).toBe(
        "resources/web/app",
      );
      for (const bad of [
        null,
        undefined,
        123,
        "",
        "   ",
        ".",
        "resources",
        "resources/",
        "resources/.",
        "web/ui",
        "../resources/ui",
        "resources/../app.cjs",
        "resources/.hidden",
        "resources/ui/.secret",
        "/resources/ui",
        "resources\\ui",
        "resources/ui\0",
      ]) {
        expect(
          normalizeAssetRootPath(bad),
          `expected ${JSON.stringify(bad)} to be rejected`,
        ).toBeNull();
      }

      const h = await startStaticAssetHarness();
      const port = h.endpoint.port;
      const hostHeader = `127.0.0.1:${String(port)}`;

      // Build an app bundle with resources/ui, resources/admin, resources/mcp, resources/.hidden, and resources/app.cjs
      const uiDir = await putUnixfsTree(h.store, {
        "index.html": "<!doctype html><body>CUSTOM-UI-INDEX</body>",
        "viewer.html": "<!doctype html><body>CUSTOM-UI-VIEWER</body>",
      });
      const adminDir = await putUnixfsTree(h.store, {
        "panel.html": "<!doctype html><body>ADMIN-PANEL</body>",
      });
      const mcpDir = await putUnixfsTree(h.store, {
        "legacy.html": "<!doctype html><body>MCP-LEGACY</body>",
      });
      const hiddenDir = await putUnixfsTree(h.store, {
        "secret.html": "<!doctype html><body>HIDDEN-SECRET</body>",
      });
      const appCjsBytes = new TextEncoder().encode("module.exports = {};");
      const appCjsCid = CID.createV1(0x55, await sha256.digest(appCjsBytes));
      await h.store.put(appCjsCid, appCjsBytes);

      const resDir = await encodeUnixfsDirectory([
        { Name: "ui", Hash: uiDir.cid, Tsize: uiDir.bytesLength },
        { Name: "admin", Hash: adminDir.cid, Tsize: adminDir.bytesLength },
        { Name: "mcp", Hash: mcpDir.cid, Tsize: mcpDir.bytesLength },
        { Name: ".hidden", Hash: hiddenDir.cid, Tsize: hiddenDir.bytesLength },
        { Name: "app.cjs", Hash: appCjsCid, Tsize: appCjsBytes.byteLength },
      ]);
      await h.store.put(resDir.cid, resDir.bytes);
      const appDir = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
      ]);
      await h.store.put(appDir.cid, appDir.bytes);

      const appCid = appDir.cid.toV1().toString();
      const uiCid = uiDir.cid.toV1().toString();
      const adminCid = adminDir.cid.toV1().toString();
      const mcpCid = mcpDir.cid.toV1().toString();
      const resCid = resDir.cid.toV1().toString();
      const hiddenCid = hiddenDir.cid.toV1().toString();

      // 2. Direct defense-in-depth check on resolveAppAssetsBundleFromStore
      const regAny = h.service.sessionRegistry as unknown as {
        runHost: {
          resolveAppAssetsBundle: (
            cid: string,
            assetRoot?: string,
          ) => Promise<{
            assetsBundleCid: string;
            htmlEntries: string[];
          } | null>;
        };
      };
      expect(
        await regAny.runHost.resolveAppAssetsBundle(appCid, "resources"),
      ).toBeNull();
      expect(
        await regAny.runHost.resolveAppAssetsBundle(appCid, "../"),
      ).toBeNull();
      expect(
        await regAny.runHost.resolveAppAssetsBundle(
          appCid,
          "resources/.hidden",
        ),
      ).toBeNull();
      expect(
        await regAny.runHost.resolveAppAssetsBundle(appCid, "resources/ui"),
      ).toEqual({
        assetsBundleCid: uiCid,
        htmlEntries: ["index.html", "viewer.html"],
      });

      // 3. Multi-view app with distinct custom assetRoots (resources/ui, resources/admin, default resources/mcp) + mismatched entry
      const app2Dir = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
        { Name: "marker", Hash: appCjsCid, Tsize: appCjsBytes.byteLength },
      ]);
      await h.store.put(app2Dir.cid, app2Dir.bytes);
      const app2Cid = app2Dir.cid.toV1().toString();

      // App 3: lazy assetRoot only returned in resources/read (omitted from resources/list)
      const app3Dir = await encodeUnixfsDirectory([
        { Name: "resources", Hash: resDir.cid, Tsize: resDir.bytes.byteLength },
        { Name: "marker3", Hash: appCjsCid, Tsize: appCjsBytes.byteLength },
      ]);
      await h.store.put(app3Dir.cid, app3Dir.bytes);
      const app3Cid = app3Dir.cid.toV1().toString();

      h.installMockAppQueue(
        new Map([
          [
            appCid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://multi-root/ui-prefixed",
                  name: "UiPrefixed",
                  assetRoot: "resources/ui",
                  assetEntry: "resources/ui/viewer.html",
                  html: "<!doctype html><body>CUSTOM-UI-VIEWER</body>",
                },
                {
                  uri: "ui://multi-root/admin",
                  name: "Admin",
                  assetRoot: "resources/admin",
                  assetEntry: "panel.html",
                  html: "<!doctype html><body>ADMIN-PANEL</body>",
                },
                {
                  uri: "ui://multi-root/default",
                  name: "Default",
                  assetEntry: "resources/mcp/legacy.html",
                  html: "<!doctype html><body>MCP-LEGACY</body>",
                },
                {
                  uri: "ui://multi-root/mismatched",
                  name: "Mismatched",
                  assetRoot: "resources/ui",
                  assetEntry: "resources/mcp/legacy.html",
                  html: "<!doctype html><body>MISMATCHED</body>",
                },
              ]),
          ],
          [
            app2Cid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://evil/root",
                  name: "EvilRoot",
                  assetRoot: "resources",
                  assetEntry: "resources/app.cjs",
                  html: "<!doctype html><body>evil</body>",
                },
                {
                  uri: "ui://evil/hidden",
                  name: "EvilHidden",
                  assetRoot: "resources/.hidden",
                  assetEntry: "secret.html",
                  html: "<!doctype html><body>evil-hidden</body>",
                },
              ]),
          ],
          [
            app3Cid,
            () =>
              createMockChannelApp([
                {
                  uri: "ui://lazy/ui",
                  name: "LazyUi",
                  assetRoot: "resources/ui",
                  assetEntry: "resources/ui/viewer.html",
                  omitFromListMeta: true,
                  html: "<!doctype html><body>CUSTOM-UI-VIEWER</body>",
                },
              ]),
          ],
        ]),
      );

      const registry = h.service.sessionRegistry;

      const s1 = await registry.execSession({ app: appCid });
      const s1Id = s1.session.sessionId;
      expect(s1.session.assetsBundleCids).toEqual([uiCid, adminCid, mcpCid]);
      expect(registry.hasActiveAssetBundleCid(uiCid)).toBe(true);
      expect(registry.hasActiveAssetBundleCid(adminCid)).toBe(true);
      expect(registry.hasActiveAssetBundleCid(mcpCid)).toBe(true);
      expect(registry.hasActiveAssetBundleCid(resCid)).toBe(false);
      expect(registry.hasActiveAssetBundleCid(hiddenCid)).toBe(false);

      // Prefix stripping against custom assetRoot, relative entry, default root, and mismatch rejection
      expect(
        registry.resolveViewFramePath(s1Id, "ui://multi-root/ui-prefixed"),
      ).toBe(`/ui/r/${uiCid}/viewer.html`);
      expect(registry.resolveViewFramePath(s1Id, "ui://multi-root/admin")).toBe(
        `/ui/r/${adminCid}/panel.html`,
      );
      expect(
        registry.resolveViewFramePath(s1Id, "ui://multi-root/default"),
      ).toBe(`/ui/r/${mcpCid}/legacy.html`);
      expect(
        registry.resolveViewFramePath(s1Id, "ui://multi-root/mismatched"),
      ).toBeNull();

      const uiAssetRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${uiCid}/viewer.html`,
        headers: { host: hostHeader },
      });
      expect(uiAssetRes.status).toBe(200);
      expect(uiAssetRes.body).toContain("CUSTOM-UI-VIEWER");

      const adminAssetRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${adminCid}/panel.html`,
        headers: { host: hostHeader },
      });
      expect(adminAssetRes.status).toBe(200);
      expect(adminAssetRes.body).toContain("ADMIN-PANEL");

      // Closing session revokes ALL custom assetRoot CIDs
      await registry.closeSession({ sessionId: s1Id });
      expect(registry.hasActiveAssetBundleCid(uiCid)).toBe(false);
      expect(registry.hasActiveAssetBundleCid(adminCid)).toBe(false);
      expect(registry.hasActiveAssetBundleCid(mcpCid)).toBe(false);

      const revokedUiRes = await sendRawHttp({
        port,
        method: "GET",
        path: `/ui/r/${uiCid}/viewer.html`,
        headers: { host: hostHeader },
      });
      expect(revokedUiRes.status).toBe(404);

      // 4. Malicious app declaring invalid assetRoot values -> no CIDs exposed and no frameUrl
      const sEvil = await registry.execSession({ app: app2Cid });
      const sEvilId = sEvil.session.sessionId;
      expect(sEvil.session.assetsBundleCids).toEqual([]);
      expect(registry.hasActiveAssetBundleCid(resCid)).toBe(false);
      expect(registry.hasActiveAssetBundleCid(hiddenCid)).toBe(false);
      expect(registry.hasActiveAssetBundleCid(app2Cid)).toBe(false);
      expect(
        registry.resolveViewFramePath(sEvilId, "ui://evil/root"),
      ).toBeNull();
      expect(
        registry.resolveViewFramePath(sEvilId, "ui://evil/hidden"),
      ).toBeNull();
      await registry.closeSession({ sessionId: sEvilId });

      // 5. Lazy assetRoot discovered via fetchViewHtml (resources/read)
      const sLazy = await registry.execSession({ app: app3Cid });
      const sLazyId = sLazy.session.sessionId;
      const fetched = await registry.fetchViewHtml(sLazyId, "ui://lazy/ui");
      expect(fetched.frameUrl).toBe(
        `http://127.0.0.1:${String(port)}/ui/r/${uiCid}/viewer.html`,
      );
      expect(registry.hasActiveAssetBundleCid(uiCid)).toBe(true);
      await registry.closeSession({ sessionId: sLazyId });
      expect(registry.hasActiveAssetBundleCid(uiCid)).toBe(false);
    }, 20_000);

    it("streams /ui/r/ assets with HTTP Range 206/416, propagates AbortSignal, and enforces inlineAssetViews byte caps (ARCH-037)", async () => {
      const h = await startStaticAssetHarness();
      const { port } = h.endpoint;
      const hostHeader = `127.0.0.1:${String(port)}`;
      const registry = h.service.sessionRegistry;

      const payloadText = "0123456789abcdefghijklmnopqrstuvwxyz";
      const payloadBytes = new TextEncoder().encode(payloadText);
      const fileCid = CID.createV1(0x55, await sha256.digest(payloadBytes));
      const streamAppDir = await encodeUnixfsDirectory([
        { Name: "data.txt", Hash: fileCid, Tsize: payloadBytes.byteLength },
      ]);
      const streamCid = streamAppDir.cid.toV1().toString();
      await h.store.put(fileCid, payloadBytes);
      await h.store.put(streamAppDir.cid, streamAppDir.bytes);

      let observedSignal: AbortSignal | undefined;
      const readSpy = vi
        .spyOn(registry, "readActiveAssetBundleFile")
        .mockImplementation((cid, relPath, opts) => {
          observedSignal = opts?.signal;
          if (cid === streamCid && relPath === "data.txt") {
            return Promise.resolve({
              kind: "stream" as const,
              size: payloadBytes.byteLength,
              openStream: (streamOpts) => ({
                async *[Symbol.asyncIterator]() {
                  await Promise.resolve();
                  const start = streamOpts?.offset ?? 0;
                  const len =
                    streamOpts?.length ?? payloadBytes.byteLength - start;
                  const slice = payloadBytes.subarray(start, start + len);
                  const mid = Math.ceil(slice.byteLength / 2);
                  yield slice.subarray(0, mid);
                  if (mid < slice.byteLength) {
                    yield slice.subarray(mid);
                  }
                },
              }),
            });
          }
          return Promise.resolve({ kind: "not-found" as const });
        });
      const activeSpy = vi
        .spyOn(registry, "hasActiveAssetBundleCid")
        .mockImplementation((cid) => cid === streamCid);

      try {
        // 1. Full streamed response includes accept-ranges and intact CSP sandbox
        const fullRes = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${streamCid}/data.txt`,
          headers: { host: hostHeader },
        });
        expect(fullRes.status).toBe(200);
        expect(fullRes.body).toBe(payloadText);
        expect(fullRes.headers["accept-ranges"]).toBe("bytes");
        expect(fullRes.headers["content-security-policy"]).toContain(
          "sandbox allow-scripts allow-forms",
        );
        expect(observedSignal).toBeInstanceOf(AbortSignal);

        // 2. Partial Range -> 206 Partial Content
        const rangeRes = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${streamCid}/data.txt`,
          headers: { host: hostHeader, range: "bytes=4-13" },
        });
        expect(rangeRes.status).toBe(206);
        expect(rangeRes.body).toBe("456789abcd");
        expect(rangeRes.headers["content-range"]).toBe(
          `bytes 4-13/${String(payloadBytes.byteLength)}`,
        );

        // 3. Unsatisfiable Range -> 416
        const badRange = await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${streamCid}/data.txt`,
          headers: { host: hostHeader, range: "bytes=999-1000" },
        });
        expect(badRange.status).toBe(416);
        expect(badRange.headers["content-range"]).toBe(
          `bytes */${String(payloadBytes.byteLength)}`,
        );
      } finally {
        readSpy.mockRestore();
        activeSpy.mockRestore();
      }

      // 4. inlineAssetViews enforces per-view & per-session byte limits and clears on disposal
      const capDir = await mkdtemp(join(tmpdir(), "inline-asset-cap-"));
      try {
        const cappedReg = new SessionRegistry({
          stateDir: capDir,
          maxInlineAssetViewBytes: 32,
          maxInlineAssetTotalBytes: 48,
        });
        const cli = await cappedReg.registerCliSession({ mode: "open" });
        await cappedReg.registerInlineAssetHtml(
          cli.sessionId,
          "ui://app/v1",
          "a".repeat(24),
        );
        await expect(
          cappedReg.registerInlineAssetHtml(
            cli.sessionId,
            "ui://app/too-big",
            "b".repeat(40),
          ),
        ).rejects.toMatchObject({ code: "INLINE_ASSET_TOO_LARGE" });
        await expect(
          cappedReg.registerInlineAssetHtml(
            cli.sessionId,
            "ui://app/v2",
            "c".repeat(30),
          ),
        ).rejects.toMatchObject({ code: "INLINE_ASSET_TOO_LARGE" });
        await cappedReg.unregisterCliSession(cli.sessionId, { exitCode: 0 });
        await cappedReg.shutdown();
      } finally {
        await rm(capDir, { recursive: true, force: true });
      }
    });
  },
);
