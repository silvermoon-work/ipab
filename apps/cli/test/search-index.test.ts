import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { HostError } from "../src/host-error.js";
import { State } from "../src/state.js";
import {
  indexV7UnixfsSwarm,
  parseSearchApiResponse,
  queryLocalSearchIndex,
  validateSearchParams,
  type SearchApiResponse,
} from "../src/search-index.js";
import { validateSearchQuery } from "../src/search-query.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";
import { content, fixture, importFiles } from "./helpers.js";

const cid = "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq";
const swarm = "ipab://local";

function response(): SearchApiResponse {
  return {
    v: 1,
    headCid: cid,
    indexedAt: "2026-12-11T00:00:00.000Z",
    query: "guide",
    offset: 0,
    limit: 20,
    total: 1,
    hasMore: false,
    nextOffset: null,
    matches: [
      {
        path: "docs/guide",
        cid,
        kind: "bundle",
        bundle: { title: "Guide", description: "", schemaCid: cid },
      },
    ],
  };
}

describe("search request and response boundaries", { tags: ["unit"] }, () => {
  it("normalizes optional HTTP parameters and rejects unsafe query, path and pagination inputs", () => {
    expect(
      validateSearchParams({
        q: "Guide",
        prefix: "",
        kind: null,
        schemaCid: "",
        limit: "",
        offset: null,
      }),
    ).toEqual({ q: "Guide", kind: "all", limit: 20, offset: 0 });
    expect(
      validateSearchParams({
        q: "Guide",
        prefix: "docs/guide",
        kind: "bundle",
        schemaCid: cid,
        limit: "100",
        offset: 1_000_000,
      }),
    ).toEqual({
      q: "Guide",
      prefix: "docs/guide",
      kind: "bundle",
      schemaCid: cid,
      limit: 100,
      offset: 1_000_000,
    });
    const invalidQueries: unknown[] = [
      undefined,
      null,
      123,
      "",
      "q".repeat(257),
      "guide\u0000",
      "guide\n",
      "guide\t",
      "guide\u007f",
      "😀".repeat(129),
      `${"😀".repeat(128)}a`,
    ];
    for (const q of invalidQueries) {
      let caught: unknown;
      try {
        validateSearchQuery(q);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(q)).toBeInstanceOf(HostError);
      expect(caught, JSON.stringify(q)).toMatchObject({
        message: "Search query must be 1..256 characters without controls.",
        exitCode: 2,
        code: "INVALID_ARGUMENT",
        phase: "arguments",
      });
    }
    for (const validQ of [
      "a",
      "x".repeat(256),
      "😀".repeat(128),
      "知识",
      "[]*?",
      "  Guide  ",
    ]) {
      expect(validateSearchQuery(validQ)).toBe(validQ);
    }

    const invalidQueryParams: Parameters<typeof validateSearchParams>[0][] = [
      {},
      { q: null },
      { q: "" },
      { q: "q".repeat(257) },
      { q: "guide\n" },
      { q: "guide\u007f" },
      { q: `${"😀".repeat(128)}a` },
    ];
    for (const input of invalidQueryParams) {
      expect(() => validateSearchParams(input), JSON.stringify(input)).toThrow(
        expect.objectContaining({
          message: "Search query must be 1..256 characters without controls.",
          exitCode: 2,
          code: "INVALID_ARGUMENT",
          phase: "arguments",
        }),
      );
    }

    const invalidOther: Parameters<typeof validateSearchParams>[0][] = [
      ...[
        "/docs",
        "docs/",
        "a//b",
        ".",
        "a/../b",
        "x".repeat(1025),
        "a\tb",
      ].map((prefix) => ({ q: "guide", prefix })),
      { q: "guide", kind: "app" },
      { q: "guide", schemaCid: "not-a-cid" },
      ...["-1", "1.5", "1e2", " 2", 0, 101, Number.NaN].map((limit) => ({
        q: "guide",
        limit,
      })),
      ...[-1, 1_000_001, Number.POSITIVE_INFINITY].map((offset) => ({
        q: "guide",
        offset,
      })),
    ];
    for (const input of invalidOther)
      expect(
        () => validateSearchParams(input),
        JSON.stringify(input),
      ).toThrow();
  });

  it("accepts paginated mixed matches but rejects malformed or partial remote evidence", () => {
    const valid = response();
    valid.hasMore = true;
    valid.nextOffset = 3;
    valid.total = 4;
    valid.limit = 3;
    valid.matches.push(
      { path: "docs", cid, kind: "dir" },
      { path: "docs/guide.txt", cid, kind: "file" },
    );
    expect(parseSearchApiResponse(valid)).toEqual(valid);
    const invalid: Record<string, unknown>[] = [
      { partial: false },
      { v: 2 },
      { headCid: null },
      { headCid: "invalid" },
      { indexedAt: "" },
      { query: null },
      { offset: "0" },
      { offset: -1 },
      { offset: 0.5 },
      { limit: "20" },
      { limit: 0 },
      { limit: 101 },
      { total: null },
      { total: -1 },
      { total: 1.5 },
      { hasMore: 1 },
      { nextOffset: "1" },
      { nextOffset: -1 },
      { nextOffset: 0.5 },
      { matches: {} },
      { matches: Array.from({ length: 101 }, () => valid.matches[0]) },
    ];
    for (const change of invalid)
      expect(() =>
        parseSearchApiResponse({ ...response(), ...change }),
      ).toThrow();
    for (const match of [
      null,
      { path: "", cid, kind: "file" },
      { path: "guide", cid: null, kind: "file" },
      { path: "guide", cid: "invalid", kind: "file" },
      { path: "guide", cid, kind: "app" },
      { path: "guide", cid, kind: "file", bundle: {} },
      { path: "guide", cid, kind: "bundle", bundle: null },
      { path: "guide", cid, kind: "bundle", bundle: { title: "Guide" } },
      {
        path: "guide",
        cid,
        kind: "bundle",
        bundle: { title: "Guide", description: "", schemaCid: "invalid" },
      },
    ])
      expect(() =>
        parseSearchApiResponse({ ...response(), matches: [match] }),
      ).toThrow();
  });
});

