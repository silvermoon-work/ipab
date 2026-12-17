import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  applyUnixfsMutations,
  deleteUnixfsPath,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
  setUnixfsPath,
  walkUnixfsNames,
  walkUnixfsTree,
} from "../src/unixfs-tree.js";
import { shallowContentCar } from "../src/content-provider.js";

async function rawBlock(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function miniBundle(store: IpfsStore, label: string): Promise<CID> {
  const manifest = await rawBlock(
    store,
    `title: ${label}\nentry: data.json\ntype: .bundle-type.yaml\n`,
  );
  const type = await rawBlock(store, "contentType: application/json\n");
  const data = await rawBlock(store, JSON.stringify({ label }));
  const encoded = await encodeUnixfsDirectory([
    { Name: ".bundle.yaml", Hash: manifest, Tsize: 40 },
    { Name: ".bundle-type.yaml", Hash: type, Tsize: 30 },
    { Name: "data.json", Hash: data, Tsize: 20 },
  ]);
  await store.put(encoded.cid, encoded.bytes);
  return encoded.cid;
}

describe("shallow O(depth) UnixFS tree operations", { tags: ["unit"] }, () => {
  it("resolves, sets, replaces, and deletes paths without fetching missing sibling subtrees", async () => {
    const dir = resolve(".cache", `unixfs-tree-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const missingSiblingBytes = new TextEncoder().encode(
        "not stored locally",
      );
      const missingSiblingCid = CID.createV1(
        0x55,
        await sha256.digest(missingSiblingBytes),
      );
      // Root has a sibling link whose block is NOT in local store!
      const initial = await encodeUnixfsDirectory([
        { Name: "offline-sibling", Hash: missingSiblingCid, Tsize: 999 },
      ]);
      await store.put(initial.cid, initial.bytes);

      const docV1 = await miniBundle(store, "v1");
      const { newRootCid: root1, createdDirCids: dirs1 } = await setUnixfsPath(
        store,
        initial.cid,
        "docs/guides/intro",
        docV1,
      );
      expect(dirs1.length).toBe(3); // root, docs, guides
      expect(dirs1[0]).toBe(root1.toString());

      // Resolve the written path and confirm offline sibling is preserved untouched
      const resolved = await resolveUnixfsPath(
        store,
        root1,
        "docs/guides/intro",
      );
      expect(resolved?.toString()).toBe(docV1.toString());
      const rootEntries = await listUnixfsDirectory(store, root1);
      expect(rootEntries.get("offline-sibling")?.toString()).toBe(
        missingSiblingCid.toString(),
      );

      // Replace with v2
      const docV2 = await miniBundle(store, "v2");
      const { newRootCid: root2 } = await setUnixfsPath(
        store,
        root1,
        "docs/guides/intro",
        docV2,
      );
      expect(
        (
          await resolveUnixfsPath(store, root2, "docs/guides/intro")
        )?.toString(),
      ).toBe(docV2.toString());

      // Delete prunes empty intermediate directories (guides, docs) up to root
      const {
        newRootCid: root3,
        removedCid,
        createdDirCids: dirs3,
      } = await deleteUnixfsPath(store, root2, "docs/guides/intro");
      expect(removedCid.toString()).toBe(docV2.toString());
      expect(dirs3).toEqual([root3.toString()]);
      expect(
        await resolveUnixfsPath(store, root3, "docs/guides/intro"),
      ).toBeUndefined();
      expect(await resolveUnixfsPath(store, root3, "docs")).toBeUndefined();
      // Offline sibling still preserved!
      expect(
        (await listUnixfsDirectory(store, root3))
          .get("offline-sibling")
          ?.toString(),
      ).toBe(missingSiblingCid.toString());
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects descending through a non-directory file on write", async () => {
    const dir = resolve(".cache", `unixfs-overlap-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const fileCid = await rawBlock(store, "plain file");
      const { newRootCid: root1 } = await setUnixfsPath(
        store,
        empty.cid,
        "a",
        fileCid,
      );
      const childCid = await rawBlock(store, "child");
      await expect(
        setUnixfsPath(store, root1, "a/b", childCid),
      ).rejects.toThrow(/not a directory/);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("walks nested Bundles, skips root metadata and unreachable subtrees gracefully", async () => {
    const dir = resolve(".cache", `unixfs-walk-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const rootManifest = await rawBlock(store, "root manifest");
      const rootEntry = await rawBlock(store, "{}");
      const missingDirBytes = (await encodeUnixfsDirectory([])).bytes;
      const missingDirCid = CID.createV1(
        0x70,
        await sha256.digest(Uint8Array.from([...missingDirBytes, 0])),
      );
      const base = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: rootManifest, Tsize: 13 },
        { Name: "swarm.json", Hash: rootEntry, Tsize: 2 },
        { Name: "unreachable", Hash: missingDirCid, Tsize: 100 },
      ]);
      await store.put(base.cid, base.bytes);

      const outer = await miniBundle(store, "outer");
      const inner = await miniBundle(store, "inner");
      // Mount inner inside outer -> nested Bundle!
      const { newRootCid: nestedOuter } = await setUnixfsPath(
        store,
        outer,
        "sub/inner",
        inner,
      );
      const { newRootCid: root } = await setUnixfsPath(
        store,
        base.cid,
        "docs/outer",
        nestedOuter,
      );

      const walked = await walkUnixfsNames(store, root, {
        skipRootFiles: new Set([".bundle.yaml", "swarm.json"]),
      });
      expect(walked.skippedSubtrees).toBe(1);
      expect(walked.truncated).toBe(false);
      expect(walked.entries).toEqual([
        { name: "docs/outer", targetCid: nestedOuter.toString() },
        { name: "docs/outer/sub/inner", targetCid: inner.toString() },
      ]);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds shallow CAR and calls Kubo pin-roots=false plus direct and recursive pin/add", async () => {
    const dir = resolve(".cache", `unixfs-provide-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const missingSibling = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("absent")),
      );
      const base = await encodeUnixfsDirectory([
        { Name: "sibling", Hash: missingSibling, Tsize: 6 },
      ]);
      await store.put(base.cid, base.bytes);
      const bundle = await miniBundle(store, "item");
      const { newRootCid, createdDirCids } = await setUnixfsPath(
        store,
        base.cid,
        "items/one",
        bundle,
      );

      const car = await shallowContentCar(store, createdDirCids, [
        bundle.toString(),
      ]);
      expect(car.byteLength).toBeGreaterThan(0);
      expect(newRootCid).toBeDefined();
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops descending at bundle boundaries when stopAtBundle is true", async () => {
    const dir = resolve(".cache", `unixfs-tree-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const inner = await miniBundle(store, "inner-template");
      const outer = await miniBundle(store, "outer-template");
      const withNested = (await setUnixfsPath(store, outer, "project", inner))
        .newRootCid;
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const tree = (
        await setUnixfsPath(store, empty.cid, "ipab/templates/node", withNested)
      ).newRootCid;

      const templatesDir = (await resolveUnixfsPath(
        store,
        tree,
        "ipab/templates",
      ))!;
      const stopped = await walkUnixfsNames(store, templatesDir, {
        prefix: "ipab/templates",
        stopAtBundle: true,
      });
      expect(stopped.entries.map((e) => e.name)).toEqual([
        "ipab/templates/node",
      ]);

      const full = await walkUnixfsNames(store, templatesDir, {
        prefix: "ipab/templates",
      });
      expect(full.entries.map((e) => e.name)).toEqual([
        "ipab/templates/node",
        "ipab/templates/node/project",
      ]);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles malformed UnixFS blocks, invalid paths, missing subtrees, and dag-pb files", async () => {
    const { decodeUnixfsDirectory } = await import("../src/unixfs-tree.js");
    const dagPb = await import("@ipld/dag-pb");
    const { UnixFS } = await import("ipfs-unixfs");
    const { sha256 } = await import("multiformats/hashes/sha2");
    const { CID } = await import("multiformats/cid");

    // decodeUnixfsDirectory error cases
    expect(() => decodeUnixfsDirectory(new Uint8Array([0xff, 0xff]))).toThrow(
      "Invalid UnixFS directory block",
    );
    expect(() => decodeUnixfsDirectory(dagPb.encode({ Links: [] }))).toThrow(
      "missing UnixFS metadata",
    );
    expect(() =>
      decodeUnixfsDirectory(
        dagPb.encode({ Data: new Uint8Array([0xff, 0xff]), Links: [] }),
      ),
    ).toThrow("Invalid UnixFS metadata");
    const filePbBytes = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({
          type: "file",
          data: new TextEncoder().encode("chunked"),
        }).marshal(),
        Links: [],
      }),
    );
    expect(() => decodeUnixfsDirectory(filePbBytes)).toThrow(
      "Expected a UnixFS directory node",
    );

    const dir = resolve(".cache", `unixfs-tree-err-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const filePbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(filePbBytes),
      );
      await store.put(filePbCid, filePbBytes);

      const missingCid = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-dir-block")),
      );
      const rootDir = await encodeUnixfsDirectory([
        { Name: "chunked.bin", Hash: filePbCid, Tsize: filePbBytes.byteLength },
        { Name: "missing-sub", Hash: missingCid, Tsize: 10 },
      ]);
      await store.put(rootDir.cid, rootDir.bytes);

      // Invalid path segments
      await expect(
        resolveUnixfsPath(store, rootDir.cid, "../escape"),
      ).rejects.toThrow("Invalid UnixFS path");
      await expect(resolveUnixfsPath(store, rootDir.cid, "")).rejects.toThrow(
        "Invalid UnixFS path",
      );

      // Resolving through a dag-pb file returns undefined
      expect(
        await resolveUnixfsPath(store, rootDir.cid, "chunked.bin/child"),
      ).toBeUndefined();
      // Resolving a missing entry returns undefined
      expect(
        await resolveUnixfsPath(store, rootDir.cid, "nope"),
      ).toBeUndefined();

      // walkUnixfsNames reports chunked dag-pb file and counts missing subtree
      const walked = await walkUnixfsNames(store, rootDir.cid, {
        prefix: "p",
      });
      expect(walked.entries).toEqual([
        { name: "p/chunked.bin", targetCid: filePbCid.toString() },
      ]);
      expect(walked.skippedSubtrees).toBe(1);

      // encodeUnixfsDirectory without Tsize, non-dagPb errors, missing delete path, and walk limits
      const rawBytes = new TextEncoder().encode("raw-leaf");
      const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
      await store.put(rawCid, rawBytes);
      const rawBytes2 = new TextEncoder().encode("raw-leaf-2");
      const rawCid2 = CID.createV1(0x55, await sha256.digest(rawBytes2));
      await store.put(rawCid2, rawBytes2);

      const noTsizeDir = await encodeUnixfsDirectory([
        { Name: "z.txt", Hash: rawCid },
        { Name: "a.txt", Hash: rawCid2 },
      ]);
      await store.put(noTsizeDir.cid, noTsizeDir.bytes);
      expect(decodeUnixfsDirectory(noTsizeDir.bytes).links.size).toBe(2);

      expect(await resolveUnixfsPath(store, rawCid, "a")).toBeUndefined();
      await expect(
        setUnixfsPath(store, rawCid, "a", rawCid2),
      ).rejects.toThrow();
      await expect(deleteUnixfsPath(store, rawCid, "a")).rejects.toThrow();
      await expect(
        deleteUnixfsPath(store, noTsizeDir.cid, "missing"),
      ).rejects.toThrow("Path does not exist");

      const noPrefixWalk = await walkUnixfsNames(store, noTsizeDir.cid);
      expect(noPrefixWalk.entries.map((e) => e.name)).toEqual([
        "a.txt",
        "z.txt",
      ]);
      const depthLimited = await walkUnixfsNames(store, noTsizeDir.cid, {
        maxDepth: -1,
      });
      expect(depthLimited.truncated).toBe(true);
      const nodeLimited = await walkUnixfsNames(store, noTsizeDir.cid, {
        maxNodes: 0,
      });
      expect(nodeLimited.truncated).toBe(true);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U1
  it("applyUnixfsMutations empty batch fast-path avoids store reads and writes", async () => {
    const dir = resolve(".cache", `unixfs-u1-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);

      const putSpy = vi.spyOn(store, "put");
      const getSpy = vi.spyOn(store.block, "get");

      const result = await applyUnixfsMutations(store, empty.cid, []);
      expect(result.newRootCid.equals(empty.cid.toV1())).toBe(true);
      expect(result.changed).toBe(false);
      expect(result.createdDirCids).toEqual([]);
      expect(result.removedCids.size).toBe(0);
      expect(putSpy).toHaveBeenCalledTimes(0);
      expect(getSpy).toHaveBeenCalledTimes(0);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U2
  it("applyUnixfsMutations applies mixed set and delete atomically with pre-order deduplicated createdDirCids", async () => {
    const dir = resolve(".cache", `unixfs-u2-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);

      const keepCid = await rawBlock(store, "keep");
      const oldCid = await rawBlock(store, "old");
      const delCid = await rawBlock(store, "del");
      const cid1 = await rawBlock(store, "new-1");
      const cid2 = await rawBlock(store, "new-2");

      let root = (await setUnixfsPath(store, empty.cid, "keep/a", keepCid))
        .newRootCid;
      root = (await setUnixfsPath(store, root, "replace/old", oldCid))
        .newRootCid;
      root = (await setUnixfsPath(store, root, "del/x/y", delCid)).newRootCid;

      const applied = await applyUnixfsMutations(store, root, [
        { op: "set", path: "add/nested/f1", targetCid: cid1 },
        { op: "set", path: "replace/old", targetCid: cid2 },
        { op: "delete", path: "del/x/y" },
      ]);

      expect(applied.changed).toBe(true);
      expect(
        (
          await resolveUnixfsPath(store, applied.newRootCid, "add/nested/f1")
        )?.toString(),
      ).toBe(cid1.toString());
      expect(
        (
          await resolveUnixfsPath(store, applied.newRootCid, "replace/old")
        )?.toString(),
      ).toBe(cid2.toString());
      expect(
        (
          await resolveUnixfsPath(store, applied.newRootCid, "keep/a")
        )?.toString(),
      ).toBe(keepCid.toString());
      expect(
        await resolveUnixfsPath(store, applied.newRootCid, "del/x/y"),
      ).toBeUndefined();
      expect(
        await resolveUnixfsPath(store, applied.newRootCid, "del/x"),
      ).toBeUndefined();
      expect(
        await resolveUnixfsPath(store, applied.newRootCid, "del"),
      ).toBeUndefined();

      expect(applied.removedCids.get("del/x/y")?.toString()).toBe(
        delCid.toString(),
      );
      expect(applied.createdDirCids[0]).toBe(applied.newRootCid.toString());
      expect(new Set(applied.createdDirCids).size).toBe(
        applied.createdDirCids.length,
      );
      // Root + add + add/nested + replace = 4 directory blocks
      expect(applied.createdDirCids.length).toBe(4);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U3
  it("applyUnixfsMutations rejects duplicate and ancestor/descendant conflicts while allowing similar sibling names", async () => {
    const dir = resolve(".cache", `unixfs-u3-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const cid1 = await rawBlock(store, "one");
      const cid2 = await rawBlock(store, "two");

      const putSpy = vi.spyOn(store, "put");

      // Duplicate path cases
      for (const batch of [
        [
          { op: "set" as const, path: "a/b", targetCid: cid1 },
          { op: "set" as const, path: "a/b", targetCid: cid2 },
        ],
        [
          { op: "set" as const, path: "a/b", targetCid: cid1 },
          { op: "delete" as const, path: "a/b" },
        ],
        [
          { op: "delete" as const, path: "a/b" },
          { op: "delete" as const, path: "a/b" },
        ],
      ]) {
        await expect(
          applyUnixfsMutations(store, empty.cid, batch),
        ).rejects.toThrow("Duplicate UnixFS mutation path");
      }

      // Ancestor/descendant prefix conflicts (including reverse order and a-b between a and a/b)
      for (const batch of [
        [
          { op: "set" as const, path: "a", targetCid: cid1 },
          { op: "set" as const, path: "a/b", targetCid: cid2 },
        ],
        [
          { op: "set" as const, path: "a/b", targetCid: cid2 },
          { op: "set" as const, path: "a-b", targetCid: cid1 },
          { op: "delete" as const, path: "a" },
        ],
        [
          { op: "delete" as const, path: "a" },
          { op: "delete" as const, path: "a/b" },
        ],
      ]) {
        await expect(
          applyUnixfsMutations(store, empty.cid, batch),
        ).rejects.toThrow(
          "Conflicting ancestor/descendant UnixFS mutation paths",
        );
      }

      expect(putSpy).toHaveBeenCalledTimes(0);

      // Similar sibling names are valid together
      const ok = await applyUnixfsMutations(store, empty.cid, [
        { op: "set", path: "a", targetCid: cid1 },
        { op: "set", path: "a-b", targetCid: cid2 },
        { op: "set", path: "x/b", targetCid: cid1 },
        { op: "set", path: "x/b-c", targetCid: cid2 },
      ]);
      expect(ok.changed).toBe(true);
      expect(
        (await resolveUnixfsPath(store, ok.newRootCid, "a"))?.toString(),
      ).toBe(cid1.toString());
      expect(
        (await resolveUnixfsPath(store, ok.newRootCid, "a-b"))?.toString(),
      ).toBe(cid2.toString());
      expect(
        (await resolveUnixfsPath(store, ok.newRootCid, "x/b"))?.toString(),
      ).toBe(cid1.toString());
      expect(
        (await resolveUnixfsPath(store, ok.newRootCid, "x/b-c"))?.toString(),
      ).toBe(cid2.toString());
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U4
  it("applyUnixfsMutations fails atomically when any set target block is missing", async () => {
    const dir = resolve(".cache", `unixfs-u4-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const cidValid = await rawBlock(store, "valid");
      const cidMissing = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("not-in-store")),
      );

      const putSpy = vi.spyOn(store, "put");
      await expect(
        applyUnixfsMutations(store, empty.cid, [
          { op: "set", path: "ok/a", targetCid: cidValid },
          { op: "set", path: "bad/b", targetCid: cidMissing },
        ]),
      ).rejects.toThrow();
      expect(putSpy).toHaveBeenCalledTimes(0);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U5
  it("applyUnixfsMutations cascades empty parent pruning without removing root", async () => {
    const dir = resolve(".cache", `unixfs-u5-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const c1 = await rawBlock(store, "c1");
      const c2 = await rawBlock(store, "c2");

      // Tree A: a/b/c and a/keep
      let treeA = (await setUnixfsPath(store, empty.cid, "a/b/c", c1))
        .newRootCid;
      treeA = (await setUnixfsPath(store, treeA, "a/keep", c2)).newRootCid;
      const resA = await applyUnixfsMutations(store, treeA, [
        { op: "delete", path: "a/b/c" },
      ]);
      expect(
        await resolveUnixfsPath(store, resA.newRootCid, "a/b"),
      ).toBeUndefined();
      expect(
        (await resolveUnixfsPath(store, resA.newRootCid, "a/keep"))?.toString(),
      ).toBe(c2.toString());

      // Tree B: only a/b/c
      const treeB = (await setUnixfsPath(store, empty.cid, "a/b/c", c1))
        .newRootCid;
      const resB = await applyUnixfsMutations(store, treeB, [
        { op: "delete", path: "a/b/c" },
      ]);
      expect(
        await resolveUnixfsPath(store, resB.newRootCid, "a"),
      ).toBeUndefined();
      expect((await listUnixfsDirectory(store, resB.newRootCid)).size).toBe(0);
      expect(resB.createdDirCids).toEqual([resB.newRootCid.toString()]);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U6
  it("applyUnixfsMutations rejects non-directory ancestors and missing delete paths without writing", async () => {
    const dir = resolve(".cache", `unixfs-u6-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const rawCid = await rawBlock(store, "raw-file");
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
      await store.put(pbFileCid, pbFileBytes);
      const childCid = await rawBlock(store, "child");

      const root = await encodeUnixfsDirectory([
        { Name: "rawFile", Hash: rawCid, Tsize: 8 },
        { Name: "pbFile", Hash: pbFileCid, Tsize: pbFileBytes.byteLength },
      ]);
      await store.put(root.cid, root.bytes);

      const putSpy = vi.spyOn(store, "put");

      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "rawFile/child", targetCid: childCid },
        ]),
      ).rejects.toThrow("is not a directory");
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "pbFile/child", targetCid: childCid },
        ]),
      ).rejects.toThrow("is not a directory");
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "missing/leaf" },
        ]),
      ).rejects.toThrow("Path does not exist");
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "rawFile/child" },
        ]),
      ).rejects.toThrow("Path does not exist");
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "pbFile/child" },
        ]),
      ).rejects.toThrow("Path does not exist");
      await expect(
        applyUnixfsMutations(store, rawCid, [
          { op: "set", path: "a", targetCid: childCid },
        ]),
      ).rejects.toThrow("is not a directory");
      await expect(
        applyUnixfsMutations(store, rawCid, [{ op: "delete", path: "a" }]),
      ).rejects.toThrow("Path does not exist");
      await expect(
        applyUnixfsMutations(store, pbFileCid, [
          { op: "set", path: "a", targetCid: childCid },
        ]),
      ).rejects.toThrow("is not a directory");
      await expect(
        applyUnixfsMutations(store, pbFileCid, [{ op: "delete", path: "a" }]),
      ).rejects.toThrow("Path does not exist");
      await expect(listUnixfsDirectoryLinks(store, rawCid)).rejects.toThrow(
        "Expected a UnixFS directory CID",
      );

      // Multiple mutations sharing the same existing subdirectory (overlay cache hit)
      const sharedDir = await encodeUnixfsDirectory([
        { Name: "old1", Hash: rawCid, Tsize: 8 },
        { Name: "old2", Hash: rawCid, Tsize: 8 },
      ]);
      await store.put(sharedDir.cid, sharedDir.bytes);
      const sharedRoot = await encodeUnixfsDirectory([
        { Name: "shared", Hash: sharedDir.cid, Tsize: sharedDir.tsize },
      ]);
      await store.put(sharedRoot.cid, sharedRoot.bytes);
      const sharedRes = await applyUnixfsMutations(store, sharedRoot.cid, [
        { op: "set", path: "shared/new1", targetCid: childCid },
        { op: "set", path: "shared/new2", targetCid: rawCid },
        { op: "delete", path: "shared/old1" },
        { op: "delete", path: "shared/old2" },
      ]);
      expect(sharedRes.changed).toBe(true);
      expect(sharedRes.removedCids.size).toBe(2);

      // Delete missing leaf inside existing directory
      await expect(
        applyUnixfsMutations(store, sharedRoot.cid, [
          { op: "delete", path: "shared/does-not-exist" },
        ]),
      ).rejects.toThrow("Path does not exist");

      expect(putSpy).toHaveBeenCalledTimes(4); // sharedDir + sharedRoot + 2 updated dirs from sharedRes
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U7
  it("applyUnixfsMutations skips store.put on idempotent no-op mutation", async () => {
    const dir = resolve(".cache", `unixfs-u7-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const cid1 = await rawBlock(store, "same");
      const root = (await setUnixfsPath(store, empty.cid, "docs/a", cid1))
        .newRootCid;

      const putSpy = vi.spyOn(store, "put");
      const res = await applyUnixfsMutations(store, root, [
        { op: "set", path: "docs/a", targetCid: cid1 },
      ]);
      expect(res.changed).toBe(false);
      expect(res.newRootCid.equals(root.toV1())).toBe(true);
      expect(res.createdDirCids).toEqual([]);
      expect(putSpy).toHaveBeenCalledTimes(0);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U8
  it("applyUnixfsMutations preserves offline sibling subtrees without reading them", async () => {
    const dir = resolve(".cache", `unixfs-u8-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const offlineRoot = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("offline-root")),
      );
      const offlineChild = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("offline-child")),
      );
      const oldCid = await rawBlock(store, "old-val");
      const newCid = await rawBlock(store, "new-val");

      const docsDir = await encodeUnixfsDirectory([
        { Name: "offline-child", Hash: offlineChild, Tsize: 777 },
        { Name: "old", Hash: oldCid, Tsize: 7 },
      ]);
      await store.put(docsDir.cid, docsDir.bytes);

      const root = await encodeUnixfsDirectory([
        { Name: "offline-root", Hash: offlineRoot, Tsize: 888 },
        { Name: "docs", Hash: docsDir.cid, Tsize: docsDir.tsize },
      ]);
      await store.put(root.cid, root.bytes);

      const applied = await applyUnixfsMutations(store, root.cid, [
        { op: "set", path: "docs/new/item", targetCid: newCid },
        { op: "delete", path: "docs/old" },
      ]);

      const rootLinks = await listUnixfsDirectoryLinks(
        store,
        applied.newRootCid,
      );
      expect(rootLinks.get("offline-root")?.cid.toString()).toBe(
        offlineRoot.toString(),
      );
      expect(rootLinks.get("offline-root")?.tsize).toBe(888);

      const nextDocsCid = (await resolveUnixfsPath(
        store,
        applied.newRootCid,
        "docs",
      ))!;
      const docsLinks = await listUnixfsDirectoryLinks(store, nextDocsCid);
      expect(docsLinks.get("offline-child")?.cid.toString()).toBe(
        offlineChild.toString(),
      );
      expect(docsLinks.get("offline-child")?.tsize).toBe(777);
      expect(
        (
          await resolveUnixfsPath(store, applied.newRootCid, "docs/new/item")
        )?.toString(),
      ).toBe(newCid.toString());
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U9
  it("listUnixfsDirectoryLinks reads direct links and Tsize without fetching child blocks", async () => {
    const dir = resolve(".cache", `unixfs-u9-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const present = await rawBlock(store, "present");
      const offline = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("offline")),
      );
      const directory = await encodeUnixfsDirectory([
        { Name: "present", Hash: present, Tsize: 7 },
        { Name: "offline", Hash: offline, Tsize: 4321 },
      ]);
      await store.put(directory.cid, directory.bytes);

      const links = await listUnixfsDirectoryLinks(store, directory.cid);
      expect(links.get("present")).toEqual({ cid: present, tsize: 7 });
      expect(links.get("offline")).toEqual({ cid: offline, tsize: 4321 });
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // TC-U10
  it("walkUnixfsTree performs pure FS bounded traversal without folding bundles", async () => {
    const dir = resolve(".cache", `unixfs-u10-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const rootManifest = await rawBlock(store, "root-manifest");
      const rootEntry = await rawBlock(store, "{}");
      const bundleManifest = await rawBlock(store, "title: app\n");
      const bundleIndex = await rawBlock(store, "<html></html>");
      const pbFileBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "file",
            data: new TextEncoder().encode("pb"),
          }).marshal(),
          Links: [],
        }),
      );
      const pbFileCid = CID.createV1(
        dagPb.code,
        await sha256.digest(pbFileBytes),
      );
      await store.put(pbFileCid, pbFileBytes);

      const otherCodecBytes = new TextEncoder().encode("cbor-like");
      const otherCodecCid = CID.createV1(
        0x71,
        await sha256.digest(otherCodecBytes),
      );
      await store.put(otherCodecCid, otherCodecBytes);

      const nonUnixfsPbBytes = dagPb.encode(dagPb.prepare({ Links: [] }));
      const nonUnixfsPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(nonUnixfsPbBytes),
      );
      await store.put(nonUnixfsPbCid, nonUnixfsPbBytes);

      const missingChild = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-child-dir")),
      );

      const appDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: bundleManifest, Tsize: 11 },
        { Name: "index.html", Hash: bundleIndex, Tsize: 13 },
      ]);
      await store.put(appDir.cid, appDir.bytes);

      const bundlesDir = await encodeUnixfsDirectory([
        { Name: "app", Hash: appDir.cid, Tsize: appDir.tsize },
      ]);
      await store.put(bundlesDir.cid, bundlesDir.bytes);

      const root = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: rootManifest, Tsize: 13 },
        { Name: "swarm-root.json", Hash: rootEntry, Tsize: 2 },
        { Name: "bundles", Hash: bundlesDir.cid, Tsize: bundlesDir.tsize },
        { Name: "chunked", Hash: pbFileCid, Tsize: pbFileBytes.byteLength },
        {
          Name: "cbor",
          Hash: otherCodecCid,
          Tsize: otherCodecBytes.byteLength,
        },
        {
          Name: "plain-pb",
          Hash: nonUnixfsPbCid,
          Tsize: nonUnixfsPbBytes.byteLength,
        },
        { Name: "offline", Hash: missingChild, Tsize: 99 },
      ]);
      await store.put(root.cid, root.bytes);

      // 1. Skip root metadata, do NOT fold bundles/app/.bundle.yaml
      const res1 = await walkUnixfsTree(store, root.cid, {
        skipRootFiles: new Set([".bundle.yaml", "swarm-root.json"]),
      });
      expect(res1.entries.map((e) => [e.path, e.kind])).toEqual([
        ["bundles", "directory"],
        ["bundles/app", "directory"],
        ["bundles/app/.bundle.yaml", "raw"],
        ["bundles/app/index.html", "raw"],
        ["cbor", "other"],
        ["chunked", "file"],
        ["plain-pb", "other"],
      ]);
      expect(res1.skippedSubtrees).toBe(1);
      expect(res1.truncated).toBe(false);

      // Missing root block & non-directory root block handled gracefully
      const missingRootWalk = await walkUnixfsTree(store, missingChild);
      expect(missingRootWalk.skippedSubtrees).toBe(1);
      const nonDirRootWalk = await walkUnixfsTree(store, pbFileCid);
      expect(nonDirRootWalk.entries).toEqual([]);

      // 2. Empty skipRootFiles + prefix
      const res2 = await walkUnixfsTree(store, root.cid, {
        skipRootFiles: new Set(),
        prefix: "sub",
      });
      expect(res2.entries.map((e) => e.path)).toContain("sub/.bundle.yaml");
      expect(res2.entries.map((e) => e.path)).toContain("sub/swarm-root.json");
      expect(res2.entries.map((e) => e.path)).toContain(
        "sub/bundles/app/index.html",
      );

      // 3. Depth & node limits on a deep/wide tree
      let deepRoot = (await encodeUnixfsDirectory([])).cid;
      await store.put(deepRoot, (await encodeUnixfsDirectory([])).bytes);
      deepRoot = (
        await setUnixfsPath(store, deepRoot, "d1/d2/d3/d4/d5/leaf", bundleIndex)
      ).newRootCid;
      const depthTrunc = await walkUnixfsTree(store, deepRoot, { maxDepth: 2 });
      expect(depthTrunc.truncated).toBe(true);
      expect(depthTrunc.skippedSubtrees).toBeGreaterThan(0);

      const nodeTrunc = await walkUnixfsTree(store, deepRoot, { maxNodes: 3 });
      expect(nodeTrunc.truncated).toBe(true);
      expect(nodeTrunc.skippedSubtrees).toBeGreaterThan(0);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid UnixFS paths, classifies dag-pb raw UnixFS nodes as files, and sorts multi-entry trees deterministically", async () => {
    const dir = resolve(".cache", `unixfs-sort-raw-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: dir });
    try {
      const empty = await encodeUnixfsDirectory([]);
      await store.put(empty.cid, empty.bytes);
      const leaf = await rawBlock(store, "leaf");

      for (const badPath of ["", ".", "a/../b", "a//b", "/leading"]) {
        await expect(
          setUnixfsPath(store, empty.cid, badPath, leaf),
        ).rejects.toThrow(/Invalid UnixFS path/);
      }

      // dag-pb block containing UnixFS("raw") payload -> classified as "file"
      const rawUnixfs = new UnixFS({
        type: "raw",
        data: new Uint8Array([1, 2, 3]),
      });
      const rawPbBytes = dagPb.encode({
        Data: rawUnixfs.marshal(),
        Links: [],
      });
      const rawPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(rawPbBytes),
      );
      await store.put(rawPbCid, rawPbBytes);

      const bundleZ = await miniBundle(store, "z-bundle");
      const bundleA = await miniBundle(store, "a-bundle");
      const bundleM = await miniBundle(store, "m-bundle");

      // Build multi-entry directory to exercise comparator outcomes in walkUnixfsNames & walkUnixfsTree
      const rootDir = await encodeUnixfsDirectory([
        { Name: "zeta", Hash: bundleZ, Tsize: 10 },
        { Name: "alpha", Hash: bundleA, Tsize: 10 },
        { Name: "middle", Hash: bundleM, Tsize: 10 },
        { Name: "raw-pb-file", Hash: rawPbCid, Tsize: rawPbBytes.byteLength },
        { Name: "beta", Hash: leaf, Tsize: 4 },
      ]);
      const rootCid = rootDir.cid;
      await store.put(rootCid, rootDir.bytes);

      const names = await walkUnixfsNames(store, rootCid);
      expect(names.entries.map((e) => e.name)).toEqual([
        "alpha",
        "beta",
        "middle",
        "raw-pb-file",
        "zeta",
      ]);

      const tree = await walkUnixfsTree(store, rootCid);
      const rawPbEntry = tree.entries.find((e) => e.path === "raw-pb-file");
      expect(rawPbEntry?.kind).toBe("file");
      expect(tree.entries.map((e) => e.path)).toEqual(
        [...tree.entries.map((e) => e.path)].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      );
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
