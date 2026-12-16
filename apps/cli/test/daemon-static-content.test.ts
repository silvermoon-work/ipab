import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { importer } from "ipfs-unixfs-importer";
import type { CID } from "multiformats/cid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
import {
  buildStaticAssetCsp,
  STATIC_ASSET_ROUTE_PREFIX,
} from "../src/daemon-static-assets.js";
import {
  buildDocumentStaticContentCsp,
  createStaticContentKernelChannelHandler,
  mimeTypeForStaticContent,
  parseHttpRangeHeader,
  SessionStaticContentRegistry,
  STATIC_CONTENT_ASSETS_CSP,
  STATIC_CONTENT_PERMISSIONS_POLICY,
} from "../src/daemon-static-content.js";

function createTestBlockstore(store: IpfsStore) {
  return {
    get: async function* (cid: CID) {
      yield await store.block.get(cid.toString());
    },
    put: async (cid: CID, bytes: Uint8Array) => {
      await store.put(cid, bytes);
      return cid;
    },
    has: async (cid: CID) => {
      try {
        await store.block.get(cid.toString());
        return true;
      } catch {
        return false;
      }
    },
  };
}

async function putUnixfsFile(
  store: IpfsStore,
  bytes: Uint8Array,
): Promise<CID> {
  let fileCid: CID | undefined;
  for await (const entry of importer(
    [{ content: bytes }],
    createTestBlockstore(store),
    { cidVersion: 1, rawLeaves: true },
  )) {
    fileCid = entry.cid;
  }
  if (!fileCid) {
    throw new Error("Failed to create UnixFS file.");
  }
  return fileCid;
}

async function putUnixfsDirectory(
  store: IpfsStore,
  files: Readonly<Record<string, Uint8Array>>,
): Promise<CID> {
  const entries = Object.entries(files).map(([path, content]) => ({
    path,
    content,
  }));
  let rootCid: CID | undefined;
  for await (const entry of importer(entries, createTestBlockstore(store), {
    wrapWithDirectory: true,
    cidVersion: 1,
    rawLeaves: true,
  })) {
    if (entry.path === "") {
      rootCid = entry.cid;
    }
  }
  if (!rootCid) {
    throw new Error("Failed to create UnixFS directory.");
  }
  return rootCid;
}

interface MockChannelPair {
  readonly serverEndpoint: KernelChannelEndpoint;
  call(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{
    result?: unknown;
    error?: { code: number; message: string; data?: Record<string, unknown> };
  }>;
  close(reason?: string): Promise<void>;
}

function createMockChannelPair(): MockChannelPair {
  let closed = false;
  const serverListeners: Array<(msg: JsonRpcMessage) => void> = [];
  const closeListeners: Array<(reason?: string) => void> = [];
  const pending = new Map<
    number,
    (msg: {
      result?: unknown;
      error?: { code: number; message: string; data?: Record<string, unknown> };
    }) => void
  >();
  let nextId = 1;

  const serverEndpoint: KernelChannelEndpoint = {
    channelId: "ch-test-1",
    name: "ipab.static",
    get closed() {
      return closed;
    },
    send(message: JsonRpcMessage): Promise<void> {
      const id = typeof message.id === "number" ? message.id : null;
      if (id !== null) {
        const resolver = pending.get(id);
        if (resolver) {
          pending.delete(id);
          resolver(message);
        }
      }
      return Promise.resolve();
    },
    onMessage(listener: (message: JsonRpcMessage) => void): () => void {
      serverListeners.push(listener);
      return () => {
        const idx = serverListeners.indexOf(listener);
        if (idx >= 0) serverListeners.splice(idx, 1);
      };
    },
    onClose(listener: (reason?: string) => void): () => void {
      closeListeners.push(listener);
      return () => {
        const idx = closeListeners.indexOf(listener);
        if (idx >= 0) closeListeners.splice(idx, 1);
      };
    },
    close(reason?: string): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      for (const listener of [...closeListeners]) {
        listener(reason);
      }
      return Promise.resolve();
    },
  };

