import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { openBundle, type BundleType } from "@ipab/bundle";
import { parseSwarmRootState, swarmRootType } from "@ipab/bundle/swarm-state";
import { IpfsStore } from "@ipab/ipfs-store";
import { HubError } from "../src/index.js";
import {
  ALLOWED_SWARM_IPLD_CODECS,
  DEFAULT_PROTECTED_ROOT_FILES,
  MUTABLE_UNIXFS_DIRECTORY_TYPES,
  SUPPORTED_UNIXFS_DIRECTORY_TYPES,
  SWARM_ROOT_METADATA_FILES,
  applyUnixfsMutations,
  createJsonBundle,
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  extractBundleReferencedCids,
  findNonDirectoryAncestor,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  normalizeSwarmFsPath,
  resolveUnixfsPath,
  validateSafeRelativePath,
  walkUnixfsNames,
  walkUnixfsTree,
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

  it("exports unified protected root file and UnixFS/IPLD protocol boundary constants (ARCH-028)", () => {
    expect([...SWARM_ROOT_METADATA_FILES].sort()).toEqual([
      ".bundle-type.yaml",
      ".bundle.yaml",
      "entry.json",
    ]);
    expect([...DEFAULT_PROTECTED_ROOT_FILES].sort()).toEqual([
      ".bundle-type.yaml",
      ".bundle.yaml",
      "data.json",
      "entry.json",
      "index.json",
    ]);
    expect([...ALLOWED_SWARM_IPLD_CODECS].sort((a, b) => a - b)).toEqual([
      0x55, 0x70, 0x71,
    ]);
    expect([...SUPPORTED_UNIXFS_DIRECTORY_TYPES].sort()).toEqual([
      "directory",
      "hamt-sharded-directory",
    ]);
    expect([...MUTABLE_UNIXFS_DIRECTORY_TYPES]).toEqual(["directory"]);
  });

  it("reads HAMT-sharded directories (including nested sub-shards) and rejects flat decode/mutation with UNSUPPORTED_HAMT_DIRECTORY (ARCH-028)", async () => {
    const store = await createTempStore();
    try {
      const aCid = await putRaw(store, "file-a");
      const bCid = await putRaw(store, "file-b");
      const nestedCid = await putRaw(store, "nested-file");

      const flatSubDir = await encodeUnixfsDirectory([
        { Name: "leaf.txt", Hash: nestedCid, Tsize: 11 },
      ]);
      await store.put(flatSubDir.cid, flatSubDir.bytes);

      const hamtData = new UnixFS({
        type: "hamt-sharded-directory",
        fanout: 256n,
        hashType: 0x22n,
        data: new Uint8Array(32),
      }).marshal();

      // Child HAMT shard holding "b.txt" and "sub" directory under bucket "0B".
      const subShardBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [
            { Name: "1Fb.txt", Hash: bCid, Tsize: 6 },
            { Name: "2Asub", Hash: flatSubDir.cid, Tsize: flatSubDir.tsize },
          ],
        }),
      );
      const subShardCid = CID.createV1(
        dagPb.code,
        await sha256.digest(subShardBytes),
      );
      await store.put(subShardCid, subShardBytes);

      // Root HAMT shard holding "a.txt" directly and pointing bucket "0B" to subShardCid.
      const hamtRootBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [
            { Name: "0Aa.txt", Hash: aCid, Tsize: 6 },
            { Name: "0B", Hash: subShardCid, Tsize: subShardBytes.byteLength },
          ],
        }),
      );
      const hamtRootCid = CID.createV1(
        dagPb.code,
        await sha256.digest(hamtRootBytes),
      );
      await store.put(hamtRootCid, hamtRootBytes);

      // Read helpers seamlessly support HAMT-sharded directories.
      const entries = await listUnixfsDirectory(store, hamtRootCid);
      expect([...entries.keys()].sort()).toEqual(["a.txt", "b.txt", "sub"]);
      expect(entries.get("a.txt")?.toString()).toBe(aCid.toString());
      expect(entries.get("b.txt")?.toString()).toBe(bCid.toString());
      expect(entries.get("sub")?.toString()).toBe(flatSubDir.cid.toString());

      expect(
        (await resolveUnixfsPath(store, hamtRootCid, "a.txt"))?.toString(),
      ).toBe(aCid.toString());
      expect(
        (await resolveUnixfsPath(store, hamtRootCid, "b.txt"))?.toString(),
      ).toBe(bCid.toString());
      expect(
        (
          await resolveUnixfsPath(store, hamtRootCid, "sub/leaf.txt")
        )?.toString(),
      ).toBe(nestedCid.toString());

      // findNonDirectoryAncestor recognizes HAMT directories as valid directories.
      expect(
        await findNonDirectoryAncestor(store, hamtRootCid, "sub/leaf.txt"),
      ).toBeUndefined();
      expect(
        await findNonDirectoryAncestor(store, hamtRootCid, "a.txt/child"),
      ).toEqual({
        ancestorPath: "a.txt",
        cid: aCid,
      });

      // Single-block flat decode and mutations fail explicitly with UNSUPPORTED_HAMT_DIRECTORY.
      expect(() => decodeUnixfsDirectory(hamtRootBytes)).toThrow(
        expect.objectContaining({
          code: "UNSUPPORTED_HAMT_DIRECTORY",
          status: 400,
        }),
      );
      await expect(
        applyUnixfsMutations(store, hamtRootCid, [
          { op: "set", path: "new.txt", targetCid: aCid },
        ]),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_HAMT_DIRECTORY",
        status: 400,
      });
      await expect(
        applyUnixfsMutations(store, hamtRootCid, [
          { op: "delete", path: "a.txt" },
        ]),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_HAMT_DIRECTORY",
        status: 400,
      });

      // Nested HAMT directory inside a flat root also reports UNSUPPORTED_HAMT_DIRECTORY on mutation.
      const flatRoot = await encodeUnixfsDirectory([
        { Name: "sharded", Hash: hamtRootCid, Tsize: hamtRootBytes.byteLength },
      ]);
      await store.put(flatRoot.cid, flatRoot.bytes);
      await expect(
        applyUnixfsMutations(store, flatRoot.cid, [
          { op: "set", path: "sharded/new.txt", targetCid: aCid },
        ]),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_HAMT_DIRECTORY",
        status: 400,
      });
      await expect(
        applyUnixfsMutations(store, flatRoot.cid, [
          { op: "delete", path: "sharded/a.txt" },
        ]),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_HAMT_DIRECTORY",
        status: 400,
      });

      // Invalid HAMT fanout and non-HAMT sub-shard are rejected cleanly.
      const badFanoutBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "hamt-sharded-directory",
            fanout: 1n,
            hashType: 0x22n,
            data: new Uint8Array(1),
          }).marshal(),
          Links: [],
        }),
      );
      expect(() => decodeUnixfsDirectory(badFanoutBytes)).toThrow(
        expect.objectContaining({ code: "INVALID_REQUEST", status: 400 }),
      );

      const badSubShardBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [{ Name: "0A", Hash: flatSubDir.cid, Tsize: 1 }],
        }),
      );
      const badSubShardCid = CID.createV1(
        dagPb.code,
        await sha256.digest(badSubShardBytes),
      );
      await store.put(badSubShardCid, badSubShardBytes);
      await expect(
        listUnixfsDirectory(store, badSubShardCid),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

      const rawSubShardBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [{ Name: "0A", Hash: aCid, Tsize: 1 }],
        }),
      );
      const rawSubShardCid = CID.createV1(
        dagPb.code,
        await sha256.digest(rawSubShardBytes),
      );
      await store.put(rawSubShardCid, rawSubShardBytes);
      await expect(
        listUnixfsDirectory(store, rawSubShardCid),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

      // extractBundleReferencedCids treats ordinary JSON bundles (including legacy Artifact wrappers) as opaque.
      const manifestBytes = new TextEncoder().encode(
        `${JSON.stringify({
          title: "HAMT Generic Bundle",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        })}\n`,
      );
      const manifestCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(manifestBytes),
      );
      await store.put(manifestCid, manifestBytes);
      const typeBytes = new TextEncoder().encode(
        `${JSON.stringify({
          contentType: "application/json",
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["value", "timestamp"],
            properties: {
              value: { type: "string", minLength: 1, maxLength: 128 },
              previous: { type: "string", minLength: 1, maxLength: 128 },
              timestamp: { type: "string", format: "date-time" },
            },
          },
        })}\n`,
      );
      const typeCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(typeBytes),
      );
      await store.put(typeCid, typeBytes);
      const entryBytes = new TextEncoder().encode(
        `${JSON.stringify({
          value: aCid.toString(),
          previous: bCid.toString(),
          timestamp: "2026-12-17T00:00:00.000Z",
        })}\n`,
      );
      const entryCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(entryBytes),
      );
      await store.put(entryCid, entryBytes);
      const hamtBundleBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [
            {
              Name: "0A.bundle.yaml",
              Hash: manifestCid,
              Tsize: manifestBytes.byteLength,
            },
            {
              Name: "0B.bundle-type.yaml",
              Hash: typeCid,
              Tsize: typeBytes.byteLength,
            },
            {
              Name: "0Centry.json",
              Hash: entryCid,
              Tsize: entryBytes.byteLength,
            },
          ],
        }),
      );
      const hamtBundleCid = CID.createV1(
        dagPb.code,
        await sha256.digest(hamtBundleBytes),
      );
      await store.put(hamtBundleCid, hamtBundleBytes);
      const refs = await extractBundleReferencedCids(
        store,
        hamtBundleCid,
        dagPb.decode(hamtBundleBytes),
      );
      expect(refs).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("walks UnixFS names and full trees with bundle boundaries, unreachable subtrees, and depth/node limits (ARCH-027)", async () => {
    const store = await createTempStore();
    try {
      const manifest = await putRaw(store, "title: sample\n");
      const type = await putRaw(store, "contentType: application/json\n");
      const data = await putRaw(store, '{"ok":true}');
      const innerDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: manifest, Tsize: 14 },
        { Name: ".bundle-type.yaml", Hash: type, Tsize: 30 },
        { Name: "data.json", Hash: data, Tsize: 11 },
      ]);
      await store.put(innerDir.cid, innerDir.bytes);

      const outerDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: manifest, Tsize: 14 },
        { Name: ".bundle-type.yaml", Hash: type, Tsize: 30 },
        { Name: "nested", Hash: innerDir.cid, Tsize: innerDir.tsize },
      ]);
      await store.put(outerDir.cid, outerDir.bytes);

      const pbFileBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "file",
            data: new TextEncoder().encode("chunk"),
          }).marshal(),
          Links: [],
        }),
      );
      const pbFileCid = CID.createV1(
        dagPb.code,
        await sha256.digest(pbFileBytes),
      );
      await store.put(pbFileCid, pbFileBytes);

      const cborBytes = new TextEncoder().encode("cbor");
      const cborCid = CID.createV1(0x71, await sha256.digest(cborBytes));
      await store.put(cborCid, cborBytes);

      const plainPbBytes = dagPb.encode(dagPb.prepare({ Links: [] }));
      const plainPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(plainPbBytes),
      );
      await store.put(plainPbCid, plainPbBytes);

      const missingCid = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-subtree")),
      );

      const root = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: manifest, Tsize: 14 },
        { Name: "bundle", Hash: outerDir.cid, Tsize: outerDir.tsize },
        { Name: "chunked", Hash: pbFileCid, Tsize: pbFileBytes.byteLength },
        { Name: "cbor", Hash: cborCid, Tsize: cborBytes.byteLength },
        { Name: "plain", Hash: plainPbCid, Tsize: plainPbBytes.byteLength },
        { Name: "raw.txt", Hash: data, Tsize: 11 },
        { Name: "offline", Hash: missingCid, Tsize: 42 },
      ]);
      await store.put(root.cid, root.bytes);

      const namesFull = await walkUnixfsNames(store, root.cid, {
        skipRootFiles: new Set([".bundle.yaml"]),
      });
      expect(namesFull.skippedSubtrees).toBe(1);
      expect(namesFull.truncated).toBe(false);
      expect(namesFull.entries.map((e) => e.name)).toEqual([
        "bundle",
        "bundle/nested",
        "cbor",
        "chunked",
        "plain",
        "raw.txt",
      ]);

      const namesStopped = await walkUnixfsNames(store, root.cid, {
        skipRootFiles: new Set([".bundle.yaml"]),
        prefix: "p",
        stopAtBundle: true,
      });
      expect(namesStopped.entries.map((e) => e.name)).toEqual([
        "p/bundle",
        "p/cbor",
        "p/chunked",
        "p/plain",
        "p/raw.txt",
      ]);

      expect(
        (await walkUnixfsNames(store, root.cid, { maxDepth: -1 })).truncated,
      ).toBe(true);
      expect((await walkUnixfsNames(store, missingCid)).skippedSubtrees).toBe(
        1,
      );
      expect((await walkUnixfsNames(store, pbFileCid)).entries).toEqual([]);

      const tree = await walkUnixfsTree(store, root.cid, {
        skipRootFiles: new Set([".bundle.yaml"]),
        prefix: "root",
      });
      expect(tree.skippedSubtrees).toBe(1);
      expect(tree.truncated).toBe(false);
      expect(tree.entries.map((e) => [e.path, e.kind])).toEqual([
        ["root/bundle", "directory"],
        ["root/bundle/.bundle-type.yaml", "raw"],
        ["root/bundle/.bundle.yaml", "raw"],
        ["root/bundle/nested", "directory"],
        ["root/bundle/nested/.bundle-type.yaml", "raw"],
        ["root/bundle/nested/.bundle.yaml", "raw"],
        ["root/bundle/nested/data.json", "raw"],
        ["root/cbor", "other"],
        ["root/chunked", "file"],
        ["root/plain", "other"],
        ["root/raw.txt", "raw"],
      ]);

      expect(
        (await walkUnixfsTree(store, root.cid, { maxDepth: 0 })).truncated,
      ).toBe(true);
      expect((await walkUnixfsTree(store, missingCid)).skippedSubtrees).toBe(1);
      expect((await walkUnixfsTree(store, pbFileCid)).entries).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("validates strict relative paths and normalizes undefined/dot root paths", () => {
    expect(validateSafeRelativePath("docs/a.md")).toBe("docs/a.md");
    expect(() => validateSafeRelativePath("")).toThrow(HubError);
    expect(() => validateSafeRelativePath("abcd", { maxLength: 3 })).toThrow(
      HubError,
    );
    expect(() => validateSafeRelativePath("a:b")).toThrow(HubError);
    expect(() => validateSafeRelativePath("a/\uD800")).toThrow(HubError);
    expect(() => validateSafeRelativePath("/leading")).toThrow(HubError);
    expect(() => validateSafeRelativePath("a/./b")).toThrow(HubError);
    expect(() => validateSafeRelativePath("a/../b")).toThrow(HubError);
    expect(() => validateSafeRelativePath("a/b.")).toThrow(HubError);
    expect(() => validateSafeRelativePath("a/b ")).toThrow(HubError);
    expect(() =>
      validateSafeRelativePath("", {
        onError: (msg) => {
          throw new TypeError(`rel:${msg}`);
        },
      }),
    ).toThrow(TypeError);

    expect(normalizeSwarmFsPath(undefined, { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(normalizeSwarmFsPath(".", { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(() => normalizeSwarmFsPath(undefined)).toThrow(HubError);
    expect(() => normalizeSwarmFsPath(".")).toThrow(HubError);
  });

  it("handles HAMT guard rails, unnamed/sizeless links, ancestor checks, and multi-dir mutation edge cases", async () => {
    const store = await createTempStore();
    try {
      const fileCid = await putRaw(store, "payload");
      const filePbBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "file",
            data: new Uint8Array([9, 8]),
          }).marshal(),
          Links: [],
        }),
      );
      const filePbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(filePbBytes),
      );
      await store.put(filePbCid, filePbBytes);

      // encodeUnixfsDirectory / decodeUnixfsDirectory with omitted Name/Tsize
      const encodedNoSize = await encodeUnixfsDirectory([{ Hash: fileCid }]);
      expect(encodedNoSize.tsize).toBe(encodedNoSize.bytes.byteLength);
      const rawUnnamedDir = dagPb.encode({
        Data: new UnixFS({ type: "directory" }).marshal(),
        Links: [{ Hash: fileCid }, { Name: "named", Hash: fileCid }],
      });
      const decodedUnnamed = decodeUnixfsDirectory(rawUnnamedDir);
      expect([...decodedUnnamed.links.keys()]).toEqual(["named"]);
      expect(decodedUnnamed.links.get("named")?.Tsize).toBeUndefined();

      // Default HAMT fanout (undefined -> 256) and >65536 fanout rejection
      const defaultFanoutHamt = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "hamt-sharded-directory",
            hashType: 0x22n,
            data: new Uint8Array(1),
          }).marshal(),
          Links: [
            { Hash: fileCid },
            { Name: "0", Hash: fileCid },
            { Name: "0Aitem", Hash: fileCid },
          ],
        }),
      );
      const defaultHamtCid = CID.createV1(
        dagPb.code,
        await sha256.digest(defaultFanoutHamt),
      );
      await store.put(defaultHamtCid, defaultFanoutHamt);
      const defaultHamtEntries = await listUnixfsDirectory(
        store,
        defaultHamtCid,
      );
      expect([...defaultHamtEntries.keys()]).toEqual(["item"]);

      const hugeFanoutHamt = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "hamt-sharded-directory",
            fanout: 70000n,
            hashType: 0x22n,
            data: new Uint8Array(1),
          }).marshal(),
          Links: [],
        }),
      );
      expect(() => decodeUnixfsDirectory(hugeFanoutHamt)).toThrow(
        expect.objectContaining({ code: "INVALID_REQUEST", status: 400 }),
      );

      // HAMT shard cycle detection (via two shards sharing a repeated visited sub-shard)
      const hamtData = new UnixFS({
        type: "hamt-sharded-directory",
        fanout: 256n,
        hashType: 0x22n,
        data: new Uint8Array(32),
      }).marshal();
      const leafShardBytes = dagPb.encode(
        dagPb.prepare({ Data: hamtData, Links: [] }),
      );
      const leafShardCid = CID.createV1(
        dagPb.code,
        await sha256.digest(leafShardBytes),
      );
      await store.put(leafShardCid, leafShardBytes);
      const dupShardBytes = dagPb.encode(
        dagPb.prepare({
          Data: hamtData,
          Links: [
            { Name: "01", Hash: leafShardCid },
            { Name: "02", Hash: leafShardCid },
          ],
        }),
      );
      const dupShardCid = CID.createV1(
        dagPb.code,
        await sha256.digest(dupShardBytes),
      );
      await store.put(dupShardCid, dupShardBytes);
      await expect(listUnixfsDirectory(store, dupShardCid)).rejects.toThrow(
        /cycle/i,
      );

      // HAMT max depth (>16) detection
      let deepCid = leafShardCid;
      for (let i = 0; i < 17; i++) {
        const bytes = dagPb.encode(
          dagPb.prepare({
            Data: hamtData,
            Links: [{ Name: "0A", Hash: deepCid }],
          }),
        );
        deepCid = CID.createV1(dagPb.code, await sha256.digest(bytes));
        await store.put(deepCid, bytes);
      }
      await expect(listUnixfsDirectory(store, deepCid)).rejects.toThrow(
        /maximum shard depth/i,
      );

      // findNonDirectoryAncestor edge cases
      const subDir = await encodeUnixfsDirectory([
        { Name: "file.txt", Hash: fileCid, Tsize: 7 },
        { Name: "pb.txt", Hash: filePbCid, Tsize: filePbBytes.byteLength },
      ]);
      await store.put(subDir.cid, subDir.bytes);
      const flatRoot = await encodeUnixfsDirectory([
        { Name: "dir", Hash: subDir.cid, Tsize: subDir.tsize },
      ]);
      await store.put(flatRoot.cid, flatRoot.bytes);

      expect(
        await findNonDirectoryAncestor(store, flatRoot.cid, "single"),
      ).toBeUndefined();
      expect(await findNonDirectoryAncestor(store, fileCid, "a/b")).toEqual({
        ancestorPath: "",
        cid: fileCid,
      });
      expect(await findNonDirectoryAncestor(store, filePbCid, "a/b")).toEqual({
        ancestorPath: "",
        cid: filePbCid,
      });
      expect(
        await findNonDirectoryAncestor(store, flatRoot.cid, "missing/b"),
      ).toBeUndefined();
      expect(
        await findNonDirectoryAncestor(store, flatRoot.cid, "dir/pb.txt/child"),
      ).toEqual({ ancestorPath: "dir/pb.txt", cid: filePbCid });
      expect(
        await findNonDirectoryAncestor(store, flatRoot.cid, "dir/new/child"),
      ).toBeUndefined();

      // applyUnixfsMutations: non-dir root delete (404), corrupt dagPb root set (400), shared parent reuse, nested prune, emptying root
      await expect(
        applyUnixfsMutations(store, fileCid, [{ op: "delete", path: "a" }]),
      ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
      await expect(
        applyUnixfsMutations(store, filePbCid, [
          { op: "set", path: "a", targetCid: fileCid },
        ]),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });

      // targetCid is dag-pb node with link lacking Tsize (covers nodeTsize Tsize ?? 0)
      const noTsizeDirCid = CID.createV1(
        dagPb.code,
        await sha256.digest(rawUnnamedDir),
      );
      await store.put(noTsizeDirCid, rawUnnamedDir);

      const batch1 = await applyUnixfsMutations(store, flatRoot.cid, [
        { op: "set", path: "z/b/2.txt", targetCid: fileCid },
        { op: "set", path: "a/deep/1.txt", targetCid: noTsizeDirCid },
        { op: "set", path: "a/deep/2.txt", targetCid: fileCid },
      ]);
      expect(batch1.changed).toBe(true);

      // Delete both siblings in same batch (reuses loaded parent node + prunes both `deep` and `a`)
      const batch2 = await applyUnixfsMutations(store, batch1.newRootCid, [
        { op: "delete", path: "a/deep/1.txt" },
        { op: "delete", path: "a/deep/2.txt" },
      ]);
      expect(
        await resolveUnixfsPath(store, batch2.newRootCid, "a"),
      ).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it("extracts App source.cid refs only and handles malformed/non-matching bundles gracefully", async () => {
    const store = await createTempStore();
    try {
      const targetCid = await putRaw(store, "app-source");

      // Non-directory / missing Data / invalid UnixFS / plain dir without manifest -> []
      const noDataNode = dagPb.prepare({ Links: [] });
      const noDataCid = CID.createV1(
        dagPb.code,
        await sha256.digest(dagPb.encode(noDataNode)),
      );
      expect(
        await extractBundleReferencedCids(store, noDataCid, noDataNode),
      ).toEqual([]);

      const badDataNode = dagPb.prepare({
        Data: new Uint8Array([0xff, 0xff]),
        Links: [],
      });
      expect(
        await extractBundleReferencedCids(store, noDataCid, badDataNode),
      ).toEqual([]);

      const fileNode = dagPb.prepare({
        Data: new UnixFS({
          type: "file",
          data: new Uint8Array([1]),
        }).marshal(),
        Links: [],
      });
      expect(
        await extractBundleReferencedCids(store, noDataCid, fileNode),
      ).toEqual([]);

      const plainDir = await encodeUnixfsDirectory([
        { Name: "readme.md", Hash: targetCid, Tsize: 10 },
      ]);
      await store.put(plainDir.cid, plainDir.bytes);
      expect(
        await extractBundleReferencedCids(
          store,
          plainDir.cid,
          dagPb.decode(plainDir.bytes),
        ),
      ).toEqual([]);

      // Unparseable manifest and directory-as-manifest -> []
      const badManifestDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: plainDir.cid, Tsize: plainDir.tsize },
      ]);
      await store.put(badManifestDir.cid, badManifestDir.bytes);
      expect(
        await extractBundleReferencedCids(
          store,
          badManifestDir.cid,
          dagPb.decode(badManifestDir.bytes),
        ),
      ).toEqual([]);

      // Oversized metadata file -> []
      const hugeBytes = new Uint8Array(256 * 1024 + 16);
      const hugeCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(hugeBytes),
      );
      await store.put(hugeCid, hugeBytes);
      const hugeManifestDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: hugeCid, Tsize: hugeBytes.byteLength },
      ]);
      await store.put(hugeManifestDir.cid, hugeManifestDir.bytes);
      expect(
        await extractBundleReferencedCids(
          store,
          hugeManifestDir.cid,
          dagPb.decode(hugeManifestDir.bytes),
        ),
      ).toEqual([]);

      // Non-artifact / non-app bundle schema -> []
      const rootBundleCidStr = await createJsonBundle(store, swarmRootType, {
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        templatePath: "ipab/templates",
        skillPath: "ipab/skills",
      });
      const rootBundleCid = CID.parse(rootBundleCidStr);
      const rootBundleBytes = await store.block.get(rootBundleCidStr);
      expect(
        await extractBundleReferencedCids(
          store,
          rootBundleCid,
          dagPb.decode(rootBundleBytes),
          new AbortController().signal,
        ),
      ).toEqual([]);

      // Missing type file -> []
      const validManifestCid = await putRaw(
        store,
        JSON.stringify({
          title: "Missing Type",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
      );
      const missingTypeDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: validManifestCid, Tsize: 80 },
      ]);
      await store.put(missingTypeDir.cid, missingTypeDir.bytes);
      expect(
        await extractBundleReferencedCids(
          store,
          missingTypeDir.cid,
          dagPb.decode(missingTypeDir.bytes),
        ),
      ).toEqual([]);

      // App bundle extracts source.cid
      const appBundleType: BundleType = {
        contentType: "application/json",
        schema: {
          $id: "urn:ipab:node-app.v1",
          type: "object",
          additionalProperties: false,
          required: ["name", "version", "entry"],
          properties: {
            name: { type: "string" },
            version: { type: "string" },
            description: { type: "string" },
            entry: { type: "string" },
            source: {
              type: "object",
              additionalProperties: false,
              required: ["cid"],
              properties: { cid: { type: "string" } },
            },
            supportedSchemas: { type: "string" },
            author: {
              type: "object",
              additionalProperties: false,
              required: ["name"],
              properties: {
                name: { type: "string" },
                email: { type: "string" },
              },
            },
            license: { type: "string" },
            icon: { type: "string" },
            i18n: {
              type: "object",
              additionalProperties: {
                type: "object",
                additionalProperties: false,
                properties: {
                  name: { type: "string" },
                  description: { type: "string" },
                },
              },
            },
          },
        },
      };
      const appCidStr = await createJsonBundle(store, appBundleType, {
        name: "demo",
        version: "1.0.0",
        entry: "index.js",
        source: { cid: targetCid.toString() },
      });
      const appCid = CID.parse(appCidStr);
      const appBytes = await store.block.get(appCidStr);
      const appRefs = await extractBundleReferencedCids(
        store,
        appCid,
        dagPb.decode(appBytes),
      );
      expect(appRefs.map((c) => c.toString())).toEqual([targetCid.toString()]);

      // Ordinary / legacy wrapper JSON bundles are opaque (value/previous ignored even if duplicate or invalid)
      const legacyWrapperType: BundleType = {
        contentType: "application/json",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["value", "timestamp"],
          properties: {
            value: { type: "string", minLength: 1, maxLength: 128 },
            previous: { type: "string", minLength: 1, maxLength: 128 },
            timestamp: { type: "string", format: "date-time" },
          },
        },
      };
      const dupWrapperCidStr = await createJsonBundle(
        store,
        legacyWrapperType,
        {
          value: targetCid.toString(),
          previous: targetCid.toString(),
          timestamp: "2026-12-17T00:00:00.000Z",
        },
      );
      const dupWrapperCid = CID.parse(dupWrapperCidStr);
      expect(
        await extractBundleReferencedCids(
          store,
          dupWrapperCid,
          dagPb.decode(await store.block.get(dupWrapperCidStr)),
        ),
      ).toEqual([]);

      const badCidWrapperStr = await createJsonBundle(
        store,
        legacyWrapperType,
        {
          value: "not-a-valid-cid",
          previous: "also-not-a-cid",
          timestamp: "2026-12-17T00:00:00.000Z",
        },
      );
      const badCidWrapper = CID.parse(badCidWrapperStr);
      expect(
        await extractBundleReferencedCids(
          store,
          badCidWrapper,
          dagPb.decode(await store.block.get(badCidWrapperStr)),
        ),
      ).toEqual([]);

      // App bundle edge cases: non-object entry, missing/non-object source, missing/non-string cid -> []
      const arrayEntryCidStr = await createJsonBundle(store, appBundleType, [
        "not-an-object",
      ]);
      const arrayEntryCid = CID.parse(arrayEntryCidStr);
      expect(
        await extractBundleReferencedCids(
          store,
          arrayEntryCid,
          dagPb.decode(await store.block.get(arrayEntryCidStr)),
        ),
      ).toEqual([]);

      for (const entryPayload of [
        { name: "demo", version: "1.0.0", entry: "index.js" },
        { name: "demo", version: "1.0.0", entry: "index.js", source: null },
        {
          name: "demo",
          version: "1.0.0",
          entry: "index.js",
          source: ["not-an-object"],
        },
        { name: "demo", version: "1.0.0", entry: "index.js", source: {} },
        {
          name: "demo",
          version: "1.0.0",
          entry: "index.js",
          source: { cid: 123 },
        },
      ]) {
        const edgeAppStr = await createJsonBundle(
          store,
          appBundleType,
          entryPayload,
        );
        const edgeAppCid = CID.parse(edgeAppStr);
        expect(
          await extractBundleReferencedCids(
            store,
            edgeAppCid,
            dagPb.decode(await store.block.get(edgeAppStr)),
          ),
        ).toEqual([]);
      }

      // App bundle with invalid source.cid throws 400 INVALID_REQUEST
      const badSourceAppStr = await createJsonBundle(store, appBundleType, {
        name: "demo",
        version: "1.0.0",
        entry: "index.js",
        source: { cid: "not-a-valid-cid" },
      });
      const badSourceAppCid = CID.parse(badSourceAppStr);
      await expect(
        extractBundleReferencedCids(
          store,
          badSourceAppCid,
          dagPb.decode(await store.block.get(badSourceAppStr)),
        ),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });

      // Missing entry.json on exact App type returns []
      const appTypeCid = await putRaw(store, JSON.stringify(appBundleType));
      const missingEntryDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: validManifestCid, Tsize: 80 },
        { Name: ".bundle-type.yaml", Hash: appTypeCid, Tsize: 200 },
      ]);
      await store.put(missingEntryDir.cid, missingEntryDir.bytes);
      expect(
        await extractBundleReferencedCids(
          store,
          missingEntryDir.cid,
          dagPb.decode(missingEntryDir.bytes),
        ),
      ).toEqual([]);

      // walkUnixfsTree / walkUnixfsNames extra classification & maxNodes branches
      const corruptPbBytes = new Uint8Array([0xff, 0xff]);
      const corruptPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(corruptPbBytes),
      );
      await store.put(corruptPbCid, corruptPbBytes);

      const badUnixfsPbBytes = dagPb.encode(
        dagPb.prepare({ Data: new Uint8Array([0xff, 0xff]), Links: [] }),
      );
      const badUnixfsPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(badUnixfsPbBytes),
      );
      await store.put(badUnixfsPbCid, badUnixfsPbBytes);

      const symlinkPbBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "symlink",
            data: new TextEncoder().encode("target"),
          }).marshal(),
          Links: [],
        }),
      );
      const symlinkPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(symlinkPbBytes),
      );
      await store.put(symlinkPbCid, symlinkPbBytes);

      const rawUnixfsPbBytes = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({
            type: "raw",
            data: new TextEncoder().encode("raw-pb"),
          }).marshal(),
          Links: [],
        }),
      );
      const rawUnixfsPbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(rawUnixfsPbBytes),
      );
      await store.put(rawUnixfsPbCid, rawUnixfsPbBytes);

      const mixedRoot = await encodeUnixfsDirectory([
        { Name: "bad-unixfs", Hash: badUnixfsPbCid, Tsize: 4 },
        { Name: "corrupt-pb", Hash: corruptPbCid, Tsize: 2 },
        { Name: "raw-pb", Hash: rawUnixfsPbCid, Tsize: 10 },
        { Name: "symlink", Hash: symlinkPbCid, Tsize: 10 },
      ]);
      await store.put(mixedRoot.cid, mixedRoot.bytes);

      const treeNoPrefix = await walkUnixfsTree(store, mixedRoot.cid);
      expect(treeNoPrefix.entries.map((e) => [e.path, e.kind])).toEqual([
        ["bad-unixfs", "other"],
        ["corrupt-pb", "other"],
        ["raw-pb", "file"],
        ["symlink", "other"],
      ]);
      expect(
        (await walkUnixfsTree(store, mixedRoot.cid, { maxNodes: 0 })).truncated,
      ).toBe(true);
      expect(
        (await walkUnixfsNames(store, mixedRoot.cid, { maxNodes: 0 }))
          .truncated,
      ).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe(
  "walkUnixfsTree skipDotEntries option (BUG-011)",
  { tags: ["unit"] },
  () => {
    it("hides dot entries and hidden subtrees at every depth while preserving non-dot root skips, a.b files, and default unfiltered behavior", async () => {
      const blocks = new Map<string, Uint8Array>();
      const put = (cid: CID, bytes: Uint8Array) => {
        blocks.set(cid.toV1().toString(), bytes);
        return Promise.resolve(cid.toV1());
      };
      const putRawMem = async (text: string) => {
        const bytes = new TextEncoder().encode(text);
        const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
        return put(cid, bytes);
      };
      const memStore = {
        block: {
          get: (key: string) => {
            const bytes = blocks.get(key);
            if (!bytes) return Promise.reject(new Error(`missing ${key}`));
            return Promise.resolve(bytes);
          },
        },
      } as unknown as IpfsStore;

      const visLeaf = await putRawMem("visible");
      const dotLeaf = await putRawMem("hidden");
      const metaLeaf = await putRawMem("meta");

      const hiddenDir = await encodeUnixfsDirectory([
        { Name: "inside-hidden.txt", Hash: visLeaf, Tsize: 7 },
      ]);
      await put(hiddenDir.cid, hiddenDir.bytes);

      const bundleDir = await encodeUnixfsDirectory([
        { Name: ".bundle.yaml", Hash: dotLeaf, Tsize: 6 },
        { Name: ".bundle-type.yaml", Hash: dotLeaf, Tsize: 6 },
        { Name: ".other", Hash: dotLeaf, Tsize: 6 },
        { Name: ".secret-dir", Hash: hiddenDir.cid, Tsize: hiddenDir.tsize },
        { Name: "a.b", Hash: visLeaf, Tsize: 7 },
        { Name: "data.json", Hash: visLeaf, Tsize: 7 },
      ]);
      await put(bundleDir.cid, bundleDir.bytes);

      const root = await encodeUnixfsDirectory([
        { Name: "entry.json", Hash: metaLeaf, Tsize: 4 },
        { Name: ".root-hidden", Hash: hiddenDir.cid, Tsize: hiddenDir.tsize },
        { Name: "notes", Hash: bundleDir.cid, Tsize: bundleDir.tsize },
      ]);
      await put(root.cid, root.bytes);

      // Default (skipDotEntries omitted -> false): includes all dot entries and hidden subtrees
      const defaultWalk = await walkUnixfsTree(memStore, root.cid);
      expect(defaultWalk.entries.map((e) => e.path)).toEqual([
        ".root-hidden",
        ".root-hidden/inside-hidden.txt",
        "entry.json",
        "notes",
        "notes/.bundle-type.yaml",
        "notes/.bundle.yaml",
        "notes/.other",
        "notes/.secret-dir",
        "notes/.secret-dir/inside-hidden.txt",
        "notes/a.b",
        "notes/data.json",
      ]);

      // skipDotEntries: true + skipRootFiles: non-dot root protection works alongside dot skipping
      const filtered = await walkUnixfsTree(memStore, root.cid, {
        skipRootFiles: new Set(["entry.json"]),
        skipDotEntries: true,
      });
      expect(filtered.truncated).toBe(false);
      expect(filtered.skippedSubtrees).toBe(0);
      expect(filtered.entries.map((e) => e.path)).toEqual([
        "notes",
        "notes/a.b",
        "notes/data.json",
      ]);

      // Explicitly walking a hidden directory lists its visible children
      const explicitHidden = await walkUnixfsTree(memStore, hiddenDir.cid, {
        skipDotEntries: true,
        prefix: ".root-hidden",
      });
      expect(explicitHidden.entries.map((e) => e.path)).toEqual([
        ".root-hidden/inside-hidden.txt",
      ]);
    });
  },
);

