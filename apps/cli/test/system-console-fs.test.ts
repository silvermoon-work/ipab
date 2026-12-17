import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { encodeSchema } from "@ipab/bundle";
import { encodeUnixfsDirectory } from "@ipab/hub-protocol/unixfs";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { BundleCardPreviewCache } from "../src/daemon-preview-assets.js";
import { State } from "../src/state.js";
import { artifactType, jsonBundle } from "../src/swarm.js";
import {
  inspectConsoleFsEntry,
  listLegacyConsoleFs,
  listV7ConsoleFs,
  searchLegacyConsoleFs,
  searchV7ConsoleFs,
  statLegacyConsoleFs,
  statV7ConsoleFs,
} from "../src/system-console-fs.js";
import type { ConsoleFsSource } from "../src/system-console.js";

const SOURCE: ConsoleFsSource = "cache";
const VERIFIED_AT = "2026-12-14T00:00:00.000Z";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function putRaw(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const digest = await sha256.digest(bytes);
  const cid = CID.createV1(raw.code, digest);
  await store.put(cid, bytes);
  return cid;
}

async function putDir(
  store: IpfsStore,
  entries: Record<string, { cid: CID; size: number }>,
): Promise<CID> {
  const encoded = await encodeUnixfsDirectory(
    Object.entries(entries).map(([name, info]) => ({
      Name: name,
      Hash: info.cid,
      Tsize: info.size,
    })),
  );
  await store.put(encoded.cid, encoded.bytes);
  return encoded.cid;
}

async function createEnv(): Promise<{
  dir: string;
  store: IpfsStore;
  state: State;
}> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ipab-console-fs-")));
  cleanupDirs.push(dir);
  const store = new IpfsStore({ dataDir: join(dir, "store") });
  const state = new State(join(dir, "state"));
  return { dir, store, state };
}

async function createValidBundle(
  store: IpfsStore,
  title = "Sample Bundle",
): Promise<CID> {
  const schema = await encodeSchema({
    contentType: "application/json",
  });
  await store.put(schema.cid.toV1(), schema.bytes);
  const typeCid = await putRaw(store, "contentType: application/json\n");
  const entryCid = await putRaw(store, '{"ok":true}\n');
  const manifestCid = await putRaw(
    store,
    [
      `title: ${JSON.stringify(title)}`,
      'description: "Sample description"',
      "type: .bundle-type.yaml",
      "entry: data.json",
    ].join("\n"),
  );
  return putDir(store, {
    ".bundle.yaml": { cid: manifestCid, size: 120 },
    ".bundle-type.yaml": { cid: typeCid, size: 32 },
    "data.json": { cid: entryCid, size: 12 },
  });
}

