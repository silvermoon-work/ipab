import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { openBundle } from "@ipab/bundle";
import { parseSwarmRootState, swarmRootType } from "@ipab/bundle/swarm-state";
import { IpfsStore } from "@ipab/ipfs-store";
import { HubError } from "../src/index.js";
import {
  applyUnixfsMutations,
  createJsonBundle,
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  normalizeSwarmFsPath,
  resolveUnixfsPath,
} from "../src/unixfs.js";

const tempDirs: string[] = [];

async function createTempStore(): Promise<IpfsStore> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-hub-protocol-unixfs-"));
  tempDirs.push(dir);
  return new IpfsStore({ dataDir: dir });
}

async function putRaw(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@ipab/hub-protocol/unixfs (TC-02)", { tags: ["unit"] }, () => {
  it("normalizes valid Swarm FS paths and rejects invalid ones with HubError", () => {
    expect(normalizeSwarmFsPath("/docs/a.md")).toEqual({
      path: "docs/a.md",
      segments: ["docs", "a.md"],
      isRoot: false,
    });
    expect(normalizeSwarmFsPath("docs/sub/file.txt")).toEqual({
      path: "docs/sub/file.txt",
      segments: ["docs", "sub", "file.txt"],
      isRoot: false,
    });
    expect(normalizeSwarmFsPath("/", { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(normalizeSwarmFsPath("", { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(normalizeSwarmFsPath("docs/", { allowTrailingSlash: true })).toEqual(
      {
        path: "docs",
        segments: ["docs"],
        isRoot: false,
      },
    );

    expect(() => normalizeSwarmFsPath("")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("/")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs//a.md")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/../a.md")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/./a.md")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/a.")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/a ")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/a\x00b")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/a#b")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("docs/\uD800")).toThrow(HubError);
    expect(() => normalizeSwarmFsPath("a".repeat(1025))).toThrow(HubError);

    // Custom error callback
    expect(() =>
      normalizeSwarmFsPath("", {
        onError: (msg) => {
          throw new RangeError(`custom:${msg}`);
        },
      }),
    ).toThrow(RangeError);
  });

  it("creates a valid Swarm Root Bundle readable by @ipab/bundle", async () => {
    const store = await createTempStore();
    try {
      const state = parseSwarmRootState({
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        templatePath: "ipab/templates",
        skillPath: "ipab/skills",
      });
      const rootCidStr = await createJsonBundle(store, swarmRootType, state);
      const rootCid = CID.parse(rootCidStr);

      const listed = await listUnixfsDirectory(store, rootCid);
      expect([...listed.keys()].sort()).toEqual([
        ".bundle-type.yaml",
        ".bundle.yaml",
        "entry.json",
      ]);

      const bundle = await openBundle(rootCid, {
        resolveCid: (cid) => store.block.get(cid.toV1().toString()),
      });
      expect(bundle.manifest.title).toBe("IPAB Data");
      expect(bundle.manifest.entry).toBe("entry.json");
    } finally {
      await store.close();
    }
  });

  it("applies batched set and delete mutations, prunes empty dirs, and resolves/lists entries", async () => {
    const store = await createTempStore();
    try {
      const emptyRoot = await encodeUnixfsDirectory([]);
      await store.put(emptyRoot.cid, emptyRoot.bytes);

      // No-op mutation
      const noop = await applyUnixfsMutations(store, emptyRoot.cid, []);
      expect(noop.changed).toBe(false);
      expect(noop.newRootCid.equals(emptyRoot.cid)).toBe(true);

      const fileA = await putRaw(store, "hello a");
      const fileB = await putRaw(store, "hello b");
      const fileA2 = await putRaw(store, "hello a updated");

      // Nested auto-create directories
      const r1 = await applyUnixfsMutations(store, emptyRoot.cid, [
        { op: "set", path: "docs/nested/a.md", targetCid: fileA },
        { op: "set", path: "docs/b.md", targetCid: fileB },
      ]);
      expect(r1.changed).toBe(true);
      expect(r1.createdDirCids.length).toBeGreaterThanOrEqual(2);
      expect(
        (
          await resolveUnixfsPath(store, r1.newRootCid, "docs/nested/a.md")
        )?.equals(fileA),
      ).toBe(true);
      expect(
        (await resolveUnixfsPath(store, r1.newRootCid, "docs/b.md"))?.equals(
          fileB,
        ),
      ).toBe(true);
      expect(
        await resolveUnixfsPath(store, r1.newRootCid, "docs/missing.md"),
      ).toBeUndefined();

      const docsCid = await resolveUnixfsPath(store, r1.newRootCid, "docs");
      expect(docsCid).toBeDefined();
      const docsLinks = await listUnixfsDirectoryLinks(store, docsCid!);
      expect([...docsLinks.keys()].sort()).toEqual(["b.md", "nested"]);

      // Overwrite existing file & delete nested file (pruning empty `nested` dir)
      const r2 = await applyUnixfsMutations(store, r1.newRootCid, [
        { op: "set", path: "docs/b.md", targetCid: fileA2 },
        { op: "delete", path: "docs/nested/a.md" },
      ]);
      expect(r2.removedCids.get("docs/nested/a.md")?.equals(fileA)).toBe(true);
      expect(
        await resolveUnixfsPath(store, r2.newRootCid, "docs/nested/a.md"),
      ).toBeUndefined();
      expect(
        await resolveUnixfsPath(store, r2.newRootCid, "docs/nested"),
      ).toBeUndefined();
      expect(
        (await resolveUnixfsPath(store, r2.newRootCid, "docs/b.md"))?.equals(
          fileA2,
        ),
      ).toBe(true);

      // Re-setting same CID produces unchanged root
      const rSame = await applyUnixfsMutations(store, r2.newRootCid, [
        { op: "set", path: "docs/b.md", targetCid: fileA2 },
      ]);
      expect(rSame.changed).toBe(false);

      // Setting a dag-pb directory as targetCid + custom writeBlock callback + multiple sibling dirs
      const subDir = await encodeUnixfsDirectory([
        { Name: "inner.txt", Hash: fileA, Tsize: 7 },
      ]);
      await store.put(subDir.cid, subDir.bytes);
      const writtenBlocks: string[] = [];
      const rMulti = await applyUnixfsMutations(
        store,
        r2.newRootCid,
        [
          { op: "set", path: "zeta/dir", targetCid: subDir.cid },
          { op: "set", path: "alpha/file.txt", targetCid: fileB },
        ],
        async (cid, bytes) => {
          writtenBlocks.push(cid.toString());
          await store.put(cid, bytes);
        },
      );
      expect(rMulti.changed).toBe(true);
      expect(writtenBlocks.length).toBeGreaterThanOrEqual(3);
      expect(
        (
          await resolveUnixfsPath(
            store,
            rMulti.newRootCid,
            "zeta/dir/inner.txt",
          )
        )?.equals(fileA),
      ).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("throws HubError on invalid blocks, file-as-parent writes, duplicate/conflicting paths, and missing deletes", async () => {
    const store = await createTempStore();
    try {
      const rawCid = await putRaw(store, "file-content");
      const filePbBytes = dagPb.encode({
        Data: new UnixFS({
          type: "file",
          data: new Uint8Array([1, 2]),
        }).marshal(),
        Links: [],
      });
      const filePbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(filePbBytes),
      );
      await store.put(filePbCid, filePbBytes);

      // decodeUnixfsDirectory errors
      expect(() => decodeUnixfsDirectory(new Uint8Array([0xff, 0xff]))).toThrow(
        HubError,
      );
      expect(() => decodeUnixfsDirectory(dagPb.encode({ Links: [] }))).toThrow(
        HubError,
      );
      expect(() =>
        decodeUnixfsDirectory(
          dagPb.encode({ Data: new Uint8Array([0xff, 0xff]), Links: [] }),
        ),
      ).toThrow(HubError);
      expect(() => decodeUnixfsDirectory(filePbBytes)).toThrow(HubError);

      // listUnixfsDirectoryLinks on non-dag-pb
      await expect(listUnixfsDirectoryLinks(store, rawCid)).rejects.toThrow(
        HubError,
      );

      // resolveUnixfsPath through non-dir returns undefined
      expect(await resolveUnixfsPath(store, rawCid, "a")).toBeUndefined();
      expect(await resolveUnixfsPath(store, filePbCid, "a")).toBeUndefined();

      const root = await encodeUnixfsDirectory([
        { Name: "file.txt", Hash: rawCid, Tsize: 12 },
        { Name: "pbfile.txt", Hash: filePbCid, Tsize: filePbBytes.byteLength },
      ]);
      await store.put(root.cid, root.bytes);

      // Duplicate & ancestor/descendant conflict
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "a/b", targetCid: rawCid },
          { op: "set", path: "a/b", targetCid: rawCid },
        ]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "a", targetCid: rawCid },
          { op: "set", path: "a/b", targetCid: rawCid },
        ]),
      ).rejects.toThrow(HubError);

      // File as parent directory (both raw and dag-pb file)
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "file.txt/child", targetCid: rawCid },
        ]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "set", path: "pbfile.txt/child", targetCid: rawCid },
        ]),
      ).rejects.toThrow(HubError);

      // Non-dir root
      await expect(
        applyUnixfsMutations(store, rawCid, [
          { op: "set", path: "a", targetCid: rawCid },
        ]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, filePbCid, [{ op: "delete", path: "a" }]),
      ).rejects.toThrow(HubError);

      // Delete non-existent paths & through non-dir ancestors
      await expect(
        applyUnixfsMutations(store, root.cid, [{ op: "delete", path: "nope" }]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "nope/child" },
        ]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "file.txt/child" },
        ]),
      ).rejects.toThrow(HubError);
      await expect(
        applyUnixfsMutations(store, root.cid, [
          { op: "delete", path: "pbfile.txt/child" },
        ]),
      ).rejects.toThrow(HubError);
      // Invalid path
      await expect(
        applyUnixfsMutations(store, root.cid, [{ op: "delete", path: "../x" }]),
      ).rejects.toThrow(HubError);
    } finally {
      await store.close();
    }
  });
});
