import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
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
  startPivotHttpServer,
} from "../src/pivot-rpc.js";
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
      const dir = resolve(".cache", `pivot-search-${randomUUID()}`);
      cleanupDirs.push(dir);
      await mkdir(dir, { recursive: true });
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const state = new State(join(dir, "state"));
      cleanupClosers.push(async () => {
        state.close();
        await store.close();
      });
      return { dir, store, state };
    }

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
  },
);
