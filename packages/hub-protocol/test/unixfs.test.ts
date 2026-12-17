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
import {
  artifactType,
  parseSwarmRootState,
  swarmRootType,
} from "@ipab/bundle/swarm-state";
import { IpfsStore } from "@ipab/ipfs-store";
import { HubError } from "../src/index.js";
import {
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
        configUrl:
          "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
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

  it("detects non-directory ancestors across raw roots, dag-pb files, missing intermediates, and nested directories", async () => {
    const store = await createTempStore();
    try {
      const rawCid = await putRaw(store, "leaf-bytes");
      const filePbBytes = dagPb.encode({
        Data: new UnixFS({
          type: "file",
          data: new Uint8Array([1, 2, 3]),
        }).marshal(),
        Links: [],
      });
      const filePbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(filePbBytes),
      );
      await store.put(filePbCid, filePbBytes);

      const subDir = await encodeUnixfsDirectory([
        { Name: "leaf.txt", Hash: rawCid, Tsize: 10 },
      ]);
      await store.put(subDir.cid, subDir.bytes);

      const root = await encodeUnixfsDirectory([
        { Name: "file.txt", Hash: rawCid, Tsize: 10 },
        { Name: "pbfile.txt", Hash: filePbCid, Tsize: filePbBytes.byteLength },
        { Name: "docs", Hash: subDir.cid, Tsize: subDir.tsize },
      ]);
      await store.put(root.cid, root.bytes);

      // Single-segment path has no strict ancestors
      expect(
        await findNonDirectoryAncestor(store, root.cid, "file.txt"),
      ).toBeUndefined();

      // Non-dag-pb root and dag-pb non-directory root block nested paths at ""
      const rawRootBlock = await findNonDirectoryAncestor(
        store,
        rawCid,
        "a/b.txt",
      );
      expect(rawRootBlock?.ancestorPath).toBe("");
      expect(rawRootBlock?.cid.equals(rawCid)).toBe(true);

      const pbRootBlock = await findNonDirectoryAncestor(
        store,
        filePbCid,
        "a/b.txt",
      );
      expect(pbRootBlock?.ancestorPath).toBe("");
      expect(pbRootBlock?.cid.equals(filePbCid)).toBe(true);

      // Missing intermediate directory is not a non-directory conflict
      expect(
        await findNonDirectoryAncestor(store, root.cid, "missing/deep/a.txt"),
      ).toBeUndefined();

      // Direct raw and dag-pb file ancestors
      const directRaw = await findNonDirectoryAncestor(
        store,
        root.cid,
        "file.txt/child.txt",
      );
      expect(directRaw?.ancestorPath).toBe("file.txt");
      expect(directRaw?.cid.equals(rawCid)).toBe(true);

      const directPb = await findNonDirectoryAncestor(
        store,
        root.cid,
        "pbfile.txt/child.txt",
      );
      expect(directPb?.ancestorPath).toBe("pbfile.txt");
      expect(directPb?.cid.equals(filePbCid)).toBe(true);

      // Existing directory chain allows new children, while nested file blocks further descent
      expect(
        await findNonDirectoryAncestor(store, root.cid, "docs/new-sub/a.txt"),
      ).toBeUndefined();

      const nestedFile = await findNonDirectoryAncestor(
        store,
        root.cid,
        "docs/leaf.txt/child.txt",
      );
      expect(nestedFile?.ancestorPath).toBe("docs/leaf.txt");
      expect(nestedFile?.cid.equals(rawCid)).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("extracts Artifact and App JSON CID references, deduplicates, rejects invalid CIDs, and ignores non-bundle or malformed metadata", async () => {
    const store = await createTempStore();
    try {
      const encoder = new TextEncoder();
      const putDir = async (
        entries: Array<[string, CID, number]>,
      ): Promise<{ cid: CID; node: dagPb.PBNode }> => {
        const dir = await encodeUnixfsDirectory(
          entries.map(([Name, Hash, Tsize]) => ({ Name, Hash, Tsize })),
        );
        await store.put(dir.cid, dir.bytes);
        return { cid: dir.cid, node: dagPb.decode(dir.bytes) };
      };
      const putBytes = async (bytes: Uint8Array): Promise<CID> => {
        const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
        await store.put(cid, bytes);
        return cid;
      };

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

      const valCid = await putRaw(store, "artifact-value");
      const prevCid = await putRaw(store, "artifact-prev");
      const sourceCid = await putRaw(store, "app-source");

      // 1. Artifact bundle with value + previous (and AbortSignal forwarding)
      const artFullCid = CID.parse(
        await createJsonBundle(store, artifactType, {
          value: valCid.toString(),
          previous: prevCid.toString(),
          timestamp: "2026-12-17T00:00:00.000Z",
        }),
      );
      const artFullNode = dagPb.decode(
        await store.block.get(artFullCid.toString()),
      );
      const ac = new AbortController();
      const artFullRefs = await extractBundleReferencedCids(
        store,
        artFullCid,
        artFullNode,
        ac.signal,
      );
      expect(artFullRefs.map((c) => c.toString())).toEqual([
        valCid.toString(),
        prevCid.toString(),
      ]);

      // 2. Artifact bundle deduplicates identical value & previous CIDs and handles absent/non-string fields
      const artDupCid = CID.parse(
        await createJsonBundle(store, artifactType, {
          value: valCid.toString(),
          previous: valCid.toString(),
        }),
      );
      const artDupRefs = await extractBundleReferencedCids(
        store,
        artDupCid,
        dagPb.decode(await store.block.get(artDupCid.toString())),
      );
      expect(artDupRefs.map((c) => c.toString())).toEqual([valCid.toString()]);

      const artNoStrCid = CID.parse(
        await createJsonBundle(store, artifactType, {
          value: 123,
          previous: null,
        }),
      );
      expect(
        await extractBundleReferencedCids(
          store,
          artNoStrCid,
          dagPb.decode(await store.block.get(artNoStrCid.toString())),
        ),
      ).toEqual([]);

      // 3. Artifact bundle with invalid CID string throws HubError 400
      const artBadCid = CID.parse(
        await createJsonBundle(store, artifactType, {
          value: "not-a-valid-cid",
        }),
      );
      await expect(
        extractBundleReferencedCids(
          store,
          artBadCid,
          dagPb.decode(await store.block.get(artBadCid.toString())),
        ),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });

      // 4. App bundle with source.cid, missing/invalid source object, and invalid CID
      const appValidCid = CID.parse(
        await createJsonBundle(store, appBundleType, {
          name: "demo",
          version: "1.0.0",
          entry: "index.js",
          source: { cid: sourceCid.toString() },
        }),
      );
      const appValidRefs = await extractBundleReferencedCids(
        store,
        appValidCid,
        dagPb.decode(await store.block.get(appValidCid.toString())),
      );
      expect(appValidRefs.map((c) => c.toString())).toEqual([
        sourceCid.toString(),
      ]);

      const appNoSourceCid = CID.parse(
        await createJsonBundle(store, appBundleType, {
          name: "demo",
          version: "1.0.0",
          entry: "index.js",
          source: ["not-an-object"],
        }),
      );
      expect(
        await extractBundleReferencedCids(
          store,
          appNoSourceCid,
          dagPb.decode(await store.block.get(appNoSourceCid.toString())),
        ),
      ).toEqual([]);

      const appBadCid = CID.parse(
        await createJsonBundle(store, appBundleType, {
          name: "demo",
          version: "1.0.0",
          entry: "index.js",
          source: { cid: "bad-cid-value" },
        }),
      );
      await expect(
        extractBundleReferencedCids(
          store,
          appBadCid,
          dagPb.decode(await store.block.get(appBadCid.toString())),
        ),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });

      // 5. Unrelated schema & non-object entry JSON return []
      const plainCid = CID.parse(
        await createJsonBundle(
          store,
          { contentType: "application/json" },
          { value: valCid.toString() },
        ),
      );
      expect(
        await extractBundleReferencedCids(
          store,
          plainCid,
          dagPb.decode(await store.block.get(plainCid.toString())),
        ),
      ).toEqual([]);

      const arrayEntryCid = CID.parse(
        await createJsonBundle(store, artifactType, [valCid.toString()]),
      );
      expect(
        await extractBundleReferencedCids(
          store,
          arrayEntryCid,
          dagPb.decode(await store.block.get(arrayEntryCid.toString())),
        ),
      ).toEqual([]);

      // 6. Non-directory / missing Data / corrupt UnixFS Data / plain dir without manifest
      const emptyDir = await encodeUnixfsDirectory([]);
      await store.put(emptyDir.cid, emptyDir.bytes);
      expect(
        await extractBundleReferencedCids(store, emptyDir.cid, { Links: [] }),
      ).toEqual([]);
      expect(
        await extractBundleReferencedCids(store, emptyDir.cid, {
          Data: new Uint8Array([0xff, 0xff]),
          Links: [],
        }),
      ).toEqual([]);
      expect(
        await extractBundleReferencedCids(store, emptyDir.cid, {
          Data: new UnixFS({
            type: "file",
            data: new Uint8Array([1]),
          }).marshal(),
          Links: [],
        }),
      ).toEqual([]);
      expect(
        await extractBundleReferencedCids(
          store,
          emptyDir.cid,
          dagPb.decode(emptyDir.bytes),
        ),
      ).toEqual([]);

      // 7. Malformed bundle directories: directory as .bundle.yaml, oversized .bundle.yaml,
      // missing type file, invalid type YAML, missing entry file, invalid entry JSON
      const dirAsManifest = await putDir([
        [".bundle.yaml", emptyDir.cid, emptyDir.tsize],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          dirAsManifest.cid,
          dirAsManifest.node,
        ),
      ).toEqual([]);

      const hugeBytes = new Uint8Array(256 * 1024 + 64);
      const hugeCid = await putBytes(hugeBytes);
      const hugeManifest = await putDir([
        [".bundle.yaml", hugeCid, hugeBytes.byteLength],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          hugeManifest.cid,
          hugeManifest.node,
        ),
      ).toEqual([]);

      const validManifestBytes = encoder.encode(
        `${JSON.stringify({
          title: "X",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        })}\n`,
      );
      const validManifestCid = await putBytes(validManifestBytes);

      const missingTypeDir = await putDir([
        [".bundle.yaml", validManifestCid, validManifestBytes.byteLength],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          missingTypeDir.cid,
          missingTypeDir.node,
        ),
      ).toEqual([]);

      const badTypeBytes = encoder.encode("not: [valid: type\n");
      const badTypeCid = await putBytes(badTypeBytes);
      const badTypeDir = await putDir([
        [".bundle.yaml", validManifestCid, validManifestBytes.byteLength],
        [".bundle-type.yaml", badTypeCid, badTypeBytes.byteLength],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          badTypeDir.cid,
          badTypeDir.node,
        ),
      ).toEqual([]);

      const artTypeBytes = encoder.encode(`${JSON.stringify(artifactType)}\n`);
      const artTypeCid = await putBytes(artTypeBytes);

      const missingEntryDir = await putDir([
        [".bundle.yaml", validManifestCid, validManifestBytes.byteLength],
        [".bundle-type.yaml", artTypeCid, artTypeBytes.byteLength],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          missingEntryDir.cid,
          missingEntryDir.node,
        ),
      ).toEqual([]);

      const badJsonBytes = encoder.encode("{not-json");
      const badJsonCid = await putBytes(badJsonBytes);
      const badEntryDir = await putDir([
        [".bundle.yaml", validManifestCid, validManifestBytes.byteLength],
        [".bundle-type.yaml", artTypeCid, artTypeBytes.byteLength],
        ["entry.json", badJsonCid, badJsonBytes.byteLength],
      ]);
      expect(
        await extractBundleReferencedCids(
          store,
          badEntryDir.cid,
          badEntryDir.node,
        ),
      ).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
