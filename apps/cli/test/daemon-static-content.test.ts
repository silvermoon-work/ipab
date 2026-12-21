import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { IpfsStore, type UnixfsNode } from "@ipab/ipfs-store";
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
  DEFAULT_MAX_STATIC_EXCLUDE_PATHS,
  handleStaticContentRequest,
  mimeTypeForStaticContent,
  parseHttpRangeHeader,
  SessionStaticContentRegistry,
  STATIC_CONTENT_ASSETS_CSP,
  STATIC_CONTENT_PERMISSIONS_POLICY,
  type StaticContentChannelHost,
  type StaticContentRegisterParams,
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
    expect(parseHttpRangeHeader("bytes=abc-def", 100)).toEqual({
      kind: "unsatisfiable",
    });
    expect(parseHttpRangeHeader("bytes=1-2-3", 100)).toEqual({
      kind: "unsatisfiable",
    });
  });

  it("enforces MIME whitelists separately for assets and document modes", () => {
    expect(mimeTypeForStaticContent("photo.png", "assets")).toBe("image/png");
    expect(mimeTypeForStaticContent("nested/dir/photo.png", "assets")).toBe(
      "image/png",
    );
    expect(mimeTypeForStaticContent("README", "assets")).toBeNull();
    expect(mimeTypeForStaticContent(".hidden", "assets")).toBeNull();
    expect(mimeTypeForStaticContent("dir/.hidden", "document")).toBeNull();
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

    // assets mode only: allows img/media/font/connect, keeps frame-src 'none', and does NOT grant /ui/preview/
    const assetsCsp = buildStaticAssetCsp(4321, "127.0.0.1:4321", fakeCid, {
      allowEmbedFrames: false,
      staticAssetsPrefix: assetsPrefix,
    });
    expect(assetsCsp).toContain(
      `img-src data: blob: http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321${assetsPrefix};`,
    );
    expect(assetsCsp).not.toContain("/ui/preview/");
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

    // assets mode + explicit allowPreviewImages: appends /ui/preview/ before staticAssetsPrefix on img-src only
    const assetsWithPreviewCsp = buildStaticAssetCsp(
      4321,
      "127.0.0.1:4321",
      fakeCid,
      {
        allowEmbedFrames: false,
        allowPreviewImages: true,
        staticAssetsPrefix: assetsPrefix,
      },
    );
    expect(assetsWithPreviewCsp).toContain(
      `img-src data: blob: http://127.0.0.1:4321/ui/r/${fakeCid}/ http://127.0.0.1:4321/ui/preview/thumbnail/ http://127.0.0.1:4321/ui/preview/snapshot/ http://127.0.0.1:4321${assetsPrefix};`,
    );
    expect(assetsWithPreviewCsp).toContain("frame-src 'none'");

    // document mode on localhost: covers BOTH localhost and 127.0.0.1 origins, never /ui/r/ or /ui/preview/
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
    expect(localhostDocCsp).not.toContain("/ui/preview/");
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

    const localhostDocRespCsp = buildDocumentStaticContentCsp(
      4321,
      "LOCALHOST:4321",
      token,
      mountId,
    );
    expect(localhostDocRespCsp).toContain(
      `script-src 'unsafe-inline' 'wasm-unsafe-eval' http://localhost:4321/ui/s/${token}/d/${mountId}/;`,
    );
    const defaultHostDocRespCsp = buildDocumentStaticContentCsp(
      4321,
      undefined,
      token,
      mountId,
    );
    expect(defaultHostDocRespCsp).toContain(
      `script-src 'unsafe-inline' 'wasm-unsafe-eval' http://127.0.0.1:4321/ui/s/${token}/d/${mountId}/;`,
    );
  });

  it("enforces independent in-memory allowPreviewImages viewGrants across observe/embed/static, detached, child non-inheritance, key rotation, TTL, and revocation", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "ipab-preview-grant-unit-"));
    try {
      const consoleAppCid =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const ordinaryAppCid =
        "bafkreifjjcie6lypi6ny7amxnfftagclbuxndqonfipmb64f2km2devei4";
      const assetCid =
        "bafkreia2bm3l7b5y33w6a3o7o7l6l2k5m7x3v7c3x5m7k3v5c7m3k5v7c3";

      const embedCapable = new Set<string>();
      let previewCapable = new Set<string>();
      const registry = new SessionRegistry({
        stateDir: workDir,
        isRunEmbedCapable: (runId, appCid) =>
          embedCapable.has(`${runId}:${appCid}`),
        isRunPreviewCapable: (runId, appCid) =>
          previewCapable.has(`${runId}:${appCid}`),
      });

      const sessionsMap = (
        registry as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;

      const makeSession = (
        sessionId: string,
        runId: string,
        appCid: string,
        status: "active" | "detached" | "finished" = "active",
      ) => ({
        sessionId,
        runId,
        mode: "exec",
        origin: "daemon",
        status,
        appCid,
        assetsBundleCid: assetCid,
        assetsBundleCids: [assetCid],
        views: [
          {
            uri: "ui://ipab/system-console",
            name: "Console",
            assetEntry: "console.html",
          },
        ],
        invalidAssetRootViewUris: new Set<string>(),
        resolvedAssetBundles: new Map([
          [
            "resources/mcp",
            {
              assetsBundleCid: assetCid,
              htmlEntries: ["console.html"],
            },
          ],
        ]),
        inlineAssetViews: new Map<string, { cid: string; bytes: Uint8Array }>(),
        embeddedViewports: new Map<
          string,
          { embedId: string; expiresAt: number }
        >(),
      });

      const basePath = `/ui/r/${assetCid}/console.html`;
      const extractKey = (framePath: string | null): string => {
        expect(framePath).toContain("?viewGrant=");
        return new URL(`http://127.0.0.1${framePath!}`).searchParams.get(
          "viewGrant",
        )!;
      };

      // 1. Observe-only (preview=true, embed=false) vs embed-only (preview=false, embed=true) separation
      sessionsMap.set(
        "sess-preview",
        makeSession("sess-preview", "sess-preview", consoleAppCid),
      );
      sessionsMap.set(
        "sess-embed-only",
        makeSession("sess-embed-only", "sess-embed-only", ordinaryAppCid),
      );
      previewCapable.add(`sess-preview:${consoleAppCid}`);
      embedCapable.add(`sess-embed-only:${ordinaryAppCid}`);

      const previewFrame = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
      );
      const previewKey = extractKey(previewFrame);
      expect(registry.resolveViewGrant(previewKey, basePath)).toEqual({
        allowEmbedFrames: false,
        allowPreviewImages: true,
      });

      const embedOnlyFrame = registry.resolveViewFramePath(
        "sess-embed-only",
        "ui://ipab/system-console",
      );
      const embedOnlyKey = extractKey(embedOnlyFrame);
      expect(embedOnlyKey).not.toBe(previewKey);
      expect(registry.resolveViewGrant(embedOnlyKey, basePath)).toEqual({
        allowEmbedFrames: true,
        allowPreviewImages: false,
      });

      // 2. Reuse when unchanged; detached status keeps preview grant valid
      expect(
        registry.resolveViewFramePath(
          "sess-preview",
          "ui://ipab/system-console",
        ),
      ).toBe(previewFrame);
      sessionsMap.get("sess-preview")!.status = "detached";
      expect(registry.resolveViewGrant(previewKey, basePath)).toEqual({
        allowEmbedFrames: false,
        allowPreviewImages: true,
      });

      // 3. Mismatched runId !== sessionId or invalid appCid never receives preview
      sessionsMap.set(
        "sess-mismatch-run",
        makeSession("sess-mismatch-run", "other-run", consoleAppCid),
      );
      previewCapable.add(`other-run:${consoleAppCid}`);
      expect(
        registry.resolveViewFramePath(
          "sess-mismatch-run",
          "ui://ipab/system-console",
        ),
      ).toBe(basePath);

      sessionsMap.set(
        "sess-bad-cid",
        makeSession("sess-bad-cid", "sess-bad-cid", "not-a-cid"),
      );
      previewCapable.add("sess-bad-cid:not-a-cid");
      expect(
        registry.resolveViewFramePath(
          "sess-bad-cid",
          "ui://ipab/system-console",
        ),
      ).toBe(basePath);

      // 4. Embedded child view does NOT inherit preview (embedId present -> allowPreviewImages: false; embedId === null -> bare)
      embedCapable.add(`sess-preview:${consoleAppCid}`);
      (
        sessionsMap.get("sess-preview")!.embeddedViewports as Map<
          string,
          unknown
        >
      ).set("embed-child-1", {
        embedId: "embed-child-1",
        viewUri: "ui://ipab/system-console",
        surfaceToken: {
          kind: "scoped-token",
          expiresAtMs: Date.now() + 60_000,
        },
      });
      const childEmbedPath = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
        "embed-child-1",
      );
      const childKey = extractKey(childEmbedPath);
      expect(childKey).not.toBe(previewKey);
      expect(registry.resolveViewGrant(childKey, basePath)).toEqual({
        allowEmbedFrames: true,
        allowPreviewImages: false,
      });
      expect(
        registry.resolveViewFramePath(
          "sess-preview",
          "ui://ipab/system-console",
          null,
        ),
      ).toBe(basePath);

      // 5. Rotating capability (e.g. losing preview while keeping embed/static) invalidates old key rather than upgrading/downgrading in place
      const staticChannel = createMockChannelPair();
      await registry
        .createStaticContentChannel("sess-preview", "sess-preview")
        .onOpen(staticChannel.serverEndpoint, {
          appCid: consoleAppCid,
          metadata: { modes: ["assets"] },
          signal: new AbortController().signal,
        });
      // Opening static channel invalidates previous previewKey
      expect(registry.resolveViewGrant(previewKey, basePath)).toBeNull();

      const previewAndStaticFrame = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
      );
      const previewAndStaticKey = extractKey(previewAndStaticFrame);
      expect(
        registry.resolveViewGrant(previewAndStaticKey, basePath),
      ).toMatchObject({
        allowEmbedFrames: true,
        allowPreviewImages: true,
      });

      // Losing preview capability while embed + static remain active MUST reject old key on resolveViewGrant
      previewCapable = new Set<string>();
      expect(
        registry.resolveViewGrant(previewAndStaticKey, basePath),
      ).toBeNull();
      // Re-issuing produces a brand-new key without preview
      const downgradedFrame = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
      );
      const downgradedKey = extractKey(downgradedFrame);
      expect(downgradedKey).not.toBe(previewAndStaticKey);
      expect(registry.resolveViewGrant(downgradedKey, basePath)).toMatchObject({
        allowEmbedFrames: true,
        allowPreviewImages: false,
      });

      // 6. revokePreviewViewGrants removes ONLY preview keys and leaves non-preview keys intact
      previewCapable.add(`sess-preview:${consoleAppCid}`);
      const reissuedPreviewFrame = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
      );
      const reissuedPreviewKey = extractKey(reissuedPreviewFrame);
      expect(reissuedPreviewKey).not.toBe(downgradedKey);
      // Old downgraded key was deleted upon re-issue
      expect(registry.resolveViewGrant(downgradedKey, basePath)).toBeNull();

      registry.revokePreviewViewGrants();
      expect(
        registry.resolveViewGrant(reissuedPreviewKey, basePath),
      ).toBeNull();
      // Non-preview session's embedOnlyKey survives revokePreviewViewGrants untouched
      expect(registry.resolveViewGrant(embedOnlyKey, basePath)).toEqual({
        allowEmbedFrames: true,
        allowPreviewImages: false,
      });

      // 7. TTL expiration invalidates preview key
      const ttlFrame = registry.resolveViewFramePath(
        "sess-preview",
        "ui://ipab/system-console",
      );
      const ttlKey = extractKey(ttlFrame);
      const viewGrantsMap = (
        registry as unknown as {
          assetsService: {
            viewGrants: Map<string, { expires: number }>;
          };
        }
      ).assetsService.viewGrants;
      viewGrantsMap.get(ttlKey)!.expires = Date.now() - 1;
      expect(registry.resolveViewGrant(ttlKey, basePath)).toBeNull();

      await staticChannel.close();
      // 8. Finished session revokes existing preview grant and never resolves a frame path
      const activeBeforeFinishKey = extractKey(
        registry.resolveViewFramePath(
          "sess-preview",
          "ui://ipab/system-console",
        ),
      );
      sessionsMap.get("sess-preview")!.status = "finished";
      expect(
        registry.resolveViewGrant(activeBeforeFinishKey, basePath),
      ).toBeNull();
      expect(
        registry.resolveViewFramePath(
          "sess-preview",
          "ui://ipab/system-console",
        ),
      ).toBeNull();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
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

    async function setupHarness(options?: {
      readonly isRunEmbedCapable?: (runId: string, appCid: string) => boolean;
    }) {
      const workDir = await mkdtemp(join(tmpdir(), "ipab-static-content-"));
      const store = new IpfsStore({ dataDir: join(workDir, "store") });
      const retainedCids: Array<{ runId: string; cid: string }> = [];
      let port = 0;

      const registry = new SessionRegistry({
        stateDir: join(workDir, "state"),
        getDaemonPort: () => port,
        ...(options?.isRunEmbedCapable
          ? { isRunEmbedCapable: options.isRunEmbedCapable }
          : {}),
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

    it("TC-06: combines startup default allowEmbedFrames with ipab.static document mode and revokes grants on channel transitions", async () => {
      const { store, registry, port } = await setupHarness({
        isRunEmbedCapable: () => true,
      });
      const assetBundleCid = await putUnixfsDirectory(store, {
        "index.html": Buffer.from("<!doctype html><p>embed+static</p>", "utf8"),
      });

      const sessionsMap = (
        registry as unknown as {
          sessions: Map<string, Record<string, unknown>>;
        }
      ).sessions;
      sessionsMap.set("sess-embed", {
        sessionId: "sess-embed",
        runId: "sess-embed",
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

      // Step 1: Startup default allowEmbedFrames -> ?viewGrant=<grant1>, private, no-cache, /ui/r/ only
      const grant1Path = registry.resolveViewFramePath(
        "sess-embed",
        "ui://app/main",
      );
      expect(grant1Path).toContain("?viewGrant=");
      const res1 = await rawHttpGet(port, grant1Path!);
      expect(res1.status).toBe(200);
      expect(res1.headers["cache-control"]).toBe("private, no-cache");
      const csp1 = String(res1.headers["content-security-policy"]);
      expect(csp1).toContain(`http://127.0.0.1:${String(port)}/ui/r/`);
      expect(csp1).toContain(`http://localhost:${String(port)}/ui/r/`);
      expect(csp1).not.toContain("/ui/s/");

      // Step 2: Open ipab.static document mode -> grant1 revoked (404 + no-store), grant2 gets private, no-store + /ui/r/ + /ui/s/<token>/d/
      const channel = createMockChannelPair();
      await registry
        .createStaticContentChannel("sess-embed", "sess-embed")
        .onOpen(channel.serverEndpoint, {
          appCid: assetBundleCid.toString(),
          metadata: { modes: ["assets", "document"] },
          signal: new AbortController().signal,
        });
      const grant1Revoked = await rawHttpGet(port, grant1Path!);
      expect(grant1Revoked.status).toBe(404);
      expect(grant1Revoked.headers["cache-control"]).toBe("no-store");

      const grant2Path = registry.resolveViewFramePath(
        "sess-embed",
        "ui://app/main",
      );
      expect(grant2Path).toContain("?viewGrant=");
      expect(grant2Path).not.toBe(grant1Path);
      const grantInfo =
        registry.staticContentRegistry.getSessionGrantInfo("sess-embed")!;
      const res2 = await rawHttpGet(port, grant2Path!);
      expect(res2.status).toBe(200);
      expect(res2.headers["cache-control"]).toBe("private, no-store");
      const csp2 = String(res2.headers["content-security-policy"]);
      expect(csp2).toContain(`http://127.0.0.1:${String(port)}/ui/r/`);
      expect(csp2).toContain(
        `http://127.0.0.1:${String(port)}${grantInfo.documentPrefix!}`,
      );

      // Step 3: Close ipab.static -> grant2 revoked (404 + no-store), grant3 falls back to private, no-cache + /ui/r/ only
      await channel.close();
      const grant2Revoked = await rawHttpGet(port, grant2Path!);
      expect(grant2Revoked.status).toBe(404);
      expect(grant2Revoked.headers["cache-control"]).toBe("no-store");

      const grant3Path = registry.resolveViewFramePath(
        "sess-embed",
        "ui://app/main",
      );
      expect(grant3Path).toContain("?viewGrant=");
      const res3 = await rawHttpGet(port, grant3Path!);
      expect(res3.status).toBe(200);
      expect(res3.headers["cache-control"]).toBe("private, no-cache");
      const csp3 = String(res3.headers["content-security-policy"]);
      expect(csp3).toContain(`http://127.0.0.1:${String(port)}/ui/r/`);
      expect(csp3).not.toContain("/ui/s/");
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

    it("validates registerMount parameters, limits, async races, scope lifecycle, and registry helpers", async () => {
      const { store, port } = await setupHarness();
      const fileCid = (
        await putUnixfsFile(store, Buffer.from("png", "utf8"))
      ).toString();
      const dirCid = (
        await putUnixfsDirectory(store, {
          "index.html": Buffer.from("<html>ok</html>", "utf8"),
          "sub/page.htm": Buffer.from("<html>sub</html>", "utf8"),
          "sub/img.png": Buffer.from("img", "utf8"),
          "plain.txt": Buffer.from("txt", "utf8"),
        })
      ).toString();

      const onChanged = vi.fn();
      const reg = new SessionStaticContentRegistry({
        maxMountsPerSession: 4,
        maxGlobalMounts: 2,
        onSessionGrantChanged: onChanged,
      });

      // Empty modes defaults to ["assets"]; re-opening merges new modes and is idempotent for existing modes
      const g1 = reg.openSessionScope("s1", "r1", []);
      expect(g1.modesKey).toBe("a");
      expect(g1.assetsPrefix).toBeDefined();
      expect(g1.documentPrefix).toBeUndefined();
      expect(reg.hasSessionGrant("s1")).toBe(true);
      expect(reg.hasSessionGrant("missing")).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(1);

      const g1Same = reg.openSessionScope("s1", "r1", ["assets"]);
      expect(g1Same.sessionToken).toBe(g1.sessionToken);
      expect(onChanged).toHaveBeenCalledTimes(1);

      const g1Both = reg.openSessionScope("s1", "r1", ["document"]);
      expect(g1Both.modesKey).toBe("a,d");
      expect(g1Both.documentPrefix).toBeDefined();
      expect(onChanged).toHaveBeenCalledTimes(2);

      // Document-only session omits assetsPrefix
      const gDocOnly = reg.openSessionScope("s-doc", null, ["document"]);
      expect(gDocOnly.modesKey).toBe("d");
      expect(gDocOnly.assetsPrefix).toBeUndefined();
      expect(gDocOnly.documentPrefix).toBeDefined();

      // Lookup/unregister/list edge cases
      expect(reg.unregisterMount("missing", "a".repeat(32))).toEqual({
        removed: false,
      });
      expect(reg.unregisterMount("s1", "a".repeat(32))).toEqual({
        removed: false,
      });
      expect(reg.listMounts("missing", port)).toEqual({ mounts: [] });
      expect(reg.lookupMount("short", "assets", "a".repeat(32))).toBeNull();
      expect(reg.lookupMount(g1.sessionToken, "assets", "short")).toBeNull();
      expect(
        reg.lookupMount("f".repeat(48), "assets", "a".repeat(32)),
      ).toBeNull();

      const makeHost = (
        overrides: Partial<StaticContentChannelHost> = {},
      ): StaticContentChannelHost => ({
        sessionId: "s1",
        runId: "r1",
        getPort: () => port,
        readNode: (path, options) =>
          store.read(path, options?.signal ? { signal: options.signal } : {}),
        ...overrides,
      });

      const expectCode = async (
        host: StaticContentChannelHost,
        params: Record<string, unknown>,
        code: string,
        signal?: AbortSignal,
      ) => {
        await expect(
          reg.registerMount(
            host,
            params as unknown as StaticContentRegisterParams,
            signal,
          ),
        ).rejects.toMatchObject({ code });
      };

      // Host / scope / mode / CID / subpath / fileName / excludePaths validations
      await expectCode(
        makeHost({ getPort: () => null }),
        { cid: fileCid },
        "STATIC_HOST_UNAVAILABLE",
      );
      await expectCode(
        makeHost({ sessionId: "unopened" }),
        { cid: fileCid },
        "STATIC_HOST_UNAVAILABLE",
      );
      await expectCode(
        makeHost(),
        { cid: fileCid, mode: "bogus" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(makeHost(), { cid: "" }, "STATIC_INVALID_PARAMS");
      await expectCode(
        makeHost(),
        { cid: "not-a-valid-cid" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, subpath: "../escape" },
        "STATIC_INVALID_PARAMS",
      );
      for (const badName of [
        "",
        "   ",
        123,
        "a/b.png",
        "a\\b.png",
        "a\x00b.png",
        ".",
        "..",
      ]) {
        await expectCode(
          makeHost(),
          { cid: fileCid, fileName: badName },
          "STATIC_INVALID_PARAMS",
        );
      }
      await expectCode(
        makeHost(),
        { cid: fileCid, fileName: "index.html" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, excludePaths: "not-an-array" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        {
          cid: dirCid,
          excludePaths: Array.from(
            { length: DEFAULT_MAX_STATIC_EXCLUDE_PATHS + 1 },
            (_, i) => `f${String(i)}.txt`,
          ),
        },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, excludePaths: ["../bad"] },
        "STATIC_INVALID_PARAMS",
      );

      // readNode failures & abort propagation on root CID
      await expectCode(
        makeHost({
          readNode: () => Promise.reject(new Error("store boom")),
        }),
        { cid: fileCid },
        "STATIC_CONTENT_NOT_FOUND",
      );
      const abortOnRoot = new AbortController();
      await expect(
        reg.registerMount(
          makeHost({
            readNode: () => {
              abortOnRoot.abort(new Error("root-aborted"));
              return Promise.reject(new Error("root-aborted"));
            },
          }),
          { cid: fileCid },
          abortOnRoot.signal,
        ),
      ).rejects.toThrow("root-aborted");

      // Single-file CID restrictions
      await expectCode(
        makeHost(),
        { cid: fileCid, mode: "document", entry: "index.html" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: fileCid, mode: "assets", entry: "index.html" },
        "STATIC_INVALID_PARAMS",
      );

      // Directory CID restrictions
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "assets", fileName: "img.png" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "assets", subpath: "plain.txt" },
        "STATIC_CONTENT_NOT_FOUND",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "assets", subpath: "missing-dir" },
        "STATIC_CONTENT_NOT_FOUND",
      );
      const abortOnSub = new AbortController();
      await expect(
        reg.registerMount(
          makeHost({
            readNode: (path) => {
              if (path.includes("/sub")) {
                abortOnSub.abort(new Error("sub-aborted"));
                return Promise.reject(new Error("sub-aborted"));
              }
              return store.read(path);
            },
          }),
          { cid: dirCid, subpath: "sub" },
          abortOnSub.signal,
        ),
      ).rejects.toThrow("sub-aborted");

      // Document entry validations & readNode failure/abort
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "document" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "document", entry: "plain.txt" },
        "STATIC_INVALID_PARAMS",
      );
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "document", entry: "missing.html" },
        "STATIC_CONTENT_NOT_FOUND",
      );
      const abortOnEntry = new AbortController();
      await expect(
        reg.registerMount(
          makeHost({
            readNode: (path) => {
              if (path.endsWith("/index.html")) {
                abortOnEntry.abort(new Error("entry-aborted"));
                return Promise.reject(new Error("entry-aborted"));
              }
              return store.read(path);
            },
          }),
          { cid: dirCid, mode: "document", entry: "index.html" },
          abortOnEntry.signal,
        ),
      ).rejects.toThrow("entry-aborted");

      // Assets mode rejects entry parameter
      await expectCode(
        makeHost(),
        { cid: dirCid, mode: "assets", entry: "index.html" },
        "STATIC_INVALID_PARAMS",
      );

      // excludeControlFiles: false skips manifest reading
      const noControl = await reg.registerMount(makeHost(), {
        cid: dirCid,
        mode: "assets",
        excludeControlFiles: false,
      });
      // Wrong mode lookup returns null
      expect(
        reg.lookupMount(g1.sessionToken, "document", noControl.mountId),
      ).toBeNull();
      expect(
        reg.lookupMount(g1.sessionToken, "assets", noControl.mountId),
      ).not.toBeNull();

      // Global mount limit across sessions
      const secondMount = await reg.registerMount(
        makeHost({ sessionId: "s-doc", runId: null }),
        { cid: dirCid, mode: "document", entry: "sub/page.htm" },
      );
      expect(secondMount.entry).toBe("sub/page.htm");
      await expectCode(
        makeHost(),
        { cid: fileCid, fileName: "a.png" },
        "STATIC_MOUNT_LIMIT_EXCEEDED",
      );

      // Async race: mount limit filled during retainCid
      reg.unregisterMount("s1", noControl.mountId);
      await expectCode(
        makeHost({
          retainCid: async () => {
            await reg.registerMount(makeHost(), {
              cid: fileCid,
              fileName: "raced.png",
            });
          },
        }),
        { cid: fileCid, fileName: "late.png" },
        "STATIC_MOUNT_LIMIT_EXCEEDED",
      );

      // Async race: scope revoked during retainCid
      reg.clear();
      expect(reg.mountCount).toBe(0);
      reg.openSessionScope("s-race", null, ["assets"]);
      await expectCode(
        makeHost({
          sessionId: "s-race",
          retainCid: () => {
            reg.revokeSession("s-race");
            return Promise.resolve();
          },
        }),
        { cid: fileCid, fileName: "gone.png" },
        "STATIC_HOST_UNAVAILABLE",
      );
    });

    it("handles .bundle.yaml control-path rebasing and malformed/oversized/failing manifests safely", async () => {
      const { store, port } = await setupHarness();
      const reg = new SessionStaticContentRegistry();
      const grant = reg.openSessionScope("s-manifest", null, [
        "assets",
        "document",
      ]);

      const dirWithRebase = (
        await putUnixfsDirectory(store, {
          ".bundle.yaml": Buffer.from(
            "type: web/schema.json\nentry: other/root-entry.yaml\n",
            "utf8",
          ),
          "web/schema.json": Buffer.from("{}", "utf8"),
          "web/ok.txt": Buffer.from("ok", "utf8"),
          "other/root-entry.yaml": Buffer.from("x: 1\n", "utf8"),
        })
      ).toString();

      const rebasedMount = await reg.registerMount(
        {
          sessionId: "s-manifest",
          runId: null,
          getPort: () => port,
          readNode: (path) => store.read(path),
        },
        {
          cid: dirWithRebase,
          subpath: "web",
          excludeManifestEntry: true,
        },
      );
      const rebasedRecord = reg.lookupMount(
        grant.sessionToken,
        "assets",
        rebasedMount.mountId,
      )!;
      expect(rebasedRecord.excludedPaths).toEqual(["schema.json"]);

      // Invalid YAML, non-record YAML, invalid type/entry paths in .bundle.yaml
      const badManifests = [
        ":::\n  [unclosed",
        "- item1\n- item2\n",
        "type: ../escape.json\nentry: ../escape.yaml\n",
        "type: 123\nentry: 456\n",
      ];
      for (const yamlText of badManifests) {
        const cid = (
          await putUnixfsDirectory(store, {
            ".bundle.yaml": Buffer.from(yamlText, "utf8"),
            "ok.txt": Buffer.from("ok", "utf8"),
          })
        ).toString();
        const m = await reg.registerMount(
          {
            sessionId: "s-manifest",
            runId: null,
            getPort: () => port,
            readNode: (path) => store.read(path),
          },
          { cid, excludeManifestEntry: true },
        );
        expect(
          reg.lookupMount(grant.sessionToken, "assets", m.mountId)!
            .excludedPaths,
        ).toEqual([".bundle.yaml"]);
      }

      // Synthetic manifest UnixfsNode edge cases: readNode throws, abort, size > 64KiB, stream > 64KiB, stream throws, stream aborts
      const baseDirCid = (
        await putUnixfsDirectory(store, { "ok.txt": Buffer.from("ok", "utf8") })
      ).toString();
      const makeFakeFileNode = (
        size: bigint,
        content: () => AsyncIterable<Uint8Array>,
      ): UnixfsNode =>
        ({
          type: "file",
          size,
          content,
        }) as unknown as UnixfsNode;

      const chunksIterable = (
        chunks: readonly Uint8Array[],
      ): AsyncIterable<Uint8Array> => ({
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            next() {
              if (i < chunks.length) {
                return Promise.resolve({ value: chunks[i++]!, done: false });
              }
              return Promise.resolve({
                value: undefined as unknown as Uint8Array,
                done: true,
              });
            },
          };
        },
      });

      const failingIterable = (
        createError: () => Error,
      ): AsyncIterable<Uint8Array> => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(createError()),
          };
        },
      });

      // 1. readNode throws non-abort error on .bundle.yaml -> falls back to [".bundle.yaml"]
      const mReadErr = await reg.registerMount(
        {
          sessionId: "s-manifest",
          runId: null,
          getPort: () => port,
          readNode: (path) =>
            path.endsWith("/.bundle.yaml")
              ? Promise.reject(new Error("manifest unreadable"))
              : store.read(path),
        },
        { cid: baseDirCid },
      );
      expect(
        reg.lookupMount(grant.sessionToken, "assets", mReadErr.mountId)!
          .excludedPaths,
      ).toEqual([".bundle.yaml"]);

      // 2. readNode throws when aborted -> propagates abort
      const abortManifestRead = new AbortController();
      await expect(
        reg.registerMount(
          {
            sessionId: "s-manifest",
            runId: null,
            getPort: () => port,
            readNode: (path) => {
              if (path.endsWith("/.bundle.yaml")) {
                abortManifestRead.abort(new Error("manifest-read-abort"));
                return Promise.reject(new Error("manifest-read-abort"));
              }
              return store.read(path);
            },
          },
          { cid: baseDirCid },
          abortManifestRead.signal,
        ),
      ).rejects.toThrow("manifest-read-abort");

      // 3. Oversized manifest declared size > 64KiB
      const mBigSize = await reg.registerMount(
        {
          sessionId: "s-manifest",
          runId: null,
          getPort: () => port,
          readNode: (path) =>
            path.endsWith("/.bundle.yaml")
              ? Promise.resolve(
                  makeFakeFileNode(BigInt(70 * 1024), () =>
                    chunksIterable([new Uint8Array(0)]),
                  ),
                )
              : store.read(path),
        },
        { cid: baseDirCid },
      );
      expect(
        reg.lookupMount(grant.sessionToken, "assets", mBigSize.mountId)!
          .excludedPaths,
      ).toEqual([".bundle.yaml"]);

      // 4. Oversized manifest streamed chunks > 64KiB
      const mBigStream = await reg.registerMount(
        {
          sessionId: "s-manifest",
          runId: null,
          getPort: () => port,
          readNode: (path) =>
            path.endsWith("/.bundle.yaml")
              ? Promise.resolve(
                  makeFakeFileNode(10n, () =>
                    chunksIterable([
                      new Uint8Array(40 * 1024),
                      new Uint8Array(40 * 1024),
                    ]),
                  ),
                )
              : store.read(path),
        },
        { cid: baseDirCid },
      );
      expect(
        reg.lookupMount(grant.sessionToken, "assets", mBigStream.mountId)!
          .excludedPaths,
      ).toEqual([".bundle.yaml"]);

      // 5. Stream throws non-abort error -> falls back to [".bundle.yaml"]
      const mStreamErr = await reg.registerMount(
        {
          sessionId: "s-manifest",
          runId: null,
          getPort: () => port,
          readNode: (path) =>
            path.endsWith("/.bundle.yaml")
              ? Promise.resolve(
                  makeFakeFileNode(10n, () =>
                    failingIterable(() => new Error("stream broken")),
                  ),
                )
              : store.read(path),
        },
        { cid: baseDirCid },
      );
      expect(
        reg.lookupMount(grant.sessionToken, "assets", mStreamErr.mountId)!
          .excludedPaths,
      ).toEqual([".bundle.yaml"]);

      // 6. Stream throws when aborted -> propagates abort
      const abortManifestStream = new AbortController();
      await expect(
        reg.registerMount(
          {
            sessionId: "s-manifest",
            runId: null,
            getPort: () => port,
            readNode: (path) =>
              path.endsWith("/.bundle.yaml")
                ? Promise.resolve(
                    makeFakeFileNode(10n, () =>
                      failingIterable(() => {
                        abortManifestStream.abort(new Error("stream-abort"));
                        return new Error("stream-abort");
                      }),
                    ),
                  )
                : store.read(path),
          },
          { cid: baseDirCid },
          abortManifestStream.signal,
        ),
      ).rejects.toThrow("stream-abort");
    });

    it("handles kernel channel metadata validation, pre-aborted open, and JSON-RPC protocol edge cases", async () => {
      const { store, port } = await setupHarness();
      const fileCid = (
        await putUnixfsFile(store, Buffer.from("hi", "utf8"))
      ).toString();
      const reg = new SessionStaticContentRegistry();
      let currentPort: number | null = port;
      let retainBehavior: "ok" | "error" | "string" = "ok";

      const host: StaticContentChannelHost = {
        sessionId: "sess-rpc",
        runId: "run-rpc",
        getPort: () => currentPort,
        readNode: (path, options) =>
          store.read(path, options?.signal ? { signal: options.signal } : {}),
        retainCid: () => {
          if (retainBehavior === "error") {
            return Promise.reject(new Error("retain exploded"));
          }
          if (retainBehavior === "string") {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Testing non-Error rejection handling.
            return Promise.reject("raw string failure");
          }
          return Promise.resolve();
        },
      };
      const handler = createStaticContentKernelChannelHandler(reg, host);

      // Invalid metadata modes
      const badMetaCh = createMockChannelPair();
      expect(() =>
        handler.onOpen(badMetaCh.serverEndpoint, {
          appCid: fileCid,
          metadata: { modes: [] },
          signal: new AbortController().signal,
        }),
      ).toThrow(/modes/);
      expect(() =>
        handler.onOpen(badMetaCh.serverEndpoint, {
          appCid: fileCid,
          metadata: { modes: ["invalid"] },
          signal: new AbortController().signal,
        }),
      ).toThrow(/Invalid static content mode/);

      // Pre-aborted signal revokes immediately on open
      const preAborted = new AbortController();
      preAborted.abort();
      const abortedCh = createMockChannelPair();
      await handler.onOpen(abortedCh.serverEndpoint, {
        appCid: fileCid,
        metadata: { modes: ["assets", "assets"] },
        signal: preAborted.signal,
      });
      expect(reg.hasSessionGrant("sess-rpc")).toBe(false);

      // Open channel normally and test raw JSON-RPC messages
      const sent: JsonRpcMessage[] = [];
      const replyWaiters = new Map<
        string | number,
        Array<(msg: JsonRpcMessage) => void>
      >();
      const waitForReply = (
        id: string | number,
        timeoutMs = 5_000,
      ): Promise<JsonRpcMessage> => {
        const existing = sent.find((m) => m.id === id);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise<JsonRpcMessage>((resolve, reject) => {
          const onReply = (msg: JsonRpcMessage) => {
            clearTimeout(timer);
            resolve(msg);
          };
          const timer = setTimeout(() => {
            const list = replyWaiters.get(id);
            if (list) {
              const remaining = list.filter((fn) => fn !== onReply);
              if (remaining.length === 0) replyWaiters.delete(id);
              else replyWaiters.set(id, remaining);
            }
            reject(
              new Error(
                `Timed out waiting for JSON-RPC reply id=${String(id)}`,
              ),
            );
          }, timeoutMs);
          const list = replyWaiters.get(id);
          if (list) list.push(onReply);
          else replyWaiters.set(id, [onReply]);
        });
      };
      let onMsg: ((msg: JsonRpcMessage) => void) | undefined;
      let closed = false;
      const endpoint: KernelChannelEndpoint = {
        channelId: "ch-raw",
        name: "ipab.static",
        get closed() {
          return closed;
        },
        send(msg) {
          sent.push(msg);
          if (typeof msg.id === "string" || typeof msg.id === "number") {
            const list = replyWaiters.get(msg.id);
            if (list) {
              replyWaiters.delete(msg.id);
              for (const resolve of list) {
                resolve(msg);
              }
            }
          }
          return Promise.resolve();
        },
        onMessage(fn) {
          onMsg = fn;
          return () => {};
        },
        onClose() {
          return () => {};
        },
        close() {
          closed = true;
          return Promise.resolve();
        },
      };

      await handler.onOpen(endpoint, {
        appCid: fileCid,
        metadata: { modes: ["assets", "assets"] },
        signal: new AbortController().signal,
      });

      // Missing method with string id -> -32600; missing method with no id -> ignored
      onMsg!({ jsonrpc: "2.0", id: "str-1" });
      onMsg!({ jsonrpc: "2.0" });
      // Unknown method with id -> -32601; notification (no id) -> ignored
      onMsg!({ jsonrpc: "2.0", id: "str-2", method: "static.nope" });
      onMsg!({ jsonrpc: "2.0", method: "static.nope" });
      // Non-record params on static.unregister -> STATIC_INVALID_PARAMS
      onMsg!({
        jsonrpc: "2.0",
        id: 10,
        method: "static.unregister",
        params: ["not-a-record"],
      });
      await Promise.all([
        waitForReply("str-1"),
        waitForReply("str-2"),
        waitForReply(10),
      ]);

      // static.list with port unavailable -> STATIC_HOST_UNAVAILABLE
      currentPort = null;
      onMsg!({ jsonrpc: "2.0", id: 11, method: "static.list" });
      await waitForReply(11);
      currentPort = port;

      // Notification static.list (id: null) succeeds without sending a reply
      onMsg!({ jsonrpc: "2.0", id: null, method: "static.list" });
      // Notification static.unregister with error (id: null) swallows error without sending reply
      onMsg!({ jsonrpc: "2.0", id: null, method: "static.unregister" });

      // Non-StaticContentError Error and non-Error rejections -> -32603
      retainBehavior = "error";
      onMsg!({
        jsonrpc: "2.0",
        id: 12,
        method: "static.register",
        params: { cid: fileCid, fileName: "a.png" },
      });
      await waitForReply(12);
      retainBehavior = "string";
      onMsg!({
        jsonrpc: "2.0",
        id: 13,
        method: "static.register",
        params: { cid: fileCid, fileName: "b.png" },
      });
      await waitForReply(13);

      expect(sent.find((m) => m.id === "str-1")?.error).toMatchObject({
        code: -32600,
      });
      expect(sent.find((m) => m.id === "str-2")?.error).toMatchObject({
        code: -32601,
      });
      expect(sent.find((m) => m.id === 10)?.error).toMatchObject({
        data: { code: "STATIC_INVALID_PARAMS" },
      });
      expect(sent.find((m) => m.id === 11)?.error).toMatchObject({
        data: { code: "STATIC_HOST_UNAVAILABLE" },
      });
      expect(sent.find((m) => m.id === 12)?.error).toMatchObject({
        code: -32603,
        message: "retain exploded",
      });
      expect(sent.find((m) => m.id === 13)?.error).toMatchObject({
        code: -32603,
        message: "raw string failure",
      });
      expect(sent.some((m) => m.id === null)).toBe(false);
    });

    it("covers HTTP routing, OPTIONS, redirects, single-file/directory paths, 405/413/415, disconnect, and stream error branches", async () => {
      const { store, port } = await setupHarness();
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const fileCid = (await putUnixfsFile(store, pngBytes)).toString();
      const dirCid = (
        await putUnixfsDirectory(store, {
          "index.html": Buffer.from("<html>doc</html>", "utf8"),
          "sub/pic.png": pngBytes,
        })
      ).toString();

      const reg = new SessionStaticContentRegistry();
      const grant = reg.openSessionScope("s-http", null, [
        "assets",
        "document",
      ]);
      const host: StaticContentChannelHost = {
        sessionId: "s-http",
        runId: null,
        getPort: () => port,
        readNode: (path) => store.read(path),
      };

      const fileMount = await reg.registerMount(host, {
        cid: fileCid,
        mode: "assets",
        fileName: "pic.png",
      });
      const namelessFileMount = await reg.registerMount(host, {
        cid: fileCid,
        mode: "assets",
      });
      const assetsDirMount = await reg.registerMount(host, {
        cid: dirCid,
        mode: "assets",
      });
      const docDirMount = await reg.registerMount(host, {
        cid: dirCid,
        mode: "document",
        entry: "index.html",
      });

      const invokeDirect = async (
        reqOpts: {
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          localPort?: number;
        },
        opts: {
          readNode?: (
            path: string,
            options?: { readonly signal?: AbortSignal },
          ) => Promise<UnixfsNode | null>;
          omitGetPort?: boolean;
        } = {},
      ) => {
        const req = new EventEmitter() as EventEmitter & {
          url?: string | undefined;
          method?: string | undefined;
          headers: Record<string, string>;
          socket: { localPort: number };
        };
        req.url = reqOpts.url;
        req.method = reqOpts.method;
        req.headers = reqOpts.headers ?? { host: `127.0.0.1:${String(port)}` };
        req.socket = { localPort: reqOpts.localPort ?? port };

        const chunks: Buffer[] = [];
        const res = new Writable({
          write(chunk: Buffer | string, _enc, cb) {
            chunks.push(
              typeof chunk === "string"
                ? Buffer.from(chunk)
                : Buffer.from(chunk),
            );
            cb();
          },
        }) as Writable & {
          statusCode: number;
          headers: Record<string, string>;
          chunks: Buffer[];
          writeHead: (code: number, hdrs?: Record<string, string>) => unknown;
        };
        res.statusCode = 0;
        res.headers = {};
        res.chunks = chunks;
        res.writeHead = (code, hdrs) => {
          res.statusCode = code;
          res.headers = hdrs ?? {};
          return res;
        };

        const handled = await handleStaticContentRequest(
          req as unknown as Parameters<typeof handleStaticContentRequest>[0],
          res as unknown as Parameters<typeof handleStaticContentRequest>[1],
          {
            registry: reg,
            readNode: opts.readNode ?? ((p) => store.read(p)),
            ...(opts.omitGetPort ? {} : { getPort: () => port }),
          },
        );
        return { handled, req, res };
      };

      // Non-matching path & missing url
      expect((await invokeDirect({ url: "/other" })).handled).toBe(false);
      expect((await invokeDirect({})).handled).toBe(false);

      // Unsupported HTTP method -> 405
      const postRes = await invokeDirect({
        url: new URL(fileMount.baseUrl).pathname,
        method: "POST",
      });
      expect(postRes.res.statusCode).toBe(405);
      expect(postRes.res.headers.allow).toBe("GET, HEAD, OPTIONS");

      // Route shape errors (missing slashes / invalid bucket)
      expect(
        (await invokeDirect({ url: "/ui/s/notoken" })).res.statusCode,
      ).toBe(404);
      expect(
        (await invokeDirect({ url: `/ui/s/${grant.sessionToken}/a` })).res
          .statusCode,
      ).toBe(404);
      expect(
        (
          await invokeDirect({
            url: `/ui/s/${grant.sessionToken}/x/${fileMount.mountId}`,
          })
        ).res.statusCode,
      ).toBe(404);

      // OPTIONS preflight for assets (*) and document (null)
      const optAssets = await invokeDirect({
        url: new URL(fileMount.baseUrl).pathname,
        method: "OPTIONS",
      });
      expect(optAssets.res.statusCode).toBe(204);
      expect(optAssets.res.headers["access-control-allow-origin"]).toBe("*");

      const optDoc = await invokeDirect({
        url: new URL(docDirMount.baseUrl).pathname,
        method: "OPTIONS",
      });
      expect(optDoc.res.statusCode).toBe(204);
      expect(optDoc.res.headers["access-control-allow-origin"]).toBe("null");

      // Single-file mount: trailing slash, nested slash -> 404, invalid percent encoding -> 400, missing fileName -> 415
      const fileBase = new URL(fileMount.baseUrl).pathname;
      const fileTrailing = await invokeDirect(
        { url: `${fileBase}/` },
        { omitGetPort: true },
      );
      expect(fileTrailing.res.statusCode).toBe(200);
      expect(
        (await invokeDirect({ url: `${fileBase}/a/b.png` })).res.statusCode,
      ).toBe(404);
      expect(
        (await invokeDirect({ url: `${fileBase}/%E0%A4%A` })).res.statusCode,
      ).toBe(400);
      expect(
        (
          await invokeDirect({
            url: new URL(namelessFileMount.baseUrl).pathname,
          })
        ).res.statusCode,
      ).toBe(415);

      // Directory mount: bare path (307 for document, 404 for assets), trailing slash (200 entry for document, 404 for assets), sub trailing slash (404 valid, 400 invalid)
      const docBase = new URL(docDirMount.baseUrl).pathname; // ends with /
      const assetsBase = new URL(assetsDirMount.baseUrl).pathname; // ends with /
      const docRedirect = await invokeDirect({
        url: docBase.slice(0, -1),
      });
      expect(docRedirect.res.statusCode).toBe(307);
      expect(docRedirect.res.headers.location).toBe(`${docBase}index.html`);

      expect(
        (await invokeDirect({ url: assetsBase.slice(0, -1) })).res.statusCode,
      ).toBe(404);
      expect((await invokeDirect({ url: docBase })).res.statusCode).toBe(200);
      expect((await invokeDirect({ url: assetsBase })).res.statusCode).toBe(
        404,
      );
      expect(
        (await invokeDirect({ url: `${assetsBase}sub/` })).res.statusCode,
      ).toBe(404);
      expect(
        (await invokeDirect({ url: `${assetsBase}%E0%A4%A/` })).res.statusCode,
      ).toBe(400);

      // Directory node requested as file -> 404; readNode throws -> 404; oversized file -> 413
      expect(
        (
          await invokeDirect(
            { url: `${assetsBase}sub/pic.png` },
            {
              readNode: () =>
                Promise.resolve({ type: "directory" } as unknown as UnixfsNode),
            },
          )
        ).res.statusCode,
      ).toBe(404);
      expect(
        (
          await invokeDirect(
            { url: `${assetsBase}sub/pic.png` },
            { readNode: () => Promise.reject(new Error("read failed")) },
          )
        ).res.statusCode,
      ).toBe(404);
      expect(
        (
          await invokeDirect(
            { url: `${assetsBase}sub/pic.png` },
            {
              readNode: () =>
                Promise.resolve({
                  type: "file",
                  size: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
                  content: () => ({
                    [Symbol.asyncIterator]() {
                      return {
                        next: () =>
                          Promise.resolve({
                            value: undefined as unknown as Uint8Array,
                            done: true,
                          }),
                      };
                    },
                  }),
                } as unknown as UnixfsNode),
            },
          )
        ).res.statusCode,
      ).toBe(413);

      // Mount revoked while readNode is in flight -> 404
      const ephemeral = await reg.registerMount(host, {
        cid: fileCid,
        fileName: "ephemeral.png",
      });
      const revokedMidRead = await invokeDirect(
        { url: new URL(ephemeral.baseUrl).pathname },
        {
          readNode: (p) => {
            reg.unregisterMount("s-http", ephemeral.mountId);
            return store.read(p);
          },
        },
      );
      expect(revokedMidRead.res.statusCode).toBe(404);

      // Client disconnect during readNode aborts cleanly
      const disconnectReq = new EventEmitter() as EventEmitter & {
        url: string;
        method: string;
        headers: Record<string, string>;
        socket: { localPort: number };
      };
      disconnectReq.url = fileBase;
      disconnectReq.method = "GET";
      disconnectReq.headers = { host: `127.0.0.1:${String(port)}` };
      disconnectReq.socket = { localPort: port };
      const disconnectRes = new EventEmitter() as EventEmitter & {
        writableEnded: boolean;
      };
      disconnectRes.writableEnded = false;
      const handledDisconnect = await handleStaticContentRequest(
        disconnectReq as unknown as Parameters<
          typeof handleStaticContentRequest
        >[0],
        disconnectRes as unknown as Parameters<
          typeof handleStaticContentRequest
        >[1],
        {
          registry: reg,
          getPort: () => port,
          readNode: (_p, opts) => {
            disconnectReq.emit("close");
            expect(opts?.signal?.aborted).toBe(true);
            return Promise.reject(new Error("aborted"));
          },
        },
      );
      expect(handledDisconnect).toBe(true);

      // Stream pipeline error destroys response
      const brokenStream = await invokeDirect(
        { url: fileBase },
        {
          readNode: () =>
            Promise.resolve({
              type: "file",
              size: 4n,
              content: () => ({
                [Symbol.asyncIterator]() {
                  return {
                    next: () => Promise.reject(new Error("mid-stream boom")),
                  };
                },
              }),
            } as unknown as UnixfsNode),
        },
      );
      expect(brokenStream.res.statusCode).toBe(200);
      expect(brokenStream.res.destroyed).toBe(true);
    });
  },
);