describe("system-console-fs", { tags: ["unit"] }, () => {
  it("shows current Artifact content across list, stat and search without changing identity", async () => {
    const { store, state } = await createEnv();
    try {
      const oldContent = await createValidBundle(store, "Old report");
      const previous = await jsonBundle(store, artifactType, {
        value: oldContent.toString(),
        timestamp: VERIFIED_AT,
      });
      const previewContext = { previewCache: new BundleCardPreviewCache() };
      for (const title of ["Current report", "Updated report", "   "]) {
        const content = await createValidBundle(
          store,
          title.trim() || "Untitled report",
        );
        if (!title.trim()) {
          // Valid manifests require titles; exercise missing display metadata at the cache boundary.
          const preview = await previewContext.previewCache.getOrRead(content, {
            resolveCid: (cid) => store.block.get(cid.toString()),
          });
          previewContext.previewCache.set({ ...preview, title });
        }
        const artifact = await jsonBundle(store, artifactType, {
          value: content.toString(),
          previous,
          timestamp: VERIFIED_AT,
        });
        const root = await putDir(store, {
          report: { cid: CID.parse(artifact), size: 200 },
        });
        const params = {
          store,
          fsRootCid: root,
          skipRootFiles: new Set<string>(),
          source: SOURCE,
          previewContext,
        };
        const list = await listV7ConsoleFs({
          ...params,
          path: "",
          limit: 10,
        });
        const stat = await statV7ConsoleFs({ ...params, path: "report" });
        const search = await searchV7ConsoleFs({
          ...params,
          state,
          indexKey: "artifact-titles",
          q: "report",
          kind: "bundle",
          limit: 10,
          offset: 0,
        });
        for (const entry of [
          list.entries[0],
          stat.entry,
          search.matches.find((match) => match.path === "report"),
        ]) {
          expect(entry).toMatchObject({
            name: "report",
            path: "report",
            cid: artifact,
            contentLink: `ipfs://${artifact}`,
            title: title.trim() || "report",
            description: "Sample description",
            available: true,
            cardPreview: { title: title.trim() || "report" },
          });
        }
      }
    } finally {
      state.close();
      await store.close();
    }
  });

  it("marks unreadable current Artifact content unavailable instead of using previous metadata", async () => {
    const { store, state } = await createEnv();
    try {
      const previous = await jsonBundle(store, artifactType, {
        value: (await createValidBundle(store, "Old report")).toString(),
        timestamp: VERIFIED_AT,
      });
      const missing = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("unavailable content")),
      );
      const artifact = await jsonBundle(store, artifactType, {
        value: missing.toString(),
        previous,
        timestamp: VERIFIED_AT,
      });
      const root = await putDir(store, {
        report: { cid: CID.parse(artifact), size: 200 },
      });
      const params = {
        store,
        fsRootCid: root,
        skipRootFiles: new Set<string>(),
        source: SOURCE,
      };
      const list = await listV7ConsoleFs({ ...params, path: "", limit: 10 });
      const stat = await statV7ConsoleFs({ ...params, path: "report" });
      const search = await searchV7ConsoleFs({
        ...params,
        state,
        indexKey: "unavailable-artifact",
        q: "report",
        kind: "bundle",
        limit: 10,
        offset: 0,
      });
      for (const entry of [
        list.entries[0],
        stat.entry,
        search.matches.find((match) => match.path === "report"),
      ]) {
        expect(entry).toMatchObject({
          cid: artifact,
          available: false,
          title: null,
          cardPreview: null,
        });
        expect(entry?.unavailableReason).toBeTruthy();
      }
    } finally {
      state.close();
      await store.close();
    }
  });

  it("inspects missing blocks, plain files, directories, valid bundles, and broken bundles", async () => {
    const { store, state } = await createEnv();
    try {
      const missingDigest = await sha256.digest(
        new TextEncoder().encode("missing-block"),
      );
      const missingCid = CID.createV1(raw.code, missingDigest);

      const unknownEntry = await inspectConsoleFsEntry(
        store,
        "missing.bin",
        "missing.bin",
        missingCid,
      );
      expect(unknownEntry).toMatchObject({
        name: "missing.bin",
        path: "missing.bin",
        kind: "unknown",
        available: false,
      });

      const fileCid = await putRaw(store, "hello");
      const fileEntry = await inspectConsoleFsEntry(
        store,
        "hello.txt",
        "docs/hello.txt",
        fileCid,
      );
      expect(fileEntry).toMatchObject({
        kind: "file",
        size: 5,
        available: true,
      });

      const dirCid = await putDir(store, {
        "hello.txt": { cid: fileCid, size: 5 },
      });
      const dirEntry = await inspectConsoleFsEntry(
        store,
        "docs",
        "docs",
        dirCid,
      );
      expect(dirEntry).toMatchObject({
        kind: "dir",
        entryCount: 1,
        available: true,
      });

      const validBundleCid = await createValidBundle(store);
      const bundleEntry = await inspectConsoleFsEntry(
        store,
        "sample",
        "sample",
        validBundleCid,
        new AbortController().signal,
      );
      expect(bundleEntry).toMatchObject({
        kind: "bundle",
        title: "Sample Bundle",
        description: "Sample description",
        available: true,
      });
      expect(bundleEntry.schemaCid).toBeTruthy();

      const brokenBundleCid = await putDir(store, {
        ".bundle.yaml": { cid: missingCid, size: 10 },
      });
      const brokenEntry = await inspectConsoleFsEntry(
        store,
        "broken",
        "broken",
        brokenBundleCid,
      );
      expect(brokenEntry).toMatchObject({
        kind: "bundle",
        available: false,
      });

      const rootWithMissingSubdir = await putDir(store, {
        ghost: { cid: missingCid, size: 10 },
      });
      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootWithMissingSubdir,
          path: "ghost",
          limit: 10,
          skipRootFiles: new Set(),
          source: SOURCE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });

      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootWithMissingSubdir,
          path: "",
          limit: 10,
          cursor: Buffer.from(JSON.stringify({ offset: -1 }), "utf8").toString(
            "base64url",
          ),
          skipRootFiles: new Set(),
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });
    } finally {
      state.close();
      await store.close();
    }
  });

  it("lists, paginates, stats, and searches V7 UnixFS trees including bundle internals and errors", async () => {
    const { store, state } = await createEnv();
    try {
      const fileA = await putRaw(store, "alpha");
      const fileB = await putRaw(store, "beta");
      const hiddenMeta = await putRaw(store, "meta");
      const bundleCid = await createValidBundle(store);
      const subDir = await putDir(store, {
        "beta.txt": { cid: fileB, size: 4 },
      });
      const rootCid = await putDir(store, {
        ".swarm.yaml": { cid: hiddenMeta, size: 4 },
        "alpha.txt": { cid: fileA, size: 5 },
        docs: { cid: subDir, size: 50 },
        sample: { cid: bundleCid, size: 200 },
      });
      const skipRootFiles = new Set([".swarm.yaml"]);

      // Root listing with pagination & sorting (dirs/bundles before files).
      const page1 = await listV7ConsoleFs({
        store,
        fsRootCid: rootCid,
        path: "",
        limit: 2,
        skipRootFiles,
        source: SOURCE,
      });
      expect(page1.total).toBe(3);
      expect(page1.truncated).toBe(true);
      expect(page1.nextCursor).toBeTruthy();
      expect(page1.parentPath).toBeNull();
      expect(page1.entries.map((entry) => entry.name)).toEqual([
        "docs",
        "sample",
      ]);

      const page2 = await listV7ConsoleFs({
        store,
        fsRootCid: rootCid,
        path: "",
        limit: 2,
        cursor: page1.nextCursor!,
        skipRootFiles,
        source: SOURCE,
      });
      expect(page2.truncated).toBe(false);
      expect(page2.nextCursor).toBeNull();
      expect(page2.entries.map((entry) => entry.name)).toEqual(["alpha.txt"]);

      // Malformed cursor rejects with CONSOLE_INVALID_ARGUMENT.
      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootCid,
          path: "",
          limit: 10,
          cursor: "not-valid-base64-json!!!",
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      // Listing inside a bundle sets isInsideBundle and exposes all internal files.
      const insideBundle = await listV7ConsoleFs({
        store,
        fsRootCid: rootCid,
        path: "sample",
        limit: 10,
        skipRootFiles,
        source: SOURCE,
      });
      expect(insideBundle.isInsideBundle).toBe(true);
      expect(insideBundle.parentPath).toBe("");
      expect(insideBundle.entries.map((entry) => entry.name)).toEqual([
        ".bundle-type.yaml",
        ".bundle.yaml",
        "data.json",
      ]);

      // Error branches on listV7ConsoleFs.
      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootCid,
          path: "missing",
          limit: 10,
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootCid,
          path: "alpha.txt",
          limit: 10,
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: rootCid,
          path: "alpha.txt/child",
          limit: 10,
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: fileA,
          path: "",
          limit: 10,
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });

      const missingDigest = await sha256.digest(
        new TextEncoder().encode("absent-root"),
      );
      const missingCid = CID.createV1(dagPb.code, missingDigest);
      await expect(
        listV7ConsoleFs({
          store,
          fsRootCid: missingCid,
          path: "",
          limit: 10,
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });

      // Root & nested statV7ConsoleFs.
      const rootStat = await statV7ConsoleFs({
        store,
        fsRootCid: rootCid,
        path: "",
        skipRootFiles,
        source: SOURCE,
      });
      expect(rootStat.entry).toMatchObject({
        kind: "dir",
        entryCount: 3,
        available: true,
      });

      const missingRootStat = await statV7ConsoleFs({
        store,
        fsRootCid: missingCid,
        path: "",
        skipRootFiles,
        source: SOURCE,
      });
      expect(missingRootStat.entry.available).toBe(false);

      const nestedStat = await statV7ConsoleFs({
        store,
        fsRootCid: rootCid,
        path: "docs/beta.txt",
        skipRootFiles,
        source: SOURCE,
      });
      expect(nestedStat.entry).toMatchObject({
        name: "beta.txt",
        path: "docs/beta.txt",
        kind: "file",
        size: 4,
      });

      await expect(
        statV7ConsoleFs({
          store,
          fsRootCid: rootCid,
          path: "docs/nope.txt",
          skipRootFiles,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      // searchV7ConsoleFs.
      const searchResult = await searchV7ConsoleFs({
        state,
        store,
        indexKey: "test:local",
        fsRootCid: rootCid,
        skipRootFiles,
        q: "sample",
        kind: "all",
        limit: 10,
        offset: 0,
      });
      expect(searchResult.total).toBeGreaterThanOrEqual(1);
      expect(searchResult.matches[0]).toMatchObject({
        path: "sample",
        kind: "bundle",
        title: "Sample Bundle",
      });

      await expect(
        searchV7ConsoleFs({
          state,
          store,
          indexKey: "test:missing",
          fsRootCid: missingCid,
          skipRootFiles,
          q: "sample",
          kind: "all",
          limit: 10,
          offset: 0,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_UNAVAILABLE" });
    } finally {
      state.close();
      await store.close();
    }
  });

  it("lists, stats, and searches legacy flat-name namespaces including virtual dirs and pagination", async () => {
    const { store, state } = await createEnv();
    try {
      const fileA = await putRaw(store, "one");
      const fileB = await putRaw(store, "two");
      const bundleCid = await createValidBundle(store);
      const names: Record<string, CID> = {
        "notes/a.txt": fileA,
        "notes/sub/b.txt": fileB,
        "apps/sample": bundleCid,
        "readme.md": fileA,
      };

      const rootList = await listLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "",
        limit: 2,
        source: SOURCE,
      });
      expect(rootList.total).toBe(3);
      expect(rootList.truncated).toBe(true);
      expect(rootList.entries.map((entry) => entry.name)).toEqual([
        "apps",
        "notes",
      ]);

      const rootListPage2 = await listLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "",
        limit: 2,
        cursor: rootList.nextCursor!,
        source: SOURCE,
      });
      expect(rootListPage2.truncated).toBe(false);
      expect(rootListPage2.entries.map((entry) => entry.name)).toEqual([
        "readme.md",
      ]);

      const notesList = await listLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "notes",
        limit: 10,
        source: SOURCE,
      });
      expect(notesList.cid).toBeNull();
      expect(notesList.parentPath).toBe("");
      expect(notesList.entries.map((entry) => entry.name)).toEqual([
        "sub",
        "a.txt",
      ]);

      await expect(
        listLegacyConsoleFs({
          store,
          rootCid: "bafy-legacy-root",
          names,
          path: "readme.md",
          limit: 10,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "CONSOLE_INVALID_ARGUMENT" });

      await expect(
        listLegacyConsoleFs({
          store,
          rootCid: "bafy-legacy-root",
          names,
          path: "does/not/exist",
          limit: 10,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      const rootStat = await statLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "",
        source: SOURCE,
      });
      expect(rootStat.entry).toMatchObject({
        kind: "dir",
        cid: "bafy-legacy-root",
        entryCount: 4,
      });

      const emptyRootStat = await statLegacyConsoleFs({
        store,
        rootCid: "",
        names,
        path: "",
        source: SOURCE,
      });
      expect(emptyRootStat.entry.contentLink).toBeNull();

      const leafStat = await statLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "apps/sample",
        source: SOURCE,
      });
      expect(leafStat.entry).toMatchObject({
        name: "sample",
        kind: "bundle",
        title: "Sample Bundle",
      });

      const virtualDirStat = await statLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names,
        path: "notes",
        source: SOURCE,
      });
      expect(virtualDirStat.entry).toMatchObject({
        name: "notes",
        kind: "dir",
        cid: null,
        entryCount: 2,
      });

      await expect(
        statLegacyConsoleFs({
          store,
          rootCid: "bafy-legacy-root",
          names,
          path: "unknown",
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      const searchAll = await searchLegacyConsoleFs({
        store,
        names,
        verifiedAt: VERIFIED_AT,
        q: "txt",
        kind: "all",
        limit: 1,
        offset: 0,
      });
      expect(searchAll.total).toBe(2);
      expect(searchAll.hasMore).toBe(true);
      expect(searchAll.nextOffset).toBe(1);

      const searchBundles = await searchLegacyConsoleFs({
        store,
        names,
        verifiedAt: VERIFIED_AT,
        q: "a",
        kind: "bundle",
        limit: 10,
        offset: 0,
      });
      expect(searchBundles.matches.map((match) => match.path)).toEqual([
        "apps/sample",
      ]);
      expect(searchBundles.hasMore).toBe(false);
      expect(searchBundles.nextOffset).toBeNull();

      // Overlapping direct leaf + child prefix, unsorted names, explicit AbortSignal, and missing-block stat error
      const ctrl = new AbortController();
      const leafCid = Object.values(names)[0]!;
      const overlapNames: Record<string, CID> = {
        "z/leaf": leafCid,
        "a/leaf": leafCid,
        overlap: leafCid,
        "overlap/child": leafCid,
      };
      const overlapList = await listLegacyConsoleFs({
        store,
        rootCid: "bafy-legacy-root",
        names: overlapNames,
        path: "",
        limit: 10,
        source: SOURCE,
        signal: ctrl.signal,
      });
      expect(overlapList.entries.map((e) => e.name)).toEqual([
        "a",
        "z",
        "overlap",
      ]);
      const v7MissingRoot = CID.parse(
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      );
      await expect(
        statV7ConsoleFs({
          store,
          fsRootCid: v7MissingRoot,
          path: "missing/file",
          skipRootFiles: new Set(),
          source: SOURCE,
          signal: ctrl.signal,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
    } finally {
      state.close();
      await store.close();
    }
  });
});
