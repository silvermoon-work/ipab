import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as rawCodec from "multiformats/codecs/raw";
import { IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { State } from "../src/state.js";
import {
  encodeUnixfsDirectory,
  setUnixfsPath,
  deleteUnixfsPath,
} from "../src/unixfs-tree.js";
import {
  indexV7UnixfsSwarm,
  parseSearchApiResponse,
  queryLocalSearchIndex,
  validateSearchParams,
} from "../src/search-index.js";
import {
  SEARCH_PROTOCOL,
  queryRemotePivotSearch,
  rankPivotCandidates,
  startSearchServer,
} from "../src/search-service.js";
import {
  PIVOT_PROTOCOL,
  PIVOT_RECEIPT_PROTOCOL,
  MAX_PIVOT_RPC_BYTES,
  ensurePivotListener,
  mountPivotReceiptServer,
  mountPivotServer,
  parsePivotReceiptRequest,
  parsePivotReceiptResponse,
  requestPivotReceiptOverP2p,
  signPivotReceiptRequest,
  startPivotHttpServer,
  startPivotReceiptHttpServer,
  verifyPivotReceiptRequest,
  withPivotP2pForward,
  signPivotReplicateRequest,
  verifyPivotReplicateRequest,
  parsePivotReplicateRequest,
  parsePivotStatus,
  pivotReadinessOverP2p,
} from "../src/pivot-rpc.js";
import { parsePublicationPins, pinPublication } from "../src/pivot-service.js";
import { HostError } from "../src/errors.js";
import { ServiceError } from "@ipab/bundle/pointer/protocol";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { signScopeWriteReceipt } from "@ipab/bundle/pointer/scope";
import { p2pForward, p2pListen, type KuboNode } from "../src/kubo.js";
import { parse } from "../src/cli.js";
import type { NetworkingSnapshot } from "../src/swarm-observations.js";

const SWARM_URL = "https://scope.example/v1/abc1234567890123/def1234567890123";
const ROOT_SKIP = new Set([".bundle.yaml", ".bundle-type.yaml", "entry.json"]);

async function putRawFile(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function putTestBundle(
  store: IpfsStore,
  options: {
    title: string;
    description: string;
    payload: Record<string, unknown>;
    extraFiles?: Record<string, string>;
  },
): Promise<{ rootCid: CID; schemaCid: string }> {
  const type = {
    contentType: "application/json",
    schema: { type: "object" },
  };
  const schema = await encodeSchema(type);
  const files = new Map<string, Uint8Array>([
    [
      ".bundle.yaml",
      new TextEncoder().encode(
        JSON.stringify({
          title: options.title,
          description: options.description,
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
      ),
    ],
    [".bundle-type.yaml", new TextEncoder().encode(JSON.stringify(type))],
    ["entry.json", new TextEncoder().encode(JSON.stringify(options.payload))],
  ]);
  for (const [path, content] of Object.entries(options.extraFiles ?? {})) {
    files.set(path, new TextEncoder().encode(content));
  }
  const encoded = await encodeBundleCar(memoryTree(files));
  const reader = await CarBlockIterator.fromIterable(
    streamChunks(encoded.stream),
  );
  for await (const block of reader) {
    await store.put(block.cid.toV1(), block.bytes);
  }
  return {
    rootCid: encoded.cid.toV1(),
    schemaCid: schema.cid.toV1().toString(),
  };
}

describe(
  "Phase 2 Pivot search index, HTTP API, and Kubo P2P stream",
  { tags: ["unit"] },
  () => {
    const cleanupDirs: string[] = [];
    const cleanupClosers: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (cleanupClosers.length) {
        const fn = cleanupClosers.pop()!;
        await fn();
      }
      while (cleanupDirs.length) {
        const dir = cleanupDirs.pop()!;
        await rm(dir, { recursive: true, force: true });
      }
    });

    async function createHarness() {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-pivot-search-"),
      );
      cleanupDirs.push(dir);
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const state = new State(join(dir, "state"));
      cleanupClosers.push(async () => {
        state.close();
        await store.close();
      });
      return { dir, store, state };
    }

    it("serves read-only status and bounded signed replicate requests on the unified protocol", async () => {
      const { store } = await createHarness();
      const headCid = (await putRawFile(store, "head")).toString();
      const key = await generateKeyPair();
      const request = await signPivotReplicateRequest(
        {
          service: "https://scope.example",
          scopeId: "abc1234567890123",
          headId: "def1234567890123",
          epoch: 1,
          headCid,
          member: key.publicRaw,
        },
        key.privatePkcs8,
      );
      await verifyPivotReplicateRequest(request);
      await expect(
        verifyPivotReplicateRequest(request, request.timestamp + 61),
      ).rejects.toThrow("60 seconds");
      expect(() =>
        parsePivotReplicateRequest({ ...request, headCid: "not-a-cid" }),
      ).toThrow("headCid");
      const replicate = vi.fn(async (input: typeof request) => {
        await verifyPivotReplicateRequest(input);
        return { ready: true as const, headCid: input.headCid };
      });
      const server = await startPivotHttpServer({
        status: () =>
          Promise.resolve({
            v: 1,
            ready: false,
            headCid: null,
            indexedHeadCid: null,
            syncError: "Missing blocks",
          }),
        replicate,
      });
      cleanupClosers.push(server.close);
      const base = `http://127.0.0.1:${server.port}`;
      const status = await fetch(`${base}/v1/status`);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        ready: false,
        headCid: null,
      });
      expect(
        (await fetch(`${base}/v1/status`, { method: "POST" })).status,
      ).toBe(405);
      expect((await fetch(`${base}/v1/replicate`)).status).toBe(405);
      const post = (body: string) =>
        fetch(`${base}/v1/replicate`, { method: "POST", body });
      expect((await post("{")).status).toBe(400);
      expect(
        (await post(JSON.stringify({ ...request, headCid: "bad" }))).status,
      ).toBe(400);
      expect((await post("x".repeat(MAX_PIVOT_RPC_BYTES + 1))).status).toBe(
        413,
      );
      expect(
        (await post(JSON.stringify({ ...request, signature: "A".repeat(86) })))
          .status,
      ).toBe(403);
      const result = await post(JSON.stringify(request));
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ ready: true, headCid });
      replicate.mockRejectedValueOnce(new Error("Source disconnected"));
      expect((await post(JSON.stringify(request))).status).toBe(500);
      expect((await fetch(`${base}/v1/status`)).status).toBe(200);
    });

    it("validates signed replication fields before accepting a request", async () => {
      const { store } = await createHarness();
      const headCid = (await putRawFile(store, "replication-head")).toString();
      const key = await generateKeyPair();
      const request = await signPivotReplicateRequest(
        {
          service: "https://scope.example",
          scopeId: "abc1234567890123",
          headId: "def1234567890123",
          epoch: 1,
          headCid,
          member: key.publicRaw,
        },
        key.privatePkcs8,
      );
      for (const patch of [
        { extra: true },
        { v: 2 },
        { service: 1 },
        { service: "https://scope.example/" },
        { scopeId: 1 },
        { scopeId: "short" },
        { headId: 1 },
        { headId: "short" },
        { epoch: "1" },
        { epoch: 1.5 },
        { epoch: 0 },
        { headCid: null },
        { member: "invalid" },
        { timestamp: "1" },
        { timestamp: 1.5 },
        { timestamp: -1 },
        { nonce: 1 },
        { nonce: "short" },
        { signature: 1 },
        { signature: "short" },
      ]) {
        expect(() =>
          parsePivotReplicateRequest({ ...request, ...patch }),
        ).toThrow();
      }
      await expect(
        verifyPivotReplicateRequest({
          ...request,
          epoch: request.epoch + 1,
        }),
      ).rejects.toMatchObject({ code: "PIVOT_UNAUTHORIZED" });
      await expect(
        verifyPivotReplicateRequest(request, request.timestamp - 61),
      ).rejects.toThrow("60 seconds");
    });

    it("validates readiness responses and closes P2P forwards on success, failure and cancellation", async () => {
      const { store } = await createHarness();
      const headCid = (await putRawFile(store, "ready-head")).toString();
      const otherCid = (await putRawFile(store, "other-head")).toString();
      const status = {
        v: 1,
        ready: true,
        headCid,
        indexedHeadCid: headCid,
        syncError: null,
      };
      for (const patch of [
        { v: 2 },
        { ready: "yes" },
        { headCid: 1 },
        { indexedHeadCid: 1 },
        { syncError: false },
        { headCid: null },
      ]) {
        expect(() => parsePivotStatus({ ...status, ...patch })).toThrow(
          "Invalid Pivot status",
        );
      }
      expect(
        parsePivotStatus({
          ...status,
          ready: false,
          indexedHeadCid: null,
          syncError: "Index pending",
        }),
      ).toMatchObject({ ready: false, syncError: "Index pending" });

      const node: KuboNode = {
        repo: "",
        gateway: "http://127.0.0.1:8080",
        api: "http://127.0.0.1:5001",
        auth: "tok",
        peerId: "Qm" + "A".repeat(44),
        addresses: [],
      };
      const close = vi.fn(() => Promise.resolve());
      const forward = vi.fn<typeof p2pForward>().mockResolvedValue({
        listenAddress: "/ip4/127.0.0.1/tcp/43210",
        host: "127.0.0.1",
        port: 43210,
        close,
      });
      const fetcher = vi.fn<typeof fetch>();
      const options = {
        node,
        pivotPeerId: node.peerId,
        p2pForwardFn: forward,
        fetcher,
      };
      fetcher.mockResolvedValueOnce(Response.json(status));
      await expect(pivotReadinessOverP2p(options)).resolves.toEqual(status);
      expect(fetcher).toHaveBeenLastCalledWith(
        "http://127.0.0.1:43210/v1/status",
        expect.objectContaining({ method: "GET" }),
      );
      const key = await generateKeyPair();
      const request = await signPivotReplicateRequest(
        {
          service: "https://scope.example",
          scopeId: "abc1234567890123",
          headId: "def1234567890123",
          epoch: 1,
          headCid,
          member: key.publicRaw,
        },
        key.privatePkcs8,
      );
      fetcher.mockResolvedValueOnce(Response.json({ ready: true, headCid }));
      await expect(
        pivotReadinessOverP2p(
          { ...options, signal: new AbortController().signal },
          request,
        ),
      ).resolves.toEqual({ ready: true, headCid });
      expect(fetcher).toHaveBeenLastCalledWith(
        "http://127.0.0.1:43210/v1/replicate",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(request),
        }),
      );
      for (const result of [
        { ready: false, headCid },
        { ready: true, headCid: otherCid },
      ]) {
        fetcher.mockResolvedValueOnce(Response.json(result));
        await expect(pivotReadinessOverP2p(options, request)).rejects.toThrow(
          "did not confirm the requested HEAD",
        );
      }
      for (const input of [undefined, request]) {
        fetcher.mockResolvedValueOnce(
          new Response("Not supported", { status: 404 }),
        );
        await expect(pivotReadinessOverP2p(options, input)).rejects.toThrow(
          /HTTP 404.*version supporting/,
        );
      }
      fetcher.mockResolvedValueOnce(new Response("not JSON"));
      await expect(pivotReadinessOverP2p(options)).rejects.toThrow(SyntaxError);
      expect(close).toHaveBeenCalledTimes(7);
      const controller = new AbortController();
      controller.abort(new Error("Cancelled readiness"));
      await expect(
        pivotReadinessOverP2p({ ...options, signal: controller.signal }),
      ).rejects.toThrow("Cancelled readiness");
      expect(forward).toHaveBeenCalledTimes(7);
    });

    it("incrementally indexes v7 UnixFS trees, skips unchanged subtrees on CID diff, and indexes files, dirs, bundles, and nested bundles", async () => {
      const { store, state } = await createHarness();

      // Build initial root with root metadata files + 2 subtrees: docs/ and media/
      const rootMeta = await putRawFile(store, "{}");
      const empty = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: rootMeta, Tsize: 2 },
        { Name: ".bundle-type.yaml", Hash: rootMeta, Tsize: 2 },
        { Name: "entry.json", Hash: rootMeta, Tsize: 2 },
      ]);
      await store.put(empty.cid, empty.bytes);

      const designBundle = await putTestBundle(store, {
        title: "Design Overview",
        description: "IPAB architecture notes",
        payload: { ok: true },
        extraFiles: { "notes.md": "# Architecture" },
      });
      const nestedBundle = await putTestBundle(store, {
        title: "Nested Spec",
        description: "Deep nested bundle specification",
        payload: { nested: true },
      });
      // Mount nested bundle inside designBundle directory
      const designWithNested = await setUnixfsPath(
        store,
        designBundle.rootCid,
        "sub/spec",
        nestedBundle.rootCid,
      );
      const readmeCid = await putRawFile(store, "hello world");
      const assetCid = await putRawFile(store, "binary-asset");

      let root = empty.cid;
      root = (
        await setUnixfsPath(
          store,
          root,
          "docs/design",
          designWithNested.newRootCid,
        )
      ).newRootCid;
      root = (await setUnixfsPath(store, root, "docs/readme.txt", readmeCid))
        .newRootCid;
      root = (await setUnixfsPath(store, root, "media/logo.bin", assetCid))
        .newRootCid;

      const first = await indexV7UnixfsSwarm(
        state,
        store,
        SWARM_URL,
        root.toString(),
        {
          skipRootFiles: ROOT_SKIP,
          now: () => "2026-12-02T14:30:00.000Z",
        },
      );
      expect(first.changed).toBe(true);
      expect(first.headCid).toBe(root.toString());

      // Root metadata files are excluded
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: ".bundle.yaml" })?.matches,
      ).toEqual([]);

      // Bundles, nested bundles, dirs, and files are all indexed
      const allDesign = queryLocalSearchIndex(state, SWARM_URL, {
        q: "design",
      });
      expect(allDesign?.headCid).toBe(root.toString());
      expect(allDesign?.indexedAt).toBe("2026-12-02T14:30:00.000Z");
      expect(
        allDesign?.matches.some(
          (m) =>
            m.path === "docs/design" &&
            m.kind === "bundle" &&
            m.bundle?.title === "Design Overview" &&
            m.bundle.schemaCid === designBundle.schemaCid,
        ),
      ).toBe(true);
      expect(
        allDesign?.matches.some(
          (m) =>
            m.path === "docs/design/notes.md" &&
            m.kind === "file" &&
            m.bundle === undefined,
        ),
      ).toBe(true);
      expect(
        allDesign?.matches.some(
          (m) => m.path === "docs/design/sub" && m.kind === "dir",
        ),
      ).toBe(true);
      expect(
        allDesign?.matches.some(
          (m) =>
            m.path === "docs/design/sub/spec" &&
            m.kind === "bundle" &&
            m.bundle?.title === "Nested Spec",
        ),
      ).toBe(true);

      // Querying by description works
      const byDesc = queryLocalSearchIndex(state, SWARM_URL, {
        q: "architecture notes",
      });
      expect(byDesc?.matches).toEqual([
        expect.objectContaining({
          path: "docs/design",
          kind: "bundle",
        }),
      ]);

      // Re-indexing identical HEAD is a no-op with zero block reads
      const getSpy = vi.spyOn(store.block, "get");
      const noop = await indexV7UnixfsSwarm(
        state,
        store,
        SWARM_URL,
        root.toString(),
        {
          skipRootFiles: ROOT_SKIP,
        },
      );
      expect(noop.changed).toBe(false);
      expect(getSpy).not.toHaveBeenCalled();

      // Advance HEAD by modifying only media/banner.bin; docs/ subtree CID is unchanged!
      const bannerCid = await putRawFile(store, "banner");
      const head2 = (
        await setUnixfsPath(store, root, "media/banner.bin", bannerCid)
      ).newRootCid;
      getSpy.mockClear();

      const second = await indexV7UnixfsSwarm(
        state,
        store,
        SWARM_URL,
        head2.toString(),
        {
          skipRootFiles: ROOT_SKIP,
          now: () => "2026-12-02T14:31:00.000Z",
        },
      );
      expect(second.changed).toBe(true);
      expect(second.skippedSubtrees).toBeGreaterThanOrEqual(2); // docs/ dir + media/logo.bin
      // Verify docs/design CID was NEVER read during incremental diff!
      expect(
        getSpy.mock.calls.some(
          ([cid]) => cid === designWithNested.newRootCid.toString(),
        ),
      ).toBe(false);

      // New file is indexed and old docs/ entries are still intact
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: "banner" })?.matches,
      ).toEqual([
        { path: "media/banner.bin", cid: bannerCid.toString(), kind: "file" },
      ]);
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: "Nested Spec" })?.matches,
      ).toHaveLength(1);

      // Delete docs/design subtree and verify all nested entries are cleanly removed
      const head3 = (await deleteUnixfsPath(store, head2, "docs/design"))
        .newRootCid;
      const third = await indexV7UnixfsSwarm(
        state,
        store,
        SWARM_URL,
        head3.toString(),
        {
          skipRootFiles: ROOT_SKIP,
        },
      );
      expect(third.deletedSubtrees).toBeGreaterThanOrEqual(1);
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: "design" })?.matches,
      ).toEqual([]);
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: "Nested Spec" })?.matches,
      ).toEqual([]);
      expect(
        queryLocalSearchIndex(state, SWARM_URL, { q: "readme" })?.matches,
      ).toHaveLength(1);
    });

    it("serves HTTP GET /v1/search with filtering, deterministic offset pagination, 503 when unindexed, and strict 400 validation", async () => {
      const { store, state } = await createHarness();
      const server = await startSearchServer({
        query: (params) => queryLocalSearchIndex(state, SWARM_URL, params),
      });
      cleanupClosers.push(() => server.close());
      const base = `http://127.0.0.1:${server.port}`;

      // 503 when index not ready
      const notReady = await fetch(`${base}/v1/search?q=alpha`);
      expect(notReady.status).toBe(503);

      // Method & route & param validation
      expect(
        (await fetch(`${base}/v1/search?q=alpha`, { method: "POST" })).status,
      ).toBe(405);
      expect((await fetch(`${base}/v1/other?q=alpha`)).status).toBe(404);
      expect((await fetch(`${base}/v1/search`)).status).toBe(400);
      expect((await fetch(`${base}/v1/search?q=a&kind=invalid`)).status).toBe(
        400,
      );
      expect((await fetch(`${base}/v1/search?q=a&limit=0`)).status).toBe(400);
      expect((await fetch(`${base}/v1/search?q=a&limit=101`)).status).toBe(400);
      expect((await fetch(`${base}/v1/search?q=a&offset=-1`)).status).toBe(400);
      expect(
        (await fetch(`${base}/v1/search?q=a&prefix=../escape`)).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/v1/search?q=a&schemaCid=not-a-cid`)).status,
      ).toBe(400);

      // Populate index
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      let root = empty.cid;
      const b1 = await putTestBundle(store, {
        title: "Alpha Guide",
        description: "First alpha bundle",
        payload: { n: 1 },
      });
      root = (await setUnixfsPath(store, root, "docs/alpha", b1.rootCid))
        .newRootCid;
      root = (
        await setUnixfsPath(
          store,
          root,
          "docs/alpha-file.txt",
          await putRawFile(store, "a"),
        )
      ).newRootCid;
      root = (
        await setUnixfsPath(
          store,
          root,
          "other/alpha-note.txt",
          await putRawFile(store, "b"),
        )
      ).newRootCid;

      await indexV7UnixfsSwarm(state, store, SWARM_URL, root.toString(), {
        now: () => "2026-12-02T15:00:00.000Z",
      });

      // Page 1 (limit=2, offset=0)
      const page1Res = await fetch(
        `${base}/v1/search?q=alpha&limit=2&offset=0`,
      );
      expect(page1Res.status).toBe(200);
      const page1 = parseSearchApiResponse(await page1Res.json());
      expect(page1.v).toBe(1);
      expect(page1.headCid).toBe(root.toString());
      expect(page1.total).toBe(4); // docs/alpha (bundle), docs/alpha/entry.json (file), docs/alpha-file.txt (file), other/alpha-note.txt (file)
      expect(page1.hasMore).toBe(true);
      expect(page1.nextOffset).toBe(2);
      expect(page1.matches).toHaveLength(2);
      expect("partial" in page1).toBe(false);

      // Page 2 (limit=2, offset=2)
      const page2Res = await fetch(
        `${base}/v1/search?q=alpha&limit=2&offset=2`,
      );
      const page2 = parseSearchApiResponse(await page2Res.json());
      expect(page2.hasMore).toBe(false);
      expect(page2.nextOffset).toBeNull();
      expect(page2.matches).toHaveLength(2);
      // Disjoint pages covering all 4 deterministic entries
      const allPaths = [...page1.matches, ...page2.matches].map((m) => m.path);
      expect(new Set(allPaths).size).toBe(4);

      // Filter by prefix + kind + schemaCid
      const filteredRes = await fetch(
        `${base}/v1/search?q=alpha&prefix=docs&kind=bundle&schemaCid=${encodeURIComponent(b1.schemaCid)}`,
      );
      const filtered = parseSearchApiResponse(await filteredRes.json());
      expect(filtered.total).toBe(1);
      expect(filtered.matches).toEqual([
        {
          path: "docs/alpha",
          cid: b1.rootCid.toString(),
          kind: "bundle",
          bundle: {
            title: "Alpha Guide",
            description: "First alpha bundle",
            schemaCid: b1.schemaCid,
          },
        },
      ]);
    });

    it("manages Kubo p2p/listen, p2p/forward, and always closes p2p/close on both success and failure", async () => {
      const { store, state } = await createHarness();
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const root = (
        await setUnixfsPath(
          store,
          empty.cid,
          "notes/hello.txt",
          await putRawFile(store, "hi"),
        )
      ).newRootCid;
      await indexV7UnixfsSwarm(state, store, SWARM_URL, root.toString());

      const searchServer = await startSearchServer({
        query: (params) => queryLocalSearchIndex(state, SWARM_URL, params),
      });
      cleanupClosers.push(() => searchServer.close());

      // Mock Kubo HTTP RPC server tracking p2p/ls, p2p/listen, p2p/forward, p2p/close
      const listeners: Array<{
        Protocol: string;
        ListenAddress: string;
        TargetAddress: string;
      }> = [];
      const calls: string[] = [];
      const mockKubo = createServer(
        (req: IncomingMessage, res: ServerResponse) => {
          const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
          calls.push(parsed.pathname);
          if (parsed.pathname === "/api/v0/p2p/ls") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ Listeners: listeners }));
            return;
          }
          if (parsed.pathname === "/api/v0/p2p/listen") {
            const args = parsed.searchParams.getAll("arg");
            listeners.push({
              Protocol: args[0]!,
              ListenAddress: "/p2p/12D3KooWSelfPeer",
              TargetAddress: args[1]!,
            });
            res.writeHead(200).end();
            return;
          }
          if (parsed.pathname === "/api/v0/p2p/forward") {
            const args = parsed.searchParams.getAll("arg");
            listeners.push({
              Protocol: args[0]!,
              ListenAddress: `/ip4/127.0.0.1/tcp/${searchServer.port}`,
              TargetAddress: args[2]!,
            });
            res.writeHead(200).end();
            return;
          }
          if (parsed.pathname === "/api/v0/p2p/close") {
            const protocol = parsed.searchParams.get("protocol");
            const listenAddress = parsed.searchParams.get("listen-address");
            const targetAddress = parsed.searchParams.get("target-address");
            for (let i = listeners.length - 1; i >= 0; i--) {
              const item = listeners[i]!;
              if (
                (!protocol || item.Protocol === protocol) &&
                (!listenAddress || item.ListenAddress === listenAddress) &&
                (!targetAddress || item.TargetAddress === targetAddress)
              ) {
                listeners.splice(i, 1);
              }
            }
            res.writeHead(200).end("1");
            return;
          }
          res.writeHead(404).end();
        },
      );
      await new Promise<void>((r) => mockKubo.listen(0, "127.0.0.1", r));
      cleanupClosers.push(
        () =>
          new Promise<void>((r) => {
            mockKubo.close(() => {
              r();
            });
            mockKubo.closeAllConnections();
          }),
      );
      const kuboPort = (mockKubo.address() as { port: number }).port;
      const node: KuboNode = {
        repo: "/tmp/unused",
        peerId: "12D3KooWSelfPeer",
        api: `http://127.0.0.1:${kuboPort}`,
        gateway: "http://127.0.0.1:8080",
        addresses: [],
        auth: "test-token",
      };

      // Unified Pivot protocol constant
      expect(PIVOT_PROTOCOL).toBe("/x/ipab-pivot/1.0.0");
      expect(PIVOT_RECEIPT_PROTOCOL).toBe(PIVOT_PROTOCOL);
      expect(SEARCH_PROTOCOL).toBe(PIVOT_PROTOCOL);

      // Single unified Pivot HTTP server serves both GET /v1/search and POST /v1/receipt
      const unified = await startPivotHttpServer({
        search: (params) => queryLocalSearchIndex(state, SWARM_URL, params),
        receipt: () => Promise.reject(new Error("receipt-handler-invoked")),
      });
      cleanupClosers.push(() => unified.close());
      expect(
        (await fetch(`http://127.0.0.1:${unified.port}/v1/search?q=alpha`))
          .status,
      ).toBe(200);
      expect(
        (
          await fetch(`http://127.0.0.1:${unified.port}/v1/receipt`, {
            method: "GET",
          })
        ).status,
      ).toBe(405);
      expect(
        (
          await fetch(`http://127.0.0.1:${unified.port}/v1/receipt`, {
            method: "POST",
            body: "{",
          })
        ).status,
      ).toBe(400);

      // p2pListen registers once, is idempotent on repeat, and replaces stale target
      await p2pListen(node, SEARCH_PROTOCOL, searchServer.address);
      expect(listeners).toHaveLength(1);
      await p2pListen(node, SEARCH_PROTOCOL, searchServer.address);
      expect(calls.filter((c) => c === "/api/v0/p2p/listen")).toHaveLength(1);
      await p2pListen(node, SEARCH_PROTOCOL, "/ip4/127.0.0.1/tcp/12345");
      expect(listeners).toEqual([
        {
          Protocol: SEARCH_PROTOCOL,
          ListenAddress: "/p2p/12D3KooWSelfPeer",
          TargetAddress: "/ip4/127.0.0.1/tcp/12345",
        },
      ]);

      // queryRemotePivotSearch opens forward, gets valid response, and closes forward in finally
      const result = await queryRemotePivotSearch({
        node,
        pivotPeerId: "12D3KooWPivotA",
        params: { q: "hello" },
        p2pForwardFn: p2pForward,
      });
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.path).toBe("notes/hello.txt");
      expect(result.matches[0]?.kind).toBe("file");
      // Forward listener was closed, leaving only the inbound listener
      expect(
        listeners.filter((l) => l.TargetAddress === "/p2p/12D3KooWPivotA"),
      ).toHaveLength(0);

      // Forward is also closed on HTTP error (e.g. 503)
      const failingServer = await startSearchServer({ query: () => null });
      cleanupClosers.push(() => failingServer.close());
      await expect(
        queryRemotePivotSearch({
          node,
          pivotPeerId: "12D3KooWPivotFail",
          params: { q: "hello" },
          p2pForwardFn: () => {
            listeners.push({
              Protocol: SEARCH_PROTOCOL,
              ListenAddress: `/ip4/127.0.0.1/tcp/${failingServer.port}`,
              TargetAddress: "/p2p/12D3KooWPivotFail",
            });
            return Promise.resolve({
              listenAddress: `/ip4/127.0.0.1/tcp/${failingServer.port}`,
              host: "127.0.0.1",
              port: failingServer.port,
              close: () => {
                const idx = listeners.findIndex(
                  (l) => l.TargetAddress === "/p2p/12D3KooWPivotFail",
                );
                if (idx >= 0) listeners.splice(idx, 1);
                return Promise.resolve();
              },
            });
          },
        }),
      ).rejects.toThrow("HTTP 503");
      expect(
        listeners.filter((l) => l.TargetAddress === "/p2p/12D3KooWPivotFail"),
      ).toHaveLength(0);
    });

    it("ranks Pivot candidates by direct > relay > selected > non-cooling > cooling and parses CLI search filter options", () => {
      const now = 100_000;
      const snapshot: NetworkingSnapshot = {
        v: 1,
        binding: "binding",
        pid: 1,
        running: true,
        updatedAt: now,
        verifiedAt: now,
        error: null,
        topology: null,
        account: "acc",
        pivots: [
          {
            peerId: "peer-cooling",
            addresses: [],
            failures: 3,
            retryAt: now + 60_000,
            probe: "failure",
            probedAt: now,
            error: "err",
            selected: false,
          },
          {
            peerId: "peer-selected",
            addresses: [],
            failures: 0,
            retryAt: 0,
            probe: "success",
            probedAt: now,
            error: null,
            selected: true,
          },
          {
            peerId: "peer-relay",
            addresses: [],
            failures: 0,
            retryAt: 0,
            probe: "success",
            probedAt: now,
            error: null,
            selected: true,
          },
          {
            peerId: "peer-direct",
            addresses: [],
            failures: 0,
            retryAt: 0,
            probe: "success",
            probedAt: now,
            error: null,
            selected: true,
          },
          {
            peerId: "peer-other",
            addresses: [],
            failures: 1,
            retryAt: 0,
            probe: "unknown",
            probedAt: null,
            error: null,
            selected: false,
          },
        ],
        connections: {
          observedAt: now,
          error: null,
          peers: [
            {
              peerId: "peer-relay",
              address: "/p2p/x/p2p-circuit/p2p/peer-relay",
              transport: "relay",
            },
            {
              peerId: "peer-direct",
              address: "/ip4/10.0.0.2/tcp/4001",
              transport: "direct",
            },
          ],
        },
      };
      expect(
        rankPivotCandidates(
          [
            "peer-cooling",
            "peer-other",
            "peer-selected",
            "peer-relay",
            "peer-direct",
          ],
          snapshot,
          now,
        ),
      ).toEqual([
        "peer-direct",
        "peer-relay",
        "peer-selected",
        "peer-other",
        "peer-cooling",
      ]);

      const parsed = parse([
        "search",
        "design",
        "--prefix",
        "docs",
        "--kind",
        "bundle",
        "--limit",
        "10",
        "--offset",
        "20",
      ]);
      expect(parsed.path).toBe("search");
      expect(parsed.options).toMatchObject({
        prefix: "docs",
        kind: "bundle",
        limit: "10",
        offset: "20",
      });

      // Rejects unexpected partial field in remote search responses
      expect(() =>
        parseSearchApiResponse({
          v: 1,
          headCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          indexedAt: "2026-12-02T15:00:00.000Z",
          query: "x",
          offset: 0,
          limit: 20,
          total: 0,
          hasMore: false,
          nextOffset: null,
          partial: true,
          matches: [],
        }),
      ).toThrow("partial");
    });

    it("rolls back SQLite search index atomically on mid-walk error", async () => {
      const { store, state } = await createHarness();
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const f1 = await putRawFile(store, "initial");
      const head1 = (
        await setUnixfsPath(store, empty.cid, "docs/initial.txt", f1)
      ).newRootCid;
      await indexV7UnixfsSwarm(state, store, SWARM_URL, head1.toString(), {
        now: () => "2026-12-02T14:00:00.000Z",
      });

      // Build head2 with a new subtree, then simulate a missing block during diff walk
      const f2 = await putRawFile(store, "second");
      const head2 = (
        await setUnixfsPath(store, head1, "extra/broken/file.txt", f2)
      ).newRootCid;
      const origGet = store.block.get.bind(store.block);
      const spy = vi
        .spyOn(store.block, "get")
        .mockImplementation((cid, opts) => {
          if (cid !== head1.toString() && cid !== head2.toString()) {
            return Promise.reject(new Error("simulated block read failure"));
          }
          return origGet(cid, opts);
        });
      try {
        await expect(
          indexV7UnixfsSwarm(state, store, SWARM_URL, head2.toString()),
        ).rejects.toThrow("simulated block read failure");
      } finally {
        spy.mockRestore();
      }

      // Previous snapshot remains completely intact and consistent
      const afterFailure = queryLocalSearchIndex(state, SWARM_URL, {
        q: "initial",
      });
      expect(afterFailure?.headCid).toBe(head1.toString());
      expect(afterFailure?.indexedAt).toBe("2026-12-02T14:00:00.000Z");
      expect(afterFailure?.matches).toEqual([
        { path: "docs/initial.txt", cid: f1.toString(), kind: "file" },
      ]);
    });

    it("validates Pivot receipt requests, responses, HTTP error paths, and mount/RPC helpers", async () => {
      const memberPair = await generateKeyPair();
      const pivotPair = await generateKeyPair();
      const memberKeys = {
        publicKey: memberPair.publicRaw,
        privateKey: memberPair.privatePkcs8,
      };
      const pivotKeys = {
        publicKey: pivotPair.publicRaw,
        privateKey: pivotPair.privatePkcs8,
      };
      const rootCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const ifCid =
        "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
      const peerId = "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE";
      const nowSec = 1_750_000_000;

      const signed = await signPivotReceiptRequest(
        {
          service: "https://scope.example",
          scopeId: "abc1234567890123",
          headId: "def1234567890123",
          epoch: 2,
          root: rootCid,
          ifCid,
          idempotencyKey: "idem_key_1234567890",
          member: memberKeys.publicKey,
          timestamp: nowSec,
          nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
          addresses: [`/ip4/127.0.0.1/tcp/4001/p2p/${peerId}`],
        },
        memberKeys.privateKey,
      );

      await expect(
        verifyPivotReceiptRequest(signed, peerId, nowSec),
      ).resolves.toBeUndefined();
      await expect(
        verifyPivotReceiptRequest(signed, peerId, nowSec + 120),
      ).rejects.toThrow("within 60 seconds");
      await expect(
        verifyPivotReceiptRequest(
          { ...signed, signature: "A".repeat(86) },
          peerId,
          nowSec,
        ),
      ).rejects.toThrow("Invalid member signature");

      expect(() =>
        parsePivotReceiptRequest({
          ...signed,
          service: "https://SCOPE.example",
        }),
      ).toThrow("Invalid Pivot receipt request");
      expect(() =>
        parsePivotReceiptRequest({ ...signed, root: "not-a-cid" }),
      ).toThrow("Invalid Pivot receipt request");
      expect(() =>
        parsePivotReceiptRequest({
          ...signed,
          root: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
        }),
      ).toThrow("Invalid Pivot receipt root CID");
      expect(() =>
        parsePivotReceiptRequest({ ...signed, ifCid: "not-a-cid" }),
      ).toThrow("Invalid Pivot receipt request");
      expect(() => parsePivotReceiptRequest({ ...signed, v: 2 })).toThrow(
        "Invalid Pivot receipt request",
      );

      const receipt = await signScopeWriteReceipt({
        service: "https://scope.example",
        scopeId: signed.scopeId,
        variableId: signed.headId,
        value: { root: signed.root, epoch: signed.epoch },
        ifCid: signed.ifCid,
        idempotencyKey: signed.idempotencyKey,
        signer: pivotKeys,
        timestamp: nowSec,
        nonce: "bbbbbbbbbbbbbbbbbbbbbbbb",
      });
      expect(parsePivotReceiptResponse({ v: 1, receipt }).receipt).toEqual(
        receipt,
      );
      expect(() => parsePivotReceiptResponse({ v: 2, receipt })).toThrow(
        "Invalid Pivot receipt response",
      );

      // Exercise HTTP server error status codes on /v1/search, /v1/receipt, and unknown routes
      const diagnostics: string[] = [];
      let receiptBehavior: "ok" | "unauth" | "host" | "service" | "boom" = "ok";
      let searchBehavior: "null" | "throw" = "null";
      const server = await startPivotHttpServer({
        diagnostic: (text) => diagnostics.push(text),
        search: () => {
          if (searchBehavior === "throw") throw new Error("search exploded");
          return null;
        },
        receipt: () => {
          if (receiptBehavior === "unauth")
            throw new HostError("denied", 1, "PIVOT_UNAUTHORIZED");
          if (receiptBehavior === "host") throw new HostError("bad input");
          if (receiptBehavior === "service")
            throw new ServiceError(409, "conflict", "stale");
          if (receiptBehavior === "boom") throw new Error("unexpected crash");
          return Promise.resolve(receipt);
        },
      });
      try {
        const base = `http://127.0.0.1:${server.port}`;
        // 414 URI too long
        expect(
          (await fetch(`${base}/v1/search?q=${"a".repeat(5000)}`)).status,
        ).toBe(414);
        // 405 on /v1/search
        expect(
          (await fetch(`${base}/v1/search?q=x`, { method: "POST" })).status,
        ).toBe(405);
        // 400 on /v1/search invalid params
        expect((await fetch(`${base}/v1/search`)).status).toBe(400);
        // 503 when search returns null
        expect((await fetch(`${base}/v1/search?q=hello`)).status).toBe(503);
        // 500 when search throws
        searchBehavior = "throw";
        expect((await fetch(`${base}/v1/search?q=hello`)).status).toBe(500);
        expect(diagnostics.some((d) => d.includes("search exploded"))).toBe(
          true,
        );

        // 405 on /v1/receipt
        expect((await fetch(`${base}/v1/receipt`)).status).toBe(405);
        // 400 invalid JSON
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: "{bad",
            })
          ).status,
        ).toBe(400);
        // 413 body too large
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: "x".repeat(MAX_PIVOT_RPC_BYTES + 10),
            })
          ).status,
        ).toBe(413);
        // 200 ok
        const okRes = await fetch(`${base}/v1/receipt`, {
          method: "POST",
          body: JSON.stringify(signed),
        });
        expect(okRes.status).toBe(200);
        // 403 PIVOT_UNAUTHORIZED
        receiptBehavior = "unauth";
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: JSON.stringify(signed),
            })
          ).status,
        ).toBe(403);
        // 400 HostError
        receiptBehavior = "host";
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: JSON.stringify(signed),
            })
          ).status,
        ).toBe(400);
        // 409 ServiceError
        receiptBehavior = "service";
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: JSON.stringify(signed),
            })
          ).status,
        ).toBe(409);
        // 500 unknown error
        receiptBehavior = "boom";
        expect(
          (
            await fetch(`${base}/v1/receipt`, {
              method: "POST",
              body: JSON.stringify(signed),
            })
          ).status,
        ).toBe(500);
        expect(
          diagnostics.some(
            (d) =>
              d.includes("Pivot receipt server error:") &&
              d.includes("unexpected crash"),
          ),
        ).toBe(true);
        // 404 unknown route
        expect((await fetch(`${base}/v1/unknown`)).status).toBe(404);
      } finally {
        await server.close();
      }

      const receiptOnly = await startPivotReceiptHttpServer(() =>
        Promise.resolve(receipt),
      );
      await receiptOnly.close();

      // mountPivotServer / mountPivotReceiptServer success + listen failure cleanup
      const node: KuboNode = {
        repo: "",
        gateway: "http://127.0.0.1:8080",
        api: "http://127.0.0.1:5001",
        auth: "tok",
        peerId,
        addresses: [],
      };
      const urlText = (input: Parameters<typeof fetch>[0]) =>
        input instanceof Request ? input.url : input.toString();
      const calls: string[] = [];
      const okFetcher: typeof fetch = (input) => {
        const u = urlText(input);
        calls.push(u);
        if (u.includes("p2p/ls")) {
          return Promise.resolve(
            Response.json({
              Listeners: [
                {
                  Protocol: PIVOT_PROTOCOL,
                  ListenAddress: `/p2p/${peerId}`,
                  TargetAddress: "/ip4/127.0.0.1/tcp/19999",
                },
                {
                  Protocol: PIVOT_PROTOCOL,
                  ListenAddress: "/ip4/127.0.0.1/tcp/43210",
                  TargetAddress: "/p2p/RemotePivotPeer",
                },
              ],
            }),
          );
        }
        return Promise.resolve(new Response("", { status: 200 }));
      };
      const mounted = await mountPivotReceiptServer(
        node,
        () => Promise.resolve(receipt),
        okFetcher,
      );
      expect(mounted.listening).toBe(true);
      await mounted.close();
      expect(mounted.listening).toBe(false);
      expect(calls.some((u) => u.includes("p2p/listen"))).toBe(true);
      const closeCalls = calls.filter((u) => u.includes("p2p/close"));
      expect(closeCalls.length).toBeGreaterThanOrEqual(2);
      for (const closeUrl of closeCalls) {
        expect(closeUrl).toContain(
          `listen-address=${encodeURIComponent(`/p2p/${peerId}`)}`,
        );
      }

      // ensurePivotListener idempotency, self-heal remount, and error/abort propagation
      const ensureFetcher = vi.fn<typeof fetch>();
      ensureFetcher.mockResolvedValueOnce(
        Response.json({
          Listeners: [
            {
              Protocol: PIVOT_PROTOCOL,
              ListenAddress: `/p2p/${peerId}`,
              TargetAddress: "/ip4/127.0.0.1/tcp/33333",
            },
          ],
        }),
      );
      expect(
        await ensurePivotListener(
          node,
          "/ip4/127.0.0.1/tcp/33333",
          undefined,
          ensureFetcher,
        ),
      ).toBe(false);
      ensureFetcher.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ensureFetcher.mockResolvedValueOnce(new Response("", { status: 200 }));
      expect(
        await ensurePivotListener(
          node,
          "/ip4/127.0.0.1/tcp/33333",
          undefined,
          ensureFetcher,
        ),
      ).toBe(true);
      ensureFetcher.mockResolvedValueOnce(
        new Response("unavailable", { status: 500 }),
      );
      await expect(
        ensurePivotListener(
          node,
          "/ip4/127.0.0.1/tcp/33333",
          undefined,
          ensureFetcher,
        ),
      ).rejects.toThrow("p2p/ls failed");
      const aborted = new AbortController();
      aborted.abort(new DOMException("stop", "AbortError"));
      ensureFetcher.mockRejectedValueOnce(aborted.signal.reason);
      await expect(
        ensurePivotListener(
          node,
          "/ip4/127.0.0.1/tcp/33333",
          aborted.signal,
          ensureFetcher,
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      const failListenFetcher: typeof fetch = (input) => {
        const u = urlText(input);
        if (u.includes("p2p/ls"))
          return Promise.resolve(Response.json({ Listeners: [] }));
        if (u.includes("p2p/listen"))
          return Promise.resolve(
            new Response("listen denied", { status: 500 }),
          );
        return Promise.resolve(new Response("", { status: 200 }));
      };
      await expect(
        mountPivotServer(node, {}, failListenFetcher),
      ).rejects.toThrow("p2p/listen failed");

      // requestPivotReceiptOverP2p via mocked Kubo p2p/forward + receipt responses
      const makeRpcFetcher = (
        receiptResponse: () => Response,
      ): typeof fetch => {
        return (input) => {
          const u = urlText(input);
          if (u.includes("/v1/receipt"))
            return Promise.resolve(receiptResponse());
          return Promise.resolve(new Response("", { status: 200 }));
        };
      };
      const got = await requestPivotReceiptOverP2p(
        node,
        peerId,
        [],
        signed,
        AbortSignal.timeout(5_000),
        makeRpcFetcher(
          () =>
            new Response(JSON.stringify({ v: 1, receipt }), { status: 200 }),
        ),
      );
      expect(got).toEqual(receipt);

      await expect(
        requestPivotReceiptOverP2p(
          node,
          peerId,
          [],
          signed,
          AbortSignal.timeout(5_000),
          makeRpcFetcher(() => new Response("not json", { status: 502 })),
        ),
      ).rejects.toThrow("non-JSON");

      await expect(
        requestPivotReceiptOverP2p(
          node,
          peerId,
          [],
          signed,
          AbortSignal.timeout(5_000),
          makeRpcFetcher(
            () =>
              new Response(
                JSON.stringify({ error: { message: "forbidden" } }),
                {
                  status: 403,
                },
              ),
          ),
        ),
      ).rejects.toMatchObject({ code: "PIVOT_UNAUTHORIZED" });

      await expect(
        requestPivotReceiptOverP2p(
          node,
          peerId,
          [],
          signed,
          AbortSignal.timeout(5_000),
          makeRpcFetcher(
            () => new Response(JSON.stringify({}), { status: 500 }),
          ),
        ),
      ).rejects.toThrow("HTTP 500");

      // withPivotP2pForward fallback path without p2pForwardFn
      const forwardResult = await withPivotP2pForward(
        { node, pivotPeerId: peerId, fetcher: okFetcher },
        ({ host, port }) => Promise.resolve(`${host}:${port}`),
      );
      expect(forwardResult).toMatch(/^127\.0\.0\.1:\d+$/);
    });

    it("validates publication pins, search API response errors, and remote search error bodies", async () => {
      const rootCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const memberKey = "A".repeat(43);

      expect(
        parsePublicationPins({
          publicationPin: {
            root: rootCid,
            epoch: 1,
            addresses: ["/ip4/127.0.0.1/tcp/4001"],
          },
          publicationPins: { [memberKey]: { root: rootCid, epoch: 1 } },
        }),
      ).toEqual({
        publicationPin: {
          root: rootCid,
          epoch: 1,
          addresses: ["/ip4/127.0.0.1/tcp/4001"],
        },
        publicationPins: { [memberKey]: { root: rootCid, epoch: 1 } },
      });
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: rootCid, epoch: 0, addresses: [] },
        }),
      ).toThrow("Invalid publication pin");
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: rootCid, epoch: 1, addresses: [123] },
        }),
      ).toThrow("Invalid publication pin request");
      expect(() =>
        parsePublicationPins({
          publicationPins: { badkey: { root: rootCid, epoch: 1 } },
        }),
      ).toThrow("Invalid publication pin member");
      expect(() =>
        parsePublicationPins({
          publicationPins: {
            [memberKey]: { root: rootCid, epoch: 1, extra: true },
          },
        }),
      ).toThrow("Invalid publication pin confirmation");
      const tooMany: Record<string, unknown> = {};
      for (let i = 0; i < 257; i++) {
        tooMany[String(i).padStart(43, "a")] = { root: rootCid, epoch: 1 };
      }
      expect(() => parsePublicationPins({ publicationPins: tooMany })).toThrow(
        "Too many publication pin confirmations",
      );

      // pinPublication: dag-pb single root calls pin/add
      const { store } = await createHarness();
      const pinCalls: string[] = [];
      const pinNode: KuboNode = {
        repo: "",
        gateway: "http://127.0.0.1:8080",
        api: "http://127.0.0.1:5001",
        auth: "tok",
        peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
        addresses: [],
      };
      await pinPublication(
        store,
        [rootCid],
        pinNode,
        AbortSignal.timeout(5_000),
        (input) => {
          pinCalls.push(
            input instanceof Request ? input.url : input.toString(),
          );
          return Promise.resolve(
            new Response(JSON.stringify({ Pins: [rootCid] }), {
              status: 200,
            }),
          );
        },
      );
      expect(pinCalls.some((u) => u.includes("pin/add"))).toBe(true);

      // queryRemotePivotSearch error body variants
      const fakeForward = () =>
        Promise.resolve({
          listenAddress: "/ip4/127.0.0.1/tcp/19999",
          host: "127.0.0.1",
          port: 19999,
          close: () => Promise.resolve(),
        });
      for (const [body, status, expected] of [
        [JSON.stringify({ error: "index busy" }), 503, "index busy"],
        [
          JSON.stringify({ error: { message: "object detail" } }),
          500,
          "object detail",
        ],
        ["plain text failure", 502, "HTTP 502"],
        ["{not-json", 200, "invalid JSON"],
      ] as const) {
        await expect(
          queryRemotePivotSearch({
            node: pinNode,
            pivotPeerId: pinNode.peerId,
            params: {
              q: "test",
              prefix: "docs",
              kind: "file",
              schemaCid: rootCid,
            },
            signal: AbortSignal.timeout(5_000),
            p2pForwardFn: fakeForward,
            fetcher: () => Promise.resolve(new Response(body, { status })),
          }),
        ).rejects.toThrow(expected);
      }

      // rankPivotCandidates without snapshot and with tie-breakers
      expect(rankPivotCandidates(["b", "a", "b"], null)).toEqual(["a", "b"]);
      const tieNow = 1_750_000_000_000;
      expect(
        rankPivotCandidates(
          ["peer-b", "peer-a", "peer-c", "peer-d"],
          {
            v: 1,
            binding: {
              configUrl: SWARM_URL,
              owner: "A".repeat(43),
              epoch: 1,
              members: [],
            },
            pid: 1,
            running: true,
            updatedAt: tieNow,
            verifiedAt: tieNow,
            error: null,
            topology: null,
            account: "A".repeat(43),
            pivots: [
              {
                peerId: "peer-a",
                addresses: [],
                selected: true,
                failures: 2,
                retryAt: 0,
                probe: "failure",
                probedAt: tieNow,
                error: null,
              },
              {
                peerId: "peer-b",
                addresses: [],
                selected: true,
                failures: 1,
                retryAt: 0,
                probe: "failure",
                probedAt: tieNow,
                error: null,
              },
              {
                peerId: "peer-c",
                addresses: [],
                selected: false,
                failures: 0,
                retryAt: tieNow + 1000,
                probe: "failure",
                probedAt: tieNow,
                error: null,
              },
              {
                peerId: "peer-d",
                addresses: [],
                selected: false,
                failures: 0,
                retryAt: tieNow + 500,
                probe: "failure",
                probedAt: tieNow,
                error: null,
              },
            ],
            connections: {
              observedAt: tieNow,
              error: null,
              peers: [
                {
                  peerId: "peer-a",
                  address: "/p2p/r/p2p-circuit/p2p/peer-a",
                  transport: "relay",
                },
                {
                  peerId: "peer-a",
                  address: "/ip4/10.0.0.1/tcp/4001",
                  transport: "direct",
                },
              ],
            },
          } as unknown as NetworkingSnapshot,
          tieNow,
        ),
      ).toEqual(["peer-a", "peer-b", "peer-d", "peer-c"]);

      // parseSearchApiResponse validation edge cases
      const validBase = {
        v: 1,
        headCid: rootCid,
        indexedAt: "2026-12-02T15:00:00.000Z",
        query: "x",
        offset: 0,
        limit: 20,
        total: 0,
        hasMore: false,
        nextOffset: null,
        matches: [],
      };
      expect(() => parseSearchApiResponse({ ...validBase, v: 2 })).toThrow(
        "version",
      );
      expect(() =>
        parseSearchApiResponse({ ...validBase, headCid: 123 }),
      ).toThrow("missing headCid");
      expect(() =>
        parseSearchApiResponse({ ...validBase, headCid: "bad" }),
      ).toThrow("malformed headCid");
      expect(() =>
        parseSearchApiResponse({ ...validBase, indexedAt: "" }),
      ).toThrow("missing indexedAt");
      expect(() => parseSearchApiResponse({ ...validBase, query: 1 })).toThrow(
        "missing query",
      );
      expect(() =>
        parseSearchApiResponse({ ...validBase, offset: -1 }),
      ).toThrow("invalid offset");
      expect(() => parseSearchApiResponse({ ...validBase, limit: 0 })).toThrow(
        "invalid limit",
      );
      expect(() => parseSearchApiResponse({ ...validBase, total: -1 })).toThrow(
        "invalid total",
      );
      expect(() =>
        parseSearchApiResponse({ ...validBase, hasMore: "no" }),
      ).toThrow("invalid hasMore");
      expect(() =>
        parseSearchApiResponse({ ...validBase, nextOffset: -1 }),
      ).toThrow("invalid nextOffset");
      expect(() =>
        parseSearchApiResponse({ ...validBase, matches: "bad" }),
      ).toThrow("invalid matches");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [{ path: "", cid: rootCid, kind: "file" }],
        }),
      ).toThrow("match entry");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [{ path: "a", cid: "bad", kind: "file" }],
        }),
      ).toThrow("match CID");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [{ path: "a", cid: rootCid, kind: "other" }],
        }),
      ).toThrow("match kind");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [
            {
              path: "a",
              cid: rootCid,
              kind: "file",
              bundle: { title: "t", description: "d", schemaCid: rootCid },
            },
          ],
        }),
      ).toThrow("non-bundle");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [
            {
              path: "a",
              cid: rootCid,
              kind: "bundle",
              bundle: { title: 1, description: "d", schemaCid: rootCid },
            },
          ],
        }),
      ).toThrow("bundle metadata");
      expect(() =>
        parseSearchApiResponse({
          ...validBase,
          matches: [
            {
              path: "a",
              cid: rootCid,
              kind: "bundle",
              bundle: { title: "t", description: "d", schemaCid: "bad" },
            },
          ],
        }),
      ).toThrow("schemaCid");

      // search-index validation and diff edge cases
      expect(() =>
        validateSearchParams({ q: "x", prefix: "\x00bad" }),
      ).toThrow();
      const { store: idxStore, state: idxState } = await createHarness();
      const rawA = await putRawFile(idxStore, "raw-a");
      const rawB = await putRawFile(idxStore, "raw-b");
      await expect(
        indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, rawA.toString()),
      ).rejects.toThrow();

      const emptyDir = await encodeUnixfsDirectory([]);
      await idxStore.put(emptyDir.cid, emptyDir.bytes);
      // Root with file at "item" and root file "top.txt"
      let h1 = (await setUnixfsPath(idxStore, emptyDir.cid, "item", rawA))
        .newRootCid;
      h1 = (await setUnixfsPath(idxStore, h1, "top.txt", rawB)).newRootCid;
      const sig = AbortSignal.timeout(5_000);
      await indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, h1.toString(), {
        signal: sig,
      });
      // Re-index same head -> unchanged early path
      const sameRes = await indexV7UnixfsSwarm(
        idxState,
        idxStore,
        SWARM_URL,
        h1.toString(),
        { signal: sig },
      );
      expect(sameRes.headCid).toBe(h1.toString());

      // Replace file "item" with directory "item/sub.txt" and delete root file "top.txt"
      let h2 = (await deleteUnixfsPath(idxStore, h1, "item")).newRootCid;
      h2 = (await deleteUnixfsPath(idxStore, h2, "top.txt")).newRootCid;
      h2 = (await setUnixfsPath(idxStore, h2, "item/sub.txt", rawA)).newRootCid;
      await indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, h2.toString(), {
        signal: sig,
      });

      // Replace directory "item" back with a raw file and then with a chunked dag-pb file
      let h3 = (await deleteUnixfsPath(idxStore, h2, "item/sub.txt"))
        .newRootCid;
      h3 = (await setUnixfsPath(idxStore, h3, "item", rawB)).newRootCid;
      await indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, h3.toString(), {
        signal: sig,
      });
      const dagPb = await import("@ipld/dag-pb");
      const { UnixFS } = await import("ipfs-unixfs");
      const pbFileBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "file",
            data: new TextEncoder().encode("pb-file"),
          }).marshal(),
          Links: [],
        }),
      );
      const pbFileCid = CID.createV1(
        dagPb.code,
        await sha256.digest(pbFileBytes),
      );
      await idxStore.put(pbFileCid, pbFileBytes);
      const h4 = (
        await setUnixfsPath(idxStore, emptyDir.cid, "dir/nested.txt", rawA)
      ).newRootCid;
      await indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, h4.toString(), {
        signal: sig,
      });
      const h5 = (await setUnixfsPath(idxStore, emptyDir.cid, "dir", pbFileCid))
        .newRootCid;
      await indexV7UnixfsSwarm(idxState, idxStore, SWARM_URL, h5.toString(), {
        signal: sig,
      });
    });
  },
);