describe(
  "walkUnixfsTree skipDotEntries avoids reading hidden children (BUG-011)",
  { tags: ["mock"] },
  () => {
    it("never reads hidden child blocks or charges node budget/skippedSubtrees even when hidden blocks are missing", async () => {
      const missingHiddenDirCid = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-hidden-dir")),
      );
      const visibleFileBytes = new TextEncoder().encode("ok");
      const visibleFileCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(visibleFileBytes),
      );
      const root = await encodeUnixfsDirectory([
        { Name: ".missing-dir", Hash: missingHiddenDirCid, Tsize: 10 },
        { Name: "visible.txt", Hash: visibleFileCid, Tsize: 2 },
      ]);
      const readCids: string[] = [];
      const mockStore = {
        block: {
          get: (key: string) => {
            readCids.push(key);
            if (key === root.cid.toV1().toString()) {
              return Promise.resolve(root.bytes);
            }
            return Promise.reject(new Error(`unexpected read: ${key}`));
          },
        },
      } as unknown as IpfsStore;

      const res = await walkUnixfsTree(mockStore, root.cid, {
        skipDotEntries: true,
        maxNodes: 1,
      });
      expect(res.truncated).toBe(false);
      expect(res.skippedSubtrees).toBe(0);
      expect(res.entries.map((e) => e.path)).toEqual(["visible.txt"]);
      expect(readCids).toEqual([root.cid.toV1().toString()]);
      expect(readCids).not.toContain(missingHiddenDirCid.toV1().toString());
    });
  },
);
