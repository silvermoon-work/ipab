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
});
