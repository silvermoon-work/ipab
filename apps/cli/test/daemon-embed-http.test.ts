import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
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
import {
  createDaemonBrowserHostHandler,
  UI_RPC_HEADER_NAME,
} from "../src/daemon-browser-host.js";
import { EMBED_TOKEN_HEADER_NAME } from "../src/daemon-embed-session.js";
import { MCP_APPS_MIME_TYPE } from "../src/daemon-mcp-shell.js";
import {
  createKernelChannelTransport,
  SessionRegistry,
  type ManagedDaemonApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";

const TEST_WORK_ROOT = resolve(import.meta.dirname, "..", ".test-work");

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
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
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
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

interface SseConnection {
  readonly status: number;
  readonly chunks: string[];
  readonly ended: Promise<string>;
  waitForText(substring: string, timeoutMs?: number): Promise<string>;
  abort(): void;
}

function openSseConnection(options: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<SseConnection> {
  return new Promise((resolvePromise, reject) => {
    const chunks: string[] = [];
    const waiters: Array<{
      readonly substring: string;
      readonly resolve: (text: string) => void;
    }> = [];
    let resolveEnded!: (fullText: string) => void;
    const ended = new Promise<string>((r) => {
      resolveEnded = r;
    });

    const req: ClientRequest = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        res.on("data", (buf: Buffer) => {
          chunks.push(buf.toString("utf8"));
          const full = chunks.join("");
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (full.includes(waiters[i]!.substring)) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve(full);
            }
          }
        });
        res.on("end", () => {
          resolveEnded(chunks.join(""));
        });
        res.on("close", () => {
          resolveEnded(chunks.join(""));
        });
        resolvePromise({
          status: res.statusCode ?? 0,
          chunks,
          ended,
          waitForText: (substring, timeoutMs = 2000) => {
            const full = chunks.join("");
            if (full.includes(substring)) return Promise.resolve(full);
            return new Promise<string>((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(
                  new Error(
                    `Timed out waiting for SSE substring "${substring}". Received:\n${chunks.join("")}`,
                  ),
                );
              }, timeoutMs);
              waiters.push({
                substring,
                resolve: (text) => {
                  clearTimeout(timer);
                  resWait(text);
                },
              });
            });
          },
          abort: () => {
            req.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function createMockChannelApp(
  viewUri = "ui://app/main",
): Promise<ManagedDaemonApp> {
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
    { name: "http-embed-test-app", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: viewUri } },
      },
    ],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [
      {
        uri: viewUri,
        name: "Main",
        mimeType: MCP_APPS_MIME_TYPE,
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, () => ({
    contents: [
      {
        uri: viewUri,
        mimeType: MCP_APPS_MIME_TYPE,
        text: "<!DOCTYPE html><html><body>Fallback</body></html>",
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, () => ({
    content: [{ type: "text", text: "pong" }],
    structuredContent: { ok: true },
  }));

  await server.connect(createKernelChannelTransport(pair.clientSide));

  return {
    pid: 43210,
    ready: Promise.resolve({ kind: "channel", endpoint: pair.serverSide }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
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
  };
}

describe("daemon-embed-http (TC-E16..TC-E20)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  async function setupHttpFixture(prefix: string, maxRpcBodyBytes?: number) {
    await mkdir(TEST_WORK_ROOT, { recursive: true });
    const dir = await mkdtemp(join(TEST_WORK_ROOT, `${prefix}-`));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const store = new IpfsStore({ dataDir: join(dir, "store") });
    cleanups.push(() => store.close());

    const consoleAssets = await putUnixfsTree(store, {
      "index.html": "<!DOCTYPE html><html><body>Console</body></html>",
    });
    const ordinaryAssets = await putUnixfsTree(store, {
      "index.html": "<!DOCTYPE html><html><body>Ordinary</body></html>",
      "app.js": "console.log('ordinary');",
      "style.css": "body { color: black; }",
    });
    const childAssets = await putUnixfsTree(store, {
      "index.html": "<!DOCTYPE html><html><body>Child App</body></html>",
    });

    const consoleAssetsCid = consoleAssets.cid.toV1().toString();
    const ordinaryAssetsCid = ordinaryAssets.cid.toV1().toString();
    const childAssetsCid = childAssets.cid.toV1().toString();

    const consoleAppCid = await fakeCid("console-app");
    const ordinaryAppCid = await fakeCid("ordinary-app");
    const childAppCid = await fakeCid("child-app");
    const childBAppCid = await fakeCid("child-b-app");

    const assetsByApp = new Map<string, string>([
      [consoleAppCid, consoleAssetsCid],
      [ordinaryAppCid, ordinaryAssetsCid],
      [childAppCid, childAssetsCid],
      [childBAppCid, childAssetsCid],
    ]);

    let daemonPort: number | null = null;
    let runSeq = 0;

    const prebuilt: ManagedDaemonApp[] = [];
    for (let i = 0; i < 8; i++) prebuilt.push(await createMockChannelApp());
    let mockIdx = 0;

    const runHost: SessionRunHost = {
      resolveAppAssetsBundle: (appCid) => {
        const cid = assetsByApp.get(appCid);
        if (!cid) return Promise.resolve(null);
        return Promise.resolve({
          assetsBundleCid: cid,
          htmlEntries: ["index.html"],
        });
      },
      readAssetBundleFile: async (cid, relPath) => {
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
        const runId = `run-${String(++runSeq)}`;
        return Promise.resolve({
          runId,
          origin: params.origin,
          appCid: params.appCid ?? childAppCid,
          ...(params.target ? { targetCid: childAssetsCid } : {}),
          entryPath: join(dir, "index.js"),
          argv: [],
          supportedSchemas: [],
          logConfig: { enabled: false },
        });
      },
      runIpc: () => Promise.resolve(null),
      finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
      cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
    };

    const registry = new SessionRegistry({
      stateDir: dir,
      runHost,
      getDaemonPort: () => daemonPort,
      getConfiguredConsoleCid: () => consoleAppCid,
      isRunEmbedCapable: (_run, app) =>
        app === consoleAppCid || app === childAppCid,
      isProcessAlive: () => true,
      startManagedApp: () => prebuilt[mockIdx++]!,
    });
    cleanups.push(async () => {
      await registry.shutdown();
    });

    const browserHost = createDaemonBrowserHostHandler(registry, {
      getPort: () => daemonPort,
      ...(maxRpcBodyBytes !== undefined ? { maxRpcBodyBytes } : {}),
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

    return {
      port,
      registry,
      consoleAppCid,
      ordinaryAppCid,
      childAppCid,
      childBAppCid,
      consoleAssetsCid,
      ordinaryAssetsCid,
      childAssetsCid,
    };
  }

  it("TC-12: scopes frame-src to authorized views, not asset CIDs or depth", async () => {
    const fx = await setupHttpFixture("tc-e16-17");
    const { port, registry } = fx;
    const host127 = `127.0.0.1:${String(port)}`;
    const hostLocal = `localhost:${String(port)}`;

    const consoleSession = (
      await registry.execSession({ app: fx.consoleAppCid })
    ).session;
    const ordinarySession = (
      await registry.execSession({ app: fx.ordinaryAppCid })
    ).session;
    const childSession = (await registry.execSession({ app: fx.childAppCid }))
      .session;
    const other = (await registry.execSession({ app: fx.childBAppCid }))
      .session;
    const handle = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: childSession.sessionId },
      { kind: "privileged-console" },
    );

    // 1. Ordinary asset keeps frame-src 'none' + immutable cache
    const ordRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/r/${fx.ordinaryAssetsCid}/index.html`,
      headers: { host: host127 },
    });
    expect(ordRes.status).toBe(200);
    expect(ordRes.headers["cache-control"]).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(ordRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(ordRes.headers["access-control-allow-credentials"]).toBeUndefined();
    const ordCsp = String(ordRes.headers["content-security-policy"] ?? "");
    expect(ordCsp).toContain("frame-src 'none';");
    expect(ordCsp).toContain("base-uri 'none';");
    expect(ordCsp).toContain("object-src 'none';");
    expect(ordCsp).not.toContain("frame-ancestors");

    expect(registry.resolveViewFramePath(other.sessionId)).toBe(
      `/ui/r/${fx.childAssetsCid}/index.html`,
    );
    if (handle.uiKind !== "mcp-app") throw new Error("missing MCP view");
    const entry = new URL(handle.frameUrl);
    const granted = entry.pathname + entry.search;
    expect(entry.searchParams.get("viewGrant")).toMatch(/^[\w-]{32}$/);
    const request = (path: string) =>
      sendRawHttp({ port, method: "HEAD", path, headers: { host: host127 } });
    expect((await request(granted)).headers["cache-control"]).toBe(
      "private, no-cache",
    );
    for (const path of [
      granted + "&viewGrant=other",
      granted.replace("index.html", "other.js"),
      granted + "bad",
    ]) {
      const invalid = await request(path);
      expect(invalid.status).toBe(404);
      expect(invalid.headers["cache-control"]).toBe("no-store");
      expect(invalid.headers["content-security-policy"]).toContain(
        "frame-src 'none'",
      );
    }
    const read = registry.readActiveAssetBundleFile.bind(registry);
    vi.spyOn(registry, "readActiveAssetBundleFile").mockImplementationOnce(
      async (...args) => {
        const result = await read(...args);
        await registry.embedManager.detachEmbed(consoleSession.sessionId, {
          embedId: handle.embedId,
        });
        return result;
      },
    );
    expect((await request(granted)).status).toBe(404);
    expect((await request(granted)).status).toBe(404);
    const childRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/r/${fx.childAssetsCid}/index.html`,
      headers: { host: host127 },
    });
    expect(childRes.status).toBe(200);
    expect(String(childRes.headers["content-security-policy"] ?? "")).toContain(
      "frame-src 'none';",
    );

    const consolePath = registry.resolveViewFramePath(
      consoleSession.sessionId,
    )!;
    const expectedDualFrameSrc = `frame-src http://127.0.0.1:${String(port)}/ui/r/ http://localhost:${String(port)}/ui/r/;`;
    const con127 = await sendRawHttp({
      port,
      method: "GET",
      path: consolePath,
      headers: { host: host127 },
    });
    expect(con127.status).toBe(200);
    expect(con127.headers["cache-control"]).toBe("private, no-cache");
    const con127Csp = String(con127.headers["content-security-policy"] ?? "");
    expect(con127Csp).toContain(expectedDualFrameSrc);
    expect(con127Csp).not.toContain("frame-src *");
    expect(con127Csp).not.toContain("/ui/sessions/");

    const conLocal = await sendRawHttp({
      port,
      method: "GET",
      path: consolePath,
      headers: { host: hostLocal },
    });
    expect(conLocal.status).toBe(200);
    expect(String(conLocal.headers["content-security-policy"] ?? "")).toContain(
      expectedDualFrameSrc,
    );

    // 4. After closing consoleSession, CID is no longer embed-capable and is reclaimed (404)
    await registry.closeSession({ sessionId: consoleSession.sessionId });
    expect((await request(consolePath)).status).toBe(404);
    const reclaimedRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/r/${fx.consoleAssetsCid}/index.html`,
      headers: { host: host127 },
    });
    expect(reclaimedRes.status).toBe(404);

    // TC-E17: Unregistered CID, invalid CID, and path traversal rejected cleanly
    const unregisteredCid = await fakeCid("never-registered");
    expect(
      (
        await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${unregisteredCid}/index.html`,
          headers: { host: host127 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/not-a-cid/index.html`,
          headers: { host: host127 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await sendRawHttp({
          port,
          method: "GET",
          path: `/ui/r/${fx.ordinaryAssetsCid}/../secret.txt`,
          headers: { host: host127 },
        })
      ).status,
    ).toBe(400);

    // Ordinary app.js still served cleanly
    const jsRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/r/${fx.ordinaryAssetsCid}/app.js`,
      headers: { host: host127 },
    });
    expect(jsRes.status).toBe(200);
    expect(jsRes.body).toContain("console.log('ordinary')");
    expect(ordinarySession.sessionId).toBeTruthy();
  });

  it("TC-E18: GET /ui/sessions/:id/embed serves chromeless HTML, strict security headers, and strips ?embedToken via history.replaceState", async () => {
    const fx = await setupHttpFixture("tc-e18");
    const { port, registry } = fx;
    const host = `127.0.0.1:${String(port)}`;

    const consoleSession = (
      await registry.execSession({ app: fx.consoleAppCid })
    ).session;
    const childSession = (await registry.execSession({ app: fx.childAppCid }))
      .session;

    const handle = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: childSession.sessionId },
      { kind: "privileged-console" },
    );
    expect(handle.uiKind).toBe("mcp-app");
    if (handle.uiKind !== "mcp-app") return;

    const shellUrl = new URL(handle.embedShellUrl);
    const res = await sendRawHttp({
      port,
      method: "GET",
      path: `${shellUrl.pathname}${shellUrl.search}`,
      headers: { host },
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");

    const csp = String(res.headers["content-security-policy"] ?? "");
    expect(csp).toContain("default-src 'none';");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+';/);
    expect(csp).toContain("connect-src 'self';");
    expect(csp).toContain("frame-ancestors 'self';");
    expect(csp).not.toContain("frame-ancestors *");
    expect(csp).toContain("base-uri 'none';");
    expect(csp).toContain("form-action 'none'");

    // Chromeless HTML assertions
    expect(res.body).not.toContain("host-bar");
    expect(res.body).not.toContain("close-session-btn");
    expect(res.body).not.toContain("draft-banner");
    expect(res.body).toContain(
      `<iframe id="app-frame" class="app-frame" sandbox="allow-scripts allow-forms" src="/ui/r/${fx.childAssetsCid}/index.html${new URL(handle.frameUrl).search}"></iframe>`,
    );
    expect(res.body).not.toContain("allow-same-origin");

    // Verify inline script strips ?embedToken= via window.history.replaceState
    const scriptMatch = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(
      res.body,
    );
    expect(scriptMatch).not.toBeNull();
    expect(csp).toContain(`script-src 'nonce-${scriptMatch![1]}';`);

    let replacedUrl: string | null = null;
    const mockWindow = {
      location: {
        href: handle.embedShellUrl,
        origin: `http://${host}`,
      },
      history: {
        replaceState: (_state: unknown, _title: string, url: string) => {
          replacedUrl = url;
        },
      },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      innerWidth: 800,
    };
    const mockDocument = {
      getElementById: () => ({ contentWindow: null }),
    };
    runInNewContext(scriptMatch![2]!, {
      window: mockWindow,
      document: mockDocument,
      URL,
      encodeURIComponent,
      EventSource: undefined,
      fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    });
    expect(replacedUrl).toBe(shellUrl.pathname);
    expect(replacedUrl).not.toContain("embedToken");
  });

  it("validates embed HTTP methods and RPC envelopes before dispatch and recovers a missing frame mapping", async () => {
    const fx = await setupHttpFixture("embed-http-boundaries", 1024);
    const { registry, port } = fx;
    const parent = (await registry.execSession({ app: fx.consoleAppCid }))
      .session;
    const child = (await registry.execSession({ app: fx.childAppCid })).session;
    const handle = await registry.embedManager.openEmbed(
      parent.sessionId,
      { kind: "session", sessionId: child.sessionId },
      { kind: "privileged-console" },
    );
    expect(handle.uiKind).toBe("mcp-app");
    if (handle.uiKind !== "mcp-app") throw new Error("Expected MCP view");
    const shell = new URL(handle.embedShellUrl);
    const token = shell.searchParams.get("embedToken")!;
    const headers = {
      host: `127.0.0.1:${String(port)}`,
      [EMBED_TOKEN_HEADER_NAME]: token,
      [UI_RPC_HEADER_NAME]: "1",
    };
    const head = await sendRawHttp({
      port,
      method: "HEAD",
      path: shell.pathname,
      headers,
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    for (const [method, suffix, status] of [
      ["POST", "", 405],
      ["POST", "/events", 405],
      ["GET", "/rpc", 405],
      ["GET", "/unknown", 404],
    ] as const) {
      const response = await sendRawHttp({
        port,
        method,
        path: `${shell.pathname}${suffix}`,
        headers,
      });
      expect(response.status).toBe(status);
    }
    for (const [body, code] of [
      ["{", -32700],
      ["null", -32600],
      [JSON.stringify({ jsonrpc: "1.0", method: "tools/list" }), -32600],
      [JSON.stringify({ jsonrpc: "2.0", method: 7 }), -32600],
    ] as const) {
      const response = await sendRawHttp({
        port,
        method: "POST",
        path: `${shell.pathname}/rpc`,
        headers,
        body,
      });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code } });
    }
    const oversized = await sendRawHttp({
      port,
      method: "POST",
      path: `${shell.pathname}/rpc`,
      headers,
      body: "x".repeat(1025),
    });
    expect(oversized.status).toBe(413);
    const discovery = await sendRawHttp({
      port,
      method: "POST",
      path: `${shell.pathname}/rpc`,
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/list",
        params: [],
      }),
    });
    expect(discovery.status).toBe(200);
    expect(JSON.parse(discovery.body)).toHaveProperty("id", null);
    expect(JSON.parse(discovery.body)).toHaveProperty("result.tools");

    const framePath = vi.spyOn(registry, "resolveViewFramePath");
    framePath.mockReturnValueOnce(null);
    const recovered = await sendRawHttp({
      port,
      method: "GET",
      path: shell.pathname,
      headers,
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toContain(`/ui/r/${fx.childAssetsCid}/index.html`);
    framePath.mockReturnValue(null);
    const unavailable = await sendRawHttp({
      port,
      method: "GET",
      path: shell.pathname,
      headers,
    });
    expect(unavailable.status).toBe(422);
    expect(unavailable.body).toContain("EMBED_NO_UI");
    framePath.mockRestore();
    const snapshot = vi
      .spyOn(registry, "getSessionBrowserSnapshot")
      .mockReturnValueOnce(null);
    const lost = await sendRawHttp({
      port,
      method: "GET",
      path: shell.pathname,
      headers,
    });
    expect(lost.status).toBe(403);
    snapshot.mockRestore();
    const events = await openSseConnection({
      port,
      path: `${shell.pathname}/events?embedToken=${encodeURIComponent(token)}&afterSeq=-1`,
      headers: { host: headers.host },
    });
    expect(events.status).toBe(200);
    await events.waitForText("session_state");
    events.abort();
    const currentSnapshot = registry.getSessionBrowserSnapshot(
      child.sessionId,
    )!;
    const terminalSnapshot = vi
      .spyOn(registry, "getSessionBrowserSnapshot")
      .mockReturnValue({ ...currentSnapshot, status: "finished" });
    const terminalEvents = await openSseConnection({
      port,
      path: `${shell.pathname}/events`,
      headers,
    });
    expect(await terminalEvents.ended).toContain('"status":"finished"');
    terminalSnapshot.mockRestore();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const idleEvents = await openSseConnection({
      port,
      path: `${shell.pathname}/events`,
      headers,
    });
    await idleEvents.waitForText("session_state");
    await vi.advanceTimersByTimeAsync(15_000);
    await idleEvents.waitForText(": keepalive");
    idleEvents.abort();
    await idleEvents.ended;
    vi.useRealTimers();
  });

  it("TC-E19: enforces single-scope embedToken path isolation, SHA-256 storage, sliding TTL refresh, and immediate SSE revocation on detach", async () => {
    const fx = await setupHttpFixture("tc-e19");
    const { port, registry } = fx;
    const host = `127.0.0.1:${String(port)}`;

    const consoleSession = (
      await registry.execSession({ app: fx.consoleAppCid })
    ).session;
    const childA = (await registry.execSession({ app: fx.childAppCid }))
      .session;
    const childB = (await registry.execSession({ app: fx.childBAppCid }))
      .session;

    const handleA = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: childA.sessionId },
      { kind: "privileged-console" },
    );
    expect(handleA.uiKind).toBe("mcp-app");
    if (handleA.uiKind !== "mcp-app") return;

    const rawTokenA = new URL(handleA.embedShellUrl).searchParams.get(
      "embedToken",
    )!;
    expect(rawTokenA.length).toBeGreaterThan(20);

    // Token stored as SHA-256 hash, never plaintext
    const attA = registry.embedManager.getAttachment(handleA.embedId)!;
    expect(attA.surfaceToken.kind).toBe("scoped-token");
    if (attA.surfaceToken.kind === "scoped-token") {
      expect(attA.surfaceToken.tokenHash).toBe(
        createHash("sha256").update(rawTokenA, "utf8").digest("hex"),
      );
      expect(attA.surfaceToken.tokenHash).not.toBe(rawTokenA);
    }

    // 1. Authorized single-scope endpoints succeed
    const embedRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childA.sessionId}/embed?embedToken=${encodeURIComponent(rawTokenA)}`,
      headers: { host },
    });
    expect(embedRes.status).toBe(200);

    const sse = await openSseConnection({
      port,
      path: `/ui/sessions/${childA.sessionId}/embed/events`,
      headers: { host, [EMBED_TOKEN_HEADER_NAME]: rawTokenA },
    });
    expect(sse.status).toBe(200);
    await sse.waitForText("event: session_state");

    const beforeRpcExpiry =
      attA.surfaceToken.kind === "scoped-token"
        ? attA.surfaceToken.expiresAtMs
        : 0;
    await new Promise((r) => setTimeout(r, 15));
    const rpcRes = await sendRawHttp({
      port,
      method: "POST",
      path: `/ui/sessions/${childA.sessionId}/embed/rpc`,
      headers: {
        host,
        "content-type": "application/json",
        [UI_RPC_HEADER_NAME]: "1",
        [EMBED_TOKEN_HEADER_NAME]: rawTokenA,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ping", arguments: {} },
      }),
    });
    expect(rpcRes.status).toBe(200);
    expect(
      (JSON.parse(rpcRes.body) as { result?: unknown }).result,
    ).toBeDefined();
    if (attA.surfaceToken.kind === "scoped-token") {
      expect(attA.surfaceToken.expiresAtMs).toBeGreaterThanOrEqual(
        beforeRpcExpiry,
      );
    }

    // 2. Out-of-scope / malformed requests strictly rejected
    const standaloneRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childA.sessionId}?token=${encodeURIComponent(rawTokenA)}`,
      headers: { host, [EMBED_TOKEN_HEADER_NAME]: rawTokenA },
    });
    expect(standaloneRes.status).toBe(401);

    const closeRes = await sendRawHttp({
      port,
      method: "POST",
      path: `/ui/sessions/${childA.sessionId}/close`,
      headers: {
        host,
        [UI_RPC_HEADER_NAME]: "1",
        [EMBED_TOKEN_HEADER_NAME]: rawTokenA,
      },
      body: "{}",
    });
    expect(closeRes.status).toBe(401);

    const crossSessionRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childB.sessionId}/embed?embedToken=${encodeURIComponent(rawTokenA)}`,
      headers: { host },
    });
    expect(crossSessionRes.status).toBe(403);

    const missingHeaderRpc = await sendRawHttp({
      port,
      method: "POST",
      path: `/ui/sessions/${childA.sessionId}/embed/rpc`,
      headers: {
        host,
        "content-type": "application/json",
        [EMBED_TOKEN_HEADER_NAME]: rawTokenA,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(missingHeaderRpc.status).toBe(403);

    const tamperedToken =
      (rawTokenA[0] === "A" ? "B" : "A") + rawTokenA.slice(1);
    const tamperedRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childA.sessionId}/embed?embedToken=${encodeURIComponent(tamperedToken)}`,
      headers: { host },
    });
    expect(tamperedRes.status).toBe(403);

    // 3. detachEmbed immediately revokes token, emits embed_revoked on active SSE, and closes stream
    await registry.embedManager.detachEmbed(consoleSession.sessionId, {
      embedId: handleA.embedId,
    });
    expect(attA.surfaceToken).toEqual({ kind: "none" });
    expect(
      registry.embedManager.getAttachment(handleA.embedId),
    ).toBeUndefined();

    const fullSseText = await sse.ended;
    expect(fullSseText).toContain("event: embed_revoked");

    for (const check of [
      {
        method: "GET",
        path: `/ui/sessions/${childA.sessionId}/embed?embedToken=${encodeURIComponent(rawTokenA)}`,
        headers: { host },
      },
      {
        method: "GET",
        path: `/ui/sessions/${childA.sessionId}/embed/events`,
        headers: { host, [EMBED_TOKEN_HEADER_NAME]: rawTokenA },
      },
      {
        method: "POST",
        path: `/ui/sessions/${childA.sessionId}/embed/rpc`,
        headers: {
          host,
          "content-type": "application/json",
          [UI_RPC_HEADER_NAME]: "1",
          [EMBED_TOKEN_HEADER_NAME]: rawTokenA,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      },
    ]) {
      const r = await sendRawHttp({ port, ...check });
      expect(r.status).toBe(403);
      expect(r.body).toContain("EMBED_REVOKED");
    }
  });

  it("TC-E20: /embed/events catches up missed state via Last-Event-ID & afterSeq and re-verifies depth/expiry invariants", async () => {
    const fx = await setupHttpFixture("tc-e20");
    const { port, registry } = fx;
    const host = `127.0.0.1:${String(port)}`;

    const consoleSession = (
      await registry.execSession({ app: fx.consoleAppCid })
    ).session;
    const childSession = (
      await registry.openSession({
        target: "ipab://local/note",
        app: fx.childAppCid,
      })
    ).session;
    const handle = await registry.embedManager.openEmbed(
      consoleSession.sessionId,
      { kind: "session", sessionId: childSession.sessionId },
      { kind: "privileged-console" },
    );
    expect(handle.uiKind).toBe("mcp-app");
    if (handle.uiKind !== "mcp-app") return;
    const rawToken = new URL(handle.embedShellUrl).searchParams.get(
      "embedToken",
    )!;

    // 1. Initial SSE connection captures initial eventSeq s0
    const sse1 = await openSseConnection({
      port,
      path: `/ui/sessions/${childSession.sessionId}/embed/events`,
      headers: { host, [EMBED_TOKEN_HEADER_NAME]: rawToken },
    });
    const initialText = await sse1.waitForText("event: session_state");
    const idMatch = /id:\s*(\d+)/.exec(initialText);
    expect(idMatch).not.toBeNull();
    const s0 = Number(idMatch![1]);
    sse1.abort();

    // 2. While disconnected, advance eventSeq via two dirty updates + one confirmed save
    const childSnap = registry.snapshotSession(childSession.sessionId)!;
    const confirmedCid = await fakeCid("saved-v3");
    registry.reportOpenSessionMetadata(childSnap.runId!, {
      sequence: 1,
      revision: 1,
      status: "open",
      inputCid: fx.childAssetsCid,
      dirty: true,
      changedFromInput: true,
    });
    registry.reportOpenSessionMetadata(childSnap.runId!, {
      sequence: 2,
      revision: 2,
      status: "open",
      inputCid: fx.childAssetsCid,
      dirty: true,
      changedFromInput: true,
    });
    registry.reportOpenSessionMetadata(childSnap.runId!, {
      sequence: 3,
      revision: 3,
      status: "open",
      inputCid: fx.childAssetsCid,
      confirmedCid,
      dirty: false,
      changedFromInput: true,
    });
    const s3 = registry.getSessionEventSeq(childSession.sessionId);
    expect(s3).toBeGreaterThan(s0);

    // 3a. Reconnect with Last-Event-ID: s0 -> immediate catch-up snapshot at s3
    const sse2 = await openSseConnection({
      port,
      path: `/ui/sessions/${childSession.sessionId}/embed/events`,
      headers: {
        host,
        [EMBED_TOKEN_HEADER_NAME]: rawToken,
        "last-event-id": String(s0),
      },
    });
    const catchupText = await sse2.waitForText(confirmedCid);
    expect(catchupText).toContain(`id: ${String(s3)}`);
    sse2.abort();

    // 3b. Reconnect with ?afterSeq=s0 -> immediate catch-up snapshot at s3
    const sse3 = await openSseConnection({
      port,
      path: `/ui/sessions/${childSession.sessionId}/embed/events?afterSeq=${String(s0)}`,
      headers: { host, [EMBED_TOKEN_HEADER_NAME]: rawToken },
    });
    const catchupQueryText = await sse3.waitForText(confirmedCid);
    expect(catchupQueryText).toContain(`id: ${String(s3)}`);
    sse3.abort();

    // 3c. Reconnect with Last-Event-ID === s3 -> no duplicate stale snapshot pushed
    const sse4 = await openSseConnection({
      port,
      path: `/ui/sessions/${childSession.sessionId}/embed/events`,
      headers: {
        host,
        [EMBED_TOKEN_HEADER_NAME]: rawToken,
        "last-event-id": String(s3),
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(sse4.chunks.join("")).toBe("");
    sse4.abort();

    // 4a. A path back to the same ancestor App invalidates both HTTP routes.
    const childRec = registry.getEmbedSessionRecord(childSession.sessionId)!;
    childRec.childEmbedIds.add("emb_simulated_subchild");
    const grandChild = (await registry.execSession({ app: fx.consoleAppCid }))
      .session;
    (
      registry.embedManager as unknown as {
        runtimes: Map<string, { attachment: { childSessionId: string } }>;
      }
    ).runtimes.set("emb_simulated_subchild", {
      attachment: { childSessionId: grandChild.sessionId },
    });

    const nestedEmbedRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childSession.sessionId}/embed?embedToken=${encodeURIComponent(rawToken)}`,
      headers: { host },
    });
    expect(nestedEmbedRes.status).toBe(403);
    expect(nestedEmbedRes.body).toContain("EMBED_NESTING_FORBIDDEN");

    const nestedRpcRes = await sendRawHttp({
      port,
      method: "POST",
      path: `/ui/sessions/${childSession.sessionId}/embed/rpc`,
      headers: {
        host,
        "content-type": "application/json",
        [UI_RPC_HEADER_NAME]: "1",
        [EMBED_TOKEN_HEADER_NAME]: rawToken,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(nestedRpcRes.status).toBe(403);
    expect(nestedRpcRes.body).toContain("EMBED_NESTING_FORBIDDEN");

    // Restore graph invariant and test token expiry -> 403 EMBED_REVOKED
    childRec.childEmbedIds.delete("emb_simulated_subchild");
    (
      registry.embedManager as unknown as {
        runtimes: Map<string, unknown>;
      }
    ).runtimes.delete("emb_simulated_subchild");

    const att = registry.embedManager.getAttachment(handle.embedId)!;
    if (att.surfaceToken.kind === "scoped-token") {
      att.surfaceToken = {
        kind: "scoped-token",
        tokenHash: att.surfaceToken.tokenHash,
        expiresAtMs: Date.now() - 1_000,
      };
    }
    const expiredRes = await sendRawHttp({
      port,
      method: "GET",
      path: `/ui/sessions/${childSession.sessionId}/embed?embedToken=${encodeURIComponent(rawToken)}`,
      headers: { host },
    });
    expect(expiredRes.status).toBe(403);
    expect(expiredRes.body).toContain("EMBED_REVOKED");
  });

  it("Issue #7: Daemon Web UI close button does not wait on or abort for in-flight console_embed_events long-poll", async () => {
    const fx = await setupHttpFixture("issue7-close-nonblocking");
    const { port, registry } = fx;
    const host = `127.0.0.1:${String(port)}`;

    const consoleSession = (
      await registry.execSession({ app: fx.consoleAppCid })
    ).session;
    const hostPath = registry.getSessionBrowserHostPath(
      consoleSession.sessionId,
    )!;
    const hostPageRes = await sendRawHttp({
      port,
      method: "GET",
      path: hostPath,
      headers: { host },
    });
    expect(hostPageRes.status).toBe(200);

    const scriptMatch = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(
      hostPageRes.body,
    );
    expect(scriptMatch).not.toBeNull();

    let messageHandler: ((event: unknown) => void) | null = null;
    let closeClickHandler: (() => Promise<void>) | null = null;
    let closePostCalled = false;
    let bannerText = "";

    const frameContentWindow = {
      postMessage: () => {},
    };
    const elements: Record<string, unknown> = {
      "app-frame": {
        contentWindow: frameContentWindow,
        style: {},
      },
      "close-session-btn": {
        style: {},
        disabled: false,
        addEventListener: (type: string, fn: () => Promise<void>) => {
          if (type === "click") closeClickHandler = fn;
        },
      },
      "status-banner": {
        textContent: "",
        classList: {
          add: () => {},
          remove: () => {},
          toggle: () => {},
        },
        set textContentValue(val: string) {
          bannerText = val;
        },
      },
      "session-status": { textContent: "active" },
      "dirty-badge": { style: {} },
      "confirmed-cid-badge": { style: {}, textContent: "" },
    };
    Object.defineProperty(elements["status-banner"], "textContent", {
      get: () => bannerText,
      set: (val: string) => {
        bannerText = val;
      },
    });

    const mockFetch = (
      url: string,
      init?: { readonly body?: string },
    ): Promise<{
      readonly ok: boolean;
      readonly status: number;
      json(): Promise<unknown>;
    }> => {
      if (url.endsWith("/close")) {
        closePostCalled = true;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: "finished",
              saved: false,
              outputCid: null,
            }),
        });
      }
      if (
        url.endsWith("/rpc") &&
        init?.body?.includes("console_embed_events")
      ) {
        // Never resolves — simulates a 20s long-poll still in-flight when Close Session is clicked
        return new Promise(() => {});
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ jsonrpc: "2.0", id: 1, result: {} }),
      });
    };

    runInNewContext(scriptMatch![2]!, {
      window: {
        location: { origin: `http://${host}` },
        matchMedia: () => ({ matches: false }),
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          if (type === "message") messageHandler = fn;
        },
      },
      document: {
        visibilityState: "hidden",
        getElementById: (id: string) => elements[id] ?? null,
      },
      URL,
      encodeURIComponent,
      EventSource: undefined,
      setInterval: () => 1,
      clearInterval: () => {},
      fetch: mockFetch,
    });

    expect(messageHandler).not.toBeNull();
    expect(closeClickHandler).not.toBeNull();

    // Start an in-flight console_embed_events long-poll from the iframe
    messageHandler!({
      source: frameContentWindow,
      origin: "null",
      data: {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "console_embed_events",
          arguments: { embedId: "emb_1" },
        },
      },
    });

    // Clicking Close Session must complete immediately without waiting for console_embed_events
    await closeClickHandler!();
    expect(closePostCalled).toBe(true);
    expect(bannerText).not.toContain("pending App operation failed");
  });
});
