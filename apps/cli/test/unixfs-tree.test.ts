import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  deleteUnixfsPath,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  resolveUnixfsPath,
  setUnixfsPath,
  walkUnixfsNames,
} from "../src/unixfs-tree.js";
import {
  provideShallowContent,
  shallowContentCar,
} from "../src/content-provider.js";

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

      const calls: string[] = [];
      const fetcher: typeof fetch = (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        calls.push(url);
        if (url.includes("/api/v0/dag/import")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                Root: { Cid: { "/": newRootCid.toString() } },
              }) + "\n",
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ Pins: [newRootCid.toString()] }), {
            status: 200,
          }),
        );
      };

      await provideShallowContent(store, {
        directBlocks: createdDirCids,
        recursiveRoots: [bundle.toString()],
        endpoint: "http://127.0.0.1:5001",
        fetcher,
      });

      expect(calls[0]).toContain("/api/v0/dag/import?pin-roots=false");
      for (const dirCid of createdDirCids) {
        expect(calls).toContain(
          `http://127.0.0.1:5001/api/v0/pin/add?arg=${encodeURIComponent(dirCid)}&recursive=false`,
        );
      }
      expect(calls).toContain(
        `http://127.0.0.1:5001/api/v0/pin/add?arg=${encodeURIComponent(bundle.toString())}&recursive=true`,
      );
      expect(store.directPins()).toEqual([...createdDirCids].sort());
      expect(store.pins()).toContain(bundle.toString());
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
});