  return {
    serverEndpoint,
    call(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        const request: JsonRpcMessage = {
          jsonrpc: "2.0",
          id,
          method,
          params,
        };
        for (const listener of [...serverListeners]) {
          listener(request);
        }
      });
    },
    close: (reason?: string) => serverEndpoint.close(reason),
  };
}

async function rawHttpGet(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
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
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("daemon-static-content unit helpers", { tags: ["unit"] }, () => {
  it("parses RFC 9110 Range headers including 0-byte and multi-range boundaries", () => {
    expect(parseHttpRangeHeader(undefined, 100)).toEqual({ kind: "full" });
    expect(parseHttpRangeHeader("bytes=0-9", 100)).toEqual({
      kind: "partial",
      start: 0,
      end: 9,
      length: 10,
    });
    expect(parseHttpRangeHeader("bytes=90-", 100)).toEqual({
      kind: "partial",
      start: 90,
      end: 99,
      length: 10,
    });
    expect(parseHttpRangeHeader("bytes=-15", 100)).toEqual({
      kind: "partial",
      start: 85,
      end: 99,
      length: 15,
    });
    expect(parseHttpRangeHeader("bytes=-500", 100)).toEqual({
      kind: "partial",
      start: 0,
      end: 99,
      length: 100,
    });
    expect(parseHttpRangeHeader("bytes=90-9999", 100)).toEqual({
      kind: "partial",
      start: 90,
      end: 99,
      length: 10,
    });
    // Multi-range ignored per RFC 9110 -> full 200
    expect(parseHttpRangeHeader("bytes=0-9, 20-29", 100)).toEqual({
      kind: "full",
    });
    // 0-byte file with Range -> 416
    expect(parseHttpRangeHeader("bytes=0-0", 0)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=-1", 0)).toEqual({
      kind: "unsatisfiable",
    });
    // Invalid / out-of-bounds -> 416
    expect(parseHttpRangeHeader("items=0-9", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=-", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=10-5", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=100-105", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=-0", 100)).toEqual({
      kind: "unsatisfiable",
    });
  });

  it("enforces MIME whitelists separately for assets and document modes", () => {
    expect(mimeTypeForStaticContent("photo.png", "assets")).toBe("image/png");
    expect(mimeTypeForStaticContent("clip.mp4", "assets")).toBe("video/mp4");
    expect(mimeTypeForStaticContent("track.mp3", "assets")).toBe("audio/mpeg");
    expect(mimeTypeForStaticContent("font.woff2", "assets")).toBe("font/woff2");
    expect(mimeTypeForStaticContent("doc.pdf", "assets")).toBe(
      "application/pdf",
    );
    // assets mode rejects executable web files
    expect(mimeTypeForStaticContent("index.html", "assets")).toBeNull();
    expect(mimeTypeForStaticContent("page.htm", "assets")).toBeNull();
    expect(mimeTypeForStaticContent("app.js", "assets")).toBeNull();
    expect(mimeTypeForStaticContent("mod.mjs", "assets")).toBeNull();
    expect(mimeTypeForStaticContent("unknown.exe", "assets")).toBeNull();
    // document mode allows HTML/JS/CSS in addition to media
    expect(mimeTypeForStaticContent("index.html", "document")).toBe(
      "text/html; charset=utf-8",
    );
    expect(mimeTypeForStaticContent("app.js", "document")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(mimeTypeForStaticContent("style.css", "document")).toBe(
      "text/css; charset=utf-8",
    );
    expect(mimeTypeForStaticContent("clip.mp4", "document")).toBe("video/mp4");
    expect(mimeTypeForStaticContent("binary.bin", "document")).toBeNull();
  });

  it("builds dual-mode CSP for /ui/r/ views with localhost and 127.0.0.1 consistency", () => {
    const token = "a".repeat(48);
    const assetsPrefix = `/ui/s/${token}/a/`;
    const documentPrefix = `/ui/s/${token}/d/`;
    const fakeCid =
      "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

    // assets mode only: allows img/media/font/connect, keeps frame-src 'none'
    const assetsCsp = buildStaticAssetCsp(4321, "127.0.0.1:4321", fakeCid, {
      allowEmbedFrames: false,
      staticAssetsPrefix: assetsPrefix,
    });
    expect(assetsCsp).toContain(
      `img-src data: blob: http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321/ui/preview/thumbnail/ http://127.0.0.1:4321/ui/preview/snapshot/ http://127.0.0.1:4321${assetsPrefix}`,
    );
    expect(assetsCsp).toContain(
      `media-src data: blob: http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321${assetsPrefix}`,
    );
    expect(assetsCsp).toContain(
      `font-src data: http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321${assetsPrefix}`,
    );
    expect(assetsCsp).toContain(
      `connect-src http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321${assetsPrefix}`,
    );
    expect(assetsCsp).toContain("frame-src 'none'");

    // document mode on localhost: covers BOTH localhost and 127.0.0.1 origins, never /ui/r/
    const localhostDocCsp = buildStaticAssetCsp(
      4321,
      "localhost:4321",
      fakeCid,
      {
        allowEmbedFrames: false,
        staticAssetsPrefix: assetsPrefix,
        staticDocumentPrefix: documentPrefix,
      },
    );
    expect(localhostDocCsp).toContain(
      `frame-src http://localhost:4321${documentPrefix} http://127.0.0.1:4321${documentPrefix};`,
    );
    expect(localhostDocCsp).toContain(
      `http://localhost:4321${assetsPrefix} http://127.0.0.1:4321${assetsPrefix}`,
    );
    expect(localhostDocCsp).not.toContain(
      `frame-src http://127.0.0.1:4321${STATIC_ASSET_ROUTE_PREFIX}`,
    );

    // document response CSP never contains allow-same-origin
    const mountId = "b".repeat(32);
    const docRespCsp = buildDocumentStaticContentCsp(
      4321,
      "127.0.0.1:4321",
      token,
      mountId,
    );
    expect(docRespCsp).toContain("sandbox allow-scripts allow-forms;");
    expect(docRespCsp).not.toContain("allow-same-origin");
    expect(docRespCsp).toContain(
      `script-src 'unsafe-inline' 'wasm-unsafe-eval' http://127.0.0.1:4321/ui/s/${token}/d/${mountId}/;`,
    );
    expect(docRespCsp).toContain("worker-src 'none'");
    expect(docRespCsp).toContain("frame-src 'none'");
    expect(docRespCsp).toContain("object-src 'none'");
    expect(docRespCsp).toContain("base-uri 'none'");
    expect(docRespCsp).toContain("form-action 'none'");
  });
});

describe(
  "daemon-static-content HTTP streaming, Range, security, and lifecycle",
  { tags: ["unit"] },
  () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        await fn().catch(() => {});
      }
    });

    async function setupHarness() {
      const workDir = await mkdtemp(join(tmpdir(), "ipab-static-content-"));
      const store = new IpfsStore({ dataDir: join(workDir, "store") });
      const retainedCids: Array<{ runId: string; cid: string }> = [];
      let port = 0;

      const registry = new SessionRegistry({
        stateDir: join(workDir, "state"),
        getDaemonPort: () => port,
        runHost: {
          readStaticContentNode: async (path, options) => {
            try {
              return await store.read(
                path,
                options?.signal ? { signal: options.signal } : {},
              );
            } catch (cause) {
              if (options?.signal?.aborted) throw cause;
              return null;
            }
          },
          retainStaticContentCid: (runId, cid) => {
            retainedCids.push({ runId, cid });
            return Promise.resolve();
          },
          prepareRun: () => Promise.reject(new Error("unused")),
          runIpc: () => Promise.reject(new Error("unused")),
          finishRun: () => Promise.reject(new Error("unused")),
          cancelRun: () => Promise.reject(new Error("unused")),
        },
      });

      const handler = createDaemonBrowserHostHandler(registry, {
        getPort: () => port,
      });

      const server: Server = createServer((req, res) => {
        void Promise.resolve(handler(req, res)).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404).end("Unhandled");
          }
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind test HTTP server.");
      }
      port = address.port;

      cleanups.push(async () => {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        await store.close();
        await rm(workDir, { recursive: true, force: true });
      });

      return { store, registry, port, retainedCids };
    }

    it("streams multi-block large files with Range 206/416, multi-range 200, and 0-byte boundary", async () => {
      const { store, registry, port, retainedCids } = await setupHarness();

      // Create > 2.2 MiB deterministic binary payload (spans ~9 256KiB UnixFS blocks)
      const largeSize = 2_300_000;
      const largePayload = Buffer.allocUnsafe(largeSize);
      for (let i = 0; i < largeSize; i += 1) {
        largePayload[i] = (i * 31 + (i >> 8)) & 0xff;
      }
      const emptyPayload = Buffer.alloc(0);

      const dirCid = await putUnixfsDirectory(store, {
        "media/video.mp4": largePayload,
        "media/empty.txt": emptyPayload,
        "media/note.txt": Buffer.from("hello-world", "utf8"),
      });

      const channel = createMockChannelPair();
      const channelHandler = registry.createStaticContentChannel(
        "sess-stream",
        "run-stream",
      );
      const controller = new AbortController();
      await channelHandler.onOpen(channel.serverEndpoint, {
        appCid: dirCid.toString(),
        metadata: { modes: ["assets"] },
        signal: controller.signal,
      });

      const reg = await channel.call("static.register", {
        cid: dirCid.toString(),
        mode: "assets",
        subpath: "media",
      });
      expect(reg.error).toBeUndefined();
      const mount = reg.result as {
        mountId: string;
        baseUrl: string;
        cid: string;
      };
      expect(retainedCids).toEqual([
        { runId: "run-stream", cid: dirCid.toV1().toString() },
      ]);

      const basePath = new URL(mount.baseUrl).pathname;

      // HEAD request -> 200, exact length, empty body
      const headRes = await rawHttpGet(port, `${basePath}video.mp4`, {
        method: "HEAD",
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers["content-type"]).toBe("video/mp4");
      expect(headRes.headers["accept-ranges"]).toBe("bytes");
      expect(headRes.headers["content-length"]).toBe(String(largeSize));
      expect(headRes.headers["content-security-policy"]).toBe(
        STATIC_CONTENT_ASSETS_CSP,
      );
      expect(headRes.headers["access-control-allow-origin"]).toBe("*");
      expect(headRes.headers["permissions-policy"]).toBe(
        STATIC_CONTENT_PERMISSIONS_POLICY,
      );
      expect(headRes.body.byteLength).toBe(0);

      // Full GET of > 2 MiB file
      const fullRes = await rawHttpGet(port, `${basePath}video.mp4`);
      expect(fullRes.status).toBe(200);
      expect(fullRes.body.equals(largePayload)).toBe(true);

      // Mid-stream Range across UnixFS 256KiB block boundary
      const midStart = 1_048_500;
      const midEnd = 1_052_600;
      const midRes = await rawHttpGet(port, `${basePath}video.mp4`, {
        headers: { Range: `bytes=${String(midStart)}-${String(midEnd)}` },
      });
      expect(midRes.status).toBe(206);
      expect(midRes.headers["content-range"]).toBe(
        `bytes ${String(midStart)}-${String(midEnd)}/${String(largeSize)}`,
      );
      expect(midRes.headers["content-length"]).toBe(
        String(midEnd - midStart + 1),
      );
      expect(
        midRes.body.equals(largePayload.subarray(midStart, midEnd + 1)),
      ).toBe(true);

      // Suffix Range
      const suffixRes = await rawHttpGet(port, `${basePath}video.mp4`, {
        headers: { Range: "bytes=-512" },
      });
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers["content-range"]).toBe(
        `bytes ${String(largeSize - 512)}-${String(largeSize - 1)}/${String(largeSize)}`,
      );
      expect(
        suffixRes.body.equals(largePayload.subarray(largeSize - 512)),
      ).toBe(true);

      // Open-ended Range
      const openEndRes = await rawHttpGet(port, `${basePath}video.mp4`, {
        headers: { Range: `bytes=${String(largeSize - 100)}-` },
      });
      expect(openEndRes.status).toBe(206);
      expect(
        openEndRes.body.equals(largePayload.subarray(largeSize - 100)),
      ).toBe(true);

      // Multi-range -> 200 full representation per RFC 9110
      const multiRes = await rawHttpGet(port, `${basePath}note.txt`, {
        headers: { Range: "bytes=0-2, 5-7" },
      });
      expect(multiRes.status).toBe(200);
      expect(multiRes.body.toString("utf8")).toBe("hello-world");

      // Out-of-bounds Range -> 416
      const badRangeRes = await rawHttpGet(port, `${basePath}video.mp4`, {
        headers: { Range: `bytes=${String(largeSize)}-` },
      });
      expect(badRangeRes.status).toBe(416);
      expect(badRangeRes.headers["content-range"]).toBe(
        `bytes */${String(largeSize)}`,
      );

      // 0-byte file: normal GET/HEAD -> 200 + Content-Length: 0; Range -> 416 + bytes */0
      const zeroGet = await rawHttpGet(port, `${basePath}empty.txt`);
      expect(zeroGet.status).toBe(200);
      expect(zeroGet.headers["content-length"]).toBe("0");
      expect(zeroGet.body.byteLength).toBe(0);

      const zeroRange = await rawHttpGet(port, `${basePath}empty.txt`, {
        headers: { Range: "bytes=0-0" },
      });
      expect(zeroRange.status).toBe(416);
      expect(zeroRange.headers["content-range"]).toBe("bytes */0");

      await channel.close();
    });

    it("supports single-file CID assets mount and rejects subpath on single-file CID", async () => {
      const { store, registry, port } = await setupHarness();
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      const fileCid = await putUnixfsFile(store, pngBytes);

      const channel = createMockChannelPair();
      const channelHandler = registry.createStaticContentChannel(
        "sess-file",
        "run-file",
      );
      await channelHandler.onOpen(channel.serverEndpoint, {
        appCid: fileCid.toString(),
        metadata: { modes: ["assets"] },
        signal: new AbortController().signal,
      });

      // Single-file CID + subpath must be rejected
      const bad = await channel.call("static.register", {
        cid: fileCid.toString(),
        mode: "assets",
        subpath: "sub",
      });
      expect(bad.error?.data?.code).toBe("STATIC_INVALID_PARAMS");

      // Single-file CID with fileName works
      const ok = await channel.call("static.register", {
        cid: fileCid.toString(),
        mode: "assets",
        fileName: "hero.png",
      });
      expect(ok.error).toBeUndefined();
      const mount = ok.result as { baseUrl: string; entryUrl: string };
      const res = await rawHttpGet(port, new URL(mount.entryUrl).pathname);
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("image/png");
      expect(res.body.equals(pngBytes)).toBe(true);

      // Direct baseUrl also uses mount.fileName for MIME
      const directRes = await rawHttpGet(port, new URL(mount.baseUrl).pathname);
      expect(directRes.status).toBe(200);
      expect(directRes.headers["content-type"]).toBe("image/png");
      expect(directRes.body.equals(pngBytes)).toBe(true);

      await channel.close();
    });

    it("enforces document mode sandbox CSP, control file exclusion, entry checks, path traversal, and Host checks", async () => {
      const { store, registry, port } = await setupHarness();

      const bundleCid = await putUnixfsDirectory(store, {
        ".bundle.yaml": Buffer.from(
          "type: schema/web-app.json\nentry: site.yaml\n",
          "utf8",
        ),
        "schema/web-app.json": Buffer.from('{"type":"object"}', "utf8"),
        "site.yaml": Buffer.from("title: Demo\nentry: index.html\n", "utf8"),
        "index.html": Buffer.from(
          "<!doctype html><script src='./app.js'></script>",
          "utf8",
        ),
        "app.js": Buffer.from("console.log('ok');", "utf8"),
        "secret.txt": Buffer.from("secret", "utf8"),
      });

      // Channel without document mode must reject document registration
      const assetsOnly = createMockChannelPair();
      await registry
        .createStaticContentChannel("sess-a-only", "run-a-only")
        .onOpen(assetsOnly.serverEndpoint, {
          appCid: bundleCid.toString(),
          signal: new AbortController().signal,
        });
      const deniedMode = await assetsOnly.call("static.register", {
        cid: bundleCid.toString(),
        mode: "document",
        entry: "index.html",
      });
      expect(deniedMode.error?.data?.code).toBe("STATIC_MODE_NOT_ENABLED");

      // Also verify assets mode rejects HTML/JS
      const assetsReg = await assetsOnly.call("static.register", {
        cid: bundleCid.toString(),
        mode: "assets",
      });
      const assetsBasePath = new URL(
        (assetsReg.result as { baseUrl: string }).baseUrl,
      ).pathname;
      const htmlInAssets = await rawHttpGet(
        port,
        `${assetsBasePath}index.html`,
      );
      expect(htmlInAssets.status).toBe(415);
      await assetsOnly.close();

      // Now open with document mode enabled
      const docChannel = createMockChannelPair();
      await registry
        .createStaticContentChannel("sess-doc", "run-doc")
        .onOpen(docChannel.serverEndpoint, {
          appCid: bundleCid.toString(),
          metadata: { modes: ["assets", "document"] },
          signal: new AbortController().signal,
        });

      // Entry targeting control/excluded files must be rejected
      const badEntryControl = await docChannel.call("static.register", {
        cid: bundleCid.toString(),
        mode: "document",
        entry: ".bundle.yaml",
      });
      expect(badEntryControl.error?.data?.code).toBe("STATIC_INVALID_PARAMS");

      const badEntryExcluded = await docChannel.call("static.register", {
        cid: bundleCid.toString(),
        mode: "document",
        entry: "index.html",
        excludePaths: ["index.html"],
      });
      expect(badEntryExcluded.error?.data?.code).toBe("STATIC_INVALID_PARAMS");

      // Valid document mount with excludeManifestEntry: true
      const docReg = await docChannel.call("static.register", {
        cid: bundleCid.toString(),
        mode: "document",
        entry: "index.html",
        excludeManifestEntry: true,
        excludePaths: ["secret.txt"],
      });
      expect(docReg.error).toBeUndefined();
      const docMount = docReg.result as {
        mountId: string;
        baseUrl: string;
        entryUrl: string;
      };
      const docBasePath = new URL(docMount.baseUrl).pathname;

      // Serve index.html and verify strict sandbox CSP & ACAO: null
      const indexRes = await rawHttpGet(
        port,
        new URL(docMount.entryUrl).pathname,
      );
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(indexRes.headers["access-control-allow-origin"]).toBe("null");
      expect(indexRes.headers["cache-control"]).toBe("private, no-store");
      expect(indexRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(indexRes.headers["referrer-policy"]).toBe("no-referrer");
      const csp = String(indexRes.headers["content-security-policy"] ?? "");
      expect(csp).toContain("sandbox allow-scripts allow-forms;");
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).toContain(
        `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${docMount.baseUrl};`,
      );
      expect(csp).toContain("frame-src 'none'");

      // Relative JS asset works
      const jsRes = await rawHttpGet(port, `${docBasePath}app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers["content-type"]).toBe(
        "text/javascript; charset=utf-8",
      );

      // Control files & excluded paths return 404
      expect(
        (await rawHttpGet(port, `${docBasePath}.bundle.yaml`)).status,
      ).toBe(404);
      expect(
        (await rawHttpGet(port, `${docBasePath}schema/web-app.json`)).status,
      ).toBe(404);
      expect((await rawHttpGet(port, `${docBasePath}site.yaml`)).status).toBe(
        404,
      );
      expect((await rawHttpGet(port, `${docBasePath}secret.txt`)).status).toBe(
        404,
      );

      // Path traversal attacks rejected
      for (const badPath of [
        `${docBasePath}../app.js`,
        `${docBasePath}%2e%2e/app.js`,
        `${docBasePath}a%2fb.js`,
        `${docBasePath}a%5cb.js`,
        `${docBasePath}app.js%00.png`,
      ]) {
        const res = await rawHttpGet(port, badPath);
        expect([400, 404]).toContain(res.status);
      }

      // Forged Host header -> 403
      const forgedHost = await rawHttpGet(port, `${docBasePath}app.js`, {
        headers: { Host: `evil.example:${String(port)}` },
      });
      expect(forgedHost.status).toBe(403);

      // Unregister immediately returns 404
      const unreg = await docChannel.call("static.unregister", {
        mountId: docMount.mountId,
      });
      expect(unreg.result).toEqual({ removed: true });
      expect((await rawHttpGet(port, `${docBasePath}app.js`)).status).toBe(404);

      await docChannel.close();
    });

    it("issues non-embed viewGrants for ipab.static sessions, invalidates on channel open/close, and blocks cross-session grants", async () => {
      const { store, registry, port } = await setupHarness();

      const assetBundleCid = await putUnixfsDirectory(store, {
        "index.html": Buffer.from(
          "<!doctype html><div id='app'></div>",
          "utf8",
        ),
      });

      // Seed two active non-embed sessions inside SessionRegistry
      const sessionsMap = (
        registry as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;
      const makeSession = (sessionId: string, runId: string) => ({
        sessionId,
        runId,
        mode: "open",
        origin: "daemon",
        status: "active",
        appCid: assetBundleCid.toV1().toString(),
        assetsBundleCid: assetBundleCid.toV1().toString(),
        assetsBundleCids: [assetBundleCid.toV1().toString()],
        views: [
          {
            uri: "ui://app/main",
            name: "Main",
            assetEntry: "index.html",
          },
        ],
        invalidAssetRootViewUris: new Set<string>(),
        resolvedAssetBundles: new Map([
          [
            "resources/mcp",
            {
              assetsBundleCid: assetBundleCid.toV1().toString(),
              htmlEntries: ["index.html"],
            },
          ],
        ]),
        inlineAssetViews: new Map<string, { cid: string; bytes: Uint8Array }>(),
        embeddedViewports: new Map(),
      });
      sessionsMap.set("sess-1", makeSession("sess-1", "run-1"));
      sessionsMap.set("sess-2", makeSession("sess-2", "run-2"));

      // Wire readAssetBundleFile for /ui/r/ serving
      (
        registry as unknown as {
          runHost: {
            readAssetBundleFile?: (
              cid: string,
              rel: string,
            ) => Promise<{ kind: "file"; bytes: Uint8Array }>;
          };
        }
      ).runHost.readAssetBundleFile = async (cid, rel) => {
        const node = await store.read(`${cid}/${rel}`);
        if (node.type === "directory") throw new Error("dir");
        const chunks: Uint8Array[] = [];
        for await (const c of node.content()) chunks.push(c);
        return { kind: "file", bytes: Buffer.concat(chunks) };
      };

      // Before ipab.static opens: normal non-embed session gets bare path (no ?viewGrant) & immutable cache
      const barePath = registry.resolveViewFramePath("sess-1", "ui://app/main");
      expect(barePath).toBe(
        `/ui/r/${assetBundleCid.toV1().toString()}/index.html`,
      );
      const bareRes = await rawHttpGet(port, barePath!);
      expect(bareRes.status).toBe(200);
      expect(bareRes.headers["cache-control"]).toBe(
        "private, max-age=31536000, immutable",
      );
      expect(String(bareRes.headers["content-security-policy"])).toContain(
        "frame-src 'none'",
      );

      // Open ipab.static with document mode on sess-1
      const channel = createMockChannelPair();
      await registry
        .createStaticContentChannel("sess-1", "run-1")
        .onOpen(channel.serverEndpoint, {
          appCid: assetBundleCid.toString(),
          metadata: { modes: ["assets", "document"] },
          signal: new AbortController().signal,
        });

      const grantPath = registry.resolveViewFramePath(
        "sess-1",
        "ui://app/main",
      );
      expect(grantPath).toContain("?viewGrant=");

      // sess-2 (no ipab.static) still gets bare path
      expect(registry.resolveViewFramePath("sess-2", "ui://app/main")).toBe(
        barePath,
      );

      // Valid grant serves /ui/r/ with no-store and scoped frame-src to sess-1's /ui/s/<token>/d/
      const grantInfo =
        registry.staticContentRegistry.getSessionGrantInfo("sess-1")!;
      const grantedRes = await rawHttpGet(port, grantPath!);
      expect(grantedRes.status).toBe(200);
      expect(grantedRes.headers["cache-control"]).toBe("private, no-store");
      const grantedCsp = String(grantedRes.headers["content-security-policy"]);
      expect(grantedCsp).toContain(
        `frame-src http://127.0.0.1:${String(port)}${grantInfo.documentPrefix!};`,
      );
      expect(grantedCsp).not.toContain(
        `frame-src http://127.0.0.1:${String(port)}/ui/r/`,
      );

      // Cross-path grant reuse fails -> 404
      const grantKey = new URL(
        `http://127.0.0.1${grantPath!}`,
      ).searchParams.get("viewGrant")!;
      const wrongPathRes = await rawHttpGet(
        port,
        `/ui/r/${assetBundleCid.toV1().toString()}/other.html?viewGrant=${grantKey}`,
      );
      expect(wrongPathRes.status).toBe(404);

      // Closing ipab.static immediately revokes both mounts and viewGrant -> 404
      await channel.close();
      const afterCloseRes = await rawHttpGet(port, grantPath!);
      expect(afterCloseRes.status).toBe(404);
      expect(registry.resolveViewFramePath("sess-1", "ui://app/main")).toBe(
        barePath,
      );
    });

    it("enforces per-session mount limits and immediately revokes on session termination", async () => {
      const { store, port } = await setupHarness();
      const fileCid = await putUnixfsFile(store, Buffer.from("ok", "utf8"));
      const onChanged = vi.fn();
      const limited = new SessionStaticContentRegistry({
        maxMountsPerSession: 2,
        onSessionGrantChanged: onChanged,
      });

      const host = {
        sessionId: "sess-limit",
        runId: "run-limit",
        getPort: () => port,
        readNode: (path: string, options?: { readonly signal?: AbortSignal }) =>
          store.read(path, options?.signal ? { signal: options.signal } : {}),
      };

      const channel = createMockChannelPair();
      await createStaticContentKernelChannelHandler(limited, host).onOpen(
        channel.serverEndpoint,
        {
          appCid: fileCid.toString(),
          metadata: { modes: ["assets"] },
          signal: new AbortController().signal,
        },
      );
      expect(onChanged).toHaveBeenCalledWith("sess-limit");

      const m1 = await channel.call("static.register", {
        cid: fileCid.toString(),
        fileName: "a.txt",
      });
      const m2 = await channel.call("static.register", {
        cid: fileCid.toString(),
        fileName: "b.txt",
      });
      const m3 = await channel.call("static.register", {
        cid: fileCid.toString(),
        fileName: "c.txt",
      });
      expect(m1.error).toBeUndefined();
      expect(m2.error).toBeUndefined();
      expect(m3.error?.data?.code).toBe("STATIC_MOUNT_LIMIT_EXCEEDED");

      const list = await channel.call("static.list");
      expect((list.result as { mounts: unknown[] }).mounts).toHaveLength(2);

      limited.revokeSession("sess-limit");
      expect(limited.mountCount).toBe(0);
      expect(limited.getSessionGrantInfo("sess-limit")).toBeNull();
    });
  },
);