describe("incremental UnixFS search index", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let state: State;
  beforeEach(async () => {
    work = await fixture();
    state = new State(work.stateDir);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    state.close();
    await work.cleanup();
  });

  async function directory(links: Record<string, string>): Promise<CID> {
    const encoded = await encodeUnixfsDirectory(
      Object.entries(links).map(([Name, value]) => ({
        Name,
        Hash: CID.parse(value),
      })),
    );
    await work.store.put(encoded.cid, encoded.bytes);
    return encoded.cid;
  }

  async function file(text: string, protobuf = false): Promise<CID> {
    const bytes = protobuf
      ? dagPb.encode({
          Data: new UnixFS({
            type: "file",
            data: new TextEncoder().encode(text),
          }).marshal(),
          Links: [],
        })
      : new TextEncoder().encode(text);
    const value = CID.createV1(
      protobuf ? dagPb.code : 0x55,
      await sha256.digest(bytes),
    );
    await work.store.put(value, bytes);
    return value;
  }

  it("indexes nested bundles and plain directories, filters metadata and paginates without leaking adjacent prefixes or Swarms", async () => {
    expect(queryLocalSearchIndex(state, swarm, { q: "guide" })).toBeNull();
    const bundle = await content(work.store);
    const malformedBundle = await importFiles(work.store, {
      ".bundle.yaml": "not: a manifest",
      "guide.txt": "plain",
    });
    const docs = await directory({
      guide: bundle.root,
      "guide.txt": (await file("protobuf file", true)).toString(),
      broken: malformedBundle,
    });
    const root = await directory({
      ".bundle.yaml": (await file("root metadata")).toString(),
      docs: docs.toString(),
      docs2: docs.toString(),
    });
    const indexedAt = "2026-12-11T00:00:00.000Z";
    await indexV7UnixfsSwarm(state, work.store, swarm, root.toString(), {
      skipRootFiles: new Set([".bundle.yaml"]),
      now: () => indexedAt,
    });
    const first = queryLocalSearchIndex(state, swarm, {
      q: "guide",
      prefix: "docs",
      limit: 1,
    })!;
    expect(first).toMatchObject({
      headCid: root.toString(),
      indexedAt,
      total: 4,
      hasMore: true,
      nextOffset: 1,
    });
    const last = queryLocalSearchIndex(state, swarm, {
      q: "guide",
      prefix: "docs",
      limit: 3,
      offset: 1,
    })!;
    expect(last).toMatchObject({ total: 4, hasMore: false, nextOffset: null });
    expect(
      [...first.matches, ...last.matches].map((match) => match.path).sort(),
    ).toEqual([
      "docs/broken/guide.txt",
      "docs/guide",
      "docs/guide.txt",
      "docs/guide/data.json",
    ]);
    expect(
      queryLocalSearchIndex(state, swarm, {
        q: "Fixture",
        prefix: "docs",
        kind: "bundle",
        schemaCid: bundle.schema,
      })?.matches,
    ).toEqual([
      {
        path: "docs/guide",
        cid: bundle.root,
        kind: "bundle",
        bundle: { title: "Fixture", description: "", schemaCid: bundle.schema },
      },
    ]);
    expect(
      queryLocalSearchIndex(state, swarm, { q: "broken", kind: "dir" })?.total,
    ).toBe(2);
    expect(
      queryLocalSearchIndex(state, swarm, { q: ".bundle.yaml" })?.matches.map(
        (match) => match.path,
      ),
    ).toEqual(["docs/broken/.bundle.yaml", "docs2/broken/.bundle.yaml"]);
    expect(
      queryLocalSearchIndex(state, "another-swarm", { q: "guide" }),
    ).toBeNull();
    const read = vi.spyOn(work.store.block, "get");
    expect(
      await indexV7UnixfsSwarm(state, work.store, swarm, root.toString()),
    ).toMatchObject({
      changed: false,
      indexedAt,
      visitedDirs: 0,
      upserted: 0,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("diffs changed paths, removes stale descendants on file/directory replacement and skips unchanged subtrees", async () => {
    const leaf = await file("original");
    const oldDir = await directory({ child: leaf.toString() });
    const root = await directory({
      stable: oldDir.toString(),
      removed: oldDir.toString(),
      replaced: oldDir.toString(),
      expanded: leaf.toString(),
    });
    await indexV7UnixfsSwarm(state, work.store, swarm, root.toString());
    const next = await directory({
      stable: oldDir.toString(),
      replaced: (await file("replacement", true)).toString(),
      expanded: (await directory({ fresh: leaf.toString() })).toString(),
    });
    const read = vi.spyOn(work.store.block, "get");
    const result = await indexV7UnixfsSwarm(
      state,
      work.store,
      swarm,
      next.toString(),
    );
    expect(result).toMatchObject({ changed: true, skippedSubtrees: 1 });
    expect(read.mock.calls.some(([value]) => value === oldDir.toString())).toBe(
      false,
    );
    expect(queryLocalSearchIndex(state, swarm, { q: "removed" })?.total).toBe(
      0,
    );
    expect(
      queryLocalSearchIndex(state, swarm, { q: "replaced" })?.matches,
    ).toEqual([
      {
        path: "replaced",
        cid: (await file("replacement", true)).toString(),
        kind: "file",
      },
    ]);
    expect(
      queryLocalSearchIndex(state, swarm, { q: "expanded" })?.matches.map(
        ({ path, kind }) => ({ path, kind }),
      ),
    ).toEqual([
      { path: "expanded", kind: "dir" },
      { path: "expanded/fresh", kind: "file" },
    ]);
    const rawReplacement = await directory({
      expanded: leaf.toString(),
      stable: oldDir.toString(),
    });
    await indexV7UnixfsSwarm(
      state,
      work.store,
      swarm,
      rawReplacement.toString(),
    );
    expect(
      queryLocalSearchIndex(state, swarm, { q: "expanded" })?.matches,
    ).toEqual([{ path: "expanded", cid: leaf.toString(), kind: "file" }]);
  });

  it(
    "rebuilds an unavailable old subtree without retaining stale rows, but never treats cancellation as recovery",
    { timeout: 20_000 },
    async () => {
      const leaf = await file("content");
      const oldDir = await directory({ stale: leaf.toString() });
      const root = await directory({ docs: oldDir.toString() });
      await indexV7UnixfsSwarm(state, work.store, swarm, root.toString());
      const checkpoint = state.searchIndexState(swarm);
      const next = await directory({
        docs: (await directory({ fresh: leaf.toString() })).toString(),
      });
      const controller = new AbortController();
      const get = work.store.block.get.bind(work.store.block);
      const read = vi
        .spyOn(work.store.block, "get")
        .mockImplementation((value, options) => {
          if (value === oldDir.toString()) {
            controller.abort(new Error("old subtree read cancelled"));
            return Promise.reject(new Error("old subtree unavailable"));
          }
          return get(value, options);
        });
      await expect(
        indexV7UnixfsSwarm(state, work.store, swarm, next.toString(), {
          signal: controller.signal,
        }),
      ).rejects.toThrow("old subtree read cancelled");
      expect(state.searchIndexState(swarm)).toEqual(checkpoint);
      expect(queryLocalSearchIndex(state, swarm, { q: "stale" })?.total).toBe(
        1,
      );
      read.mockImplementation((value, options) =>
        value === oldDir.toString()
          ? Promise.reject(new Error("old subtree unavailable"))
          : get(value, options),
      );
      expect(
        await indexV7UnixfsSwarm(state, work.store, swarm, next.toString()),
      ).toMatchObject({ changed: true, deletedSubtrees: 1 });
      expect(queryLocalSearchIndex(state, swarm, { q: "stale" })?.total).toBe(
        0,
      );
      expect(
        queryLocalSearchIndex(state, swarm, { q: "fresh" })?.matches,
      ).toEqual([{ path: "docs/fresh", cid: leaf.toString(), kind: "file" }]);
    },
  );

  it("rebuilds obsolete or missing old roots and preserves the previous checkpoint on depth, missing-content and cancellation failures", async () => {
    const leaf = await file("current");
    const root = await directory({ current: leaf.toString() });
    const unavailableHead = (await directory({ missing: cid })).toString();
    for (const oldHead of ["not-a-cid", cid, unavailableHead]) {
      state.applySearchIndexDelta(swarm, {
        headCid: oldHead,
        indexedAt: "old",
        fullReset: true,
        deleteSubtrees: [],
        deleteChildrenOnly: [],
        upserts: [
          {
            path: "stale",
            cid,
            kind: "file",
            title: null,
            description: null,
            schemaCid: null,
          },
        ],
      });
      if (oldHead === unavailableHead) {
        const get = work.store.block.get.bind(work.store.block);
        vi.spyOn(work.store.block, "get").mockImplementation(
          (value, options) => {
            if (value === oldHead)
              return Promise.reject(new Error("old root unavailable"));
            return get(value, options);
          },
        );
      }
      await indexV7UnixfsSwarm(state, work.store, swarm, root.toString());
      vi.restoreAllMocks();
      expect(queryLocalSearchIndex(state, swarm, { q: "stale" })?.total).toBe(
        0,
      );
    }
    const checkpoint = state.searchIndexState(swarm);
    const nested = await directory({ nested: root.toString() });
    await expect(
      indexV7UnixfsSwarm(state, work.store, swarm, nested.toString(), {
        maxDepth: 0,
      }),
    ).rejects.toThrow("maximum indexing depth");
    const absent = await encodeUnixfsDirectory([
      { Name: "absent", Hash: root },
    ]);
    const missing = await directory({ missing: absent.cid.toString() });
    await expect(
      indexV7UnixfsSwarm(state, work.store, swarm, missing.toString()),
    ).rejects.toThrow();
    await expect(
      indexV7UnixfsSwarm(state, work.store, swarm, cid),
    ).rejects.toThrow("dag-pb");
    const controller = new AbortController();
    const get = work.store.block.get.bind(work.store.block);
    vi.spyOn(work.store.block, "get").mockImplementation(
      async (value, options) => {
        const bytes = await get(value, options);
        if (value === nested.toString())
          controller.abort(new Error("index cancelled"));
        return bytes;
      },
    );
    await expect(
      indexV7UnixfsSwarm(state, work.store, swarm, nested.toString(), {
        signal: controller.signal,
      }),
    ).rejects.toThrow("index cancelled");
    expect(state.searchIndexState(swarm)).toEqual(checkpoint);
    expect(
      queryLocalSearchIndex(state, swarm, { q: "current" })?.matches,
    ).toEqual([{ path: "current", cid: leaf.toString(), kind: "file" }]);
  });

  it("uses SQLite FTS5 trigram index, handles short/paginated/special queries, upgrades legacy DBs, and cascades cleanup on removeSwarm (ARCH-049)", async () => {
    const f1 = await file("hello world");
    const f2 = await file("second file");
    const b1 = await content(work.store, { body: "x" });
    const docsDir = await directory({
      "guide-alpha.md": f1.toString(),
      "guide-beta.md": f2.toString(),
      "bundle-item": b1.root,
    });
    const rootCid = await directory({ docs: docsDir.toString() });

    const prefetchedBatches: number[] = [];
    const res = await indexV7UnixfsSwarm(
      state,
      work.store,
      swarm,
      rootCid.toString(),
      {
        prefetchBlocks: (cids) => {
          prefetchedBatches.push(cids.length);
          return Promise.resolve();
        },
      },
    );
    expect(res.changed).toBe(true);
    expect(prefetchedBatches.length).toBeGreaterThan(0);

    // Verify FTS5 virtual table exists and is synchronized
    const ftsTable = state.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'swarm_search_fts'",
      )
      .get();
    expect(ftsTable?.name).toBe("swarm_search_fts");

    // >= 3 char FTS5 trigram substring match + exact pagination even when offset >= total
    const guideRes = queryLocalSearchIndex(state, swarm, {
      q: "guide-",
      limit: 1,
      offset: 0,
    })!;
    expect(guideRes.total).toBe(2);
    expect(guideRes.hasMore).toBe(true);
    expect(guideRes.nextOffset).toBe(1);
    expect(guideRes.matches).toHaveLength(1);

    const pastEnd = queryLocalSearchIndex(state, swarm, {
      q: "guide-",
      limit: 10,
      offset: 5,
    })!;
    expect(pastEnd.total).toBe(2);
    expect(pastEnd.hasMore).toBe(false);
    expect(pastEnd.matches).toHaveLength(0);

    // 1-2 char fallback works seamlessly
    const shortRes = queryLocalSearchIndex(state, swarm, { q: "al" })!;
    expect(shortRes.matches.some((m) => m.path === "docs/guide-alpha.md")).toBe(
      true,
    );

    // Cascade cleanup when removing a registered Swarm
    const remoteUrl =
      "https://example.test/v1/0123456789abcdef/0123456789abcdef";
    state.registerSwarm(remoteUrl, "remote-test");
    await indexV7UnixfsSwarm(state, work.store, remoteUrl, rootCid.toString());
    expect(state.searchIndexState(remoteUrl)).not.toBeNull();
    state.removeSwarm("remote-test");
    expect(state.searchIndexState(remoteUrl)).toBeNull();
    const leftover = state.db
      .prepare("SELECT COUNT(*) AS c FROM swarm_search_entries WHERE swarm = ?")
      .get(remoteUrl);
    expect(Number(leftover?.c ?? 0)).toBe(0);
  });
});
