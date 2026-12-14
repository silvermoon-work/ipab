import { describe, expect, it, vi } from "vitest";
import type { DirEntry, VfsNode } from "@ipab/app-sdk";
import {
  createHostStorage,
  readOpenFile,
  type OpenHostContext,
} from "../src/host.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const type = { contentType: "application/json" };

function createVfsTree(
  files: Readonly<Record<string, string>>,
): (target: string, path?: string) => Promise<VfsNode> {
  const dirs = new Map<string, DirEntry[]>();
  const seenDirs = new Set<string>([""]);

  function ensureDir(dir: string): void {
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    const slash = dir.lastIndexOf("/");
    const parent = slash === -1 ? "" : dir.slice(0, slash);
    const name = slash === -1 ? dir : dir.slice(slash + 1);
    ensureDir(parent);
    const entries = dirs.get(parent) ?? [];
    entries.push({ name, type: "directory", cid });
    dirs.set(parent, entries);
  }

  for (const filePath of Object.keys(files)) {
    const slash = filePath.lastIndexOf("/");
    const parent = slash === -1 ? "" : filePath.slice(0, slash);
    const name = slash === -1 ? filePath : filePath.slice(slash + 1);
    ensureDir(parent);
    const entries = dirs.get(parent) ?? [];
    entries.push({
      name,
      type: "file",
      cid,
      size: Buffer.byteLength(files[filePath]!),
    });
    dirs.set(parent, entries);
  }

  return (_target: string, path?: string) => {
    const normalized = path ?? "";
    const text = files[normalized];
    if (text !== undefined) {
      const content = new TextEncoder().encode(text);
      return Promise.resolve({
        type: "file",
        cid,
        size: content.byteLength,
        content: ReadableStream.from([content]),
      });
    }
    if (seenDirs.has(normalized)) {
      return Promise.resolve({
        type: "directory",
        cid,
        entries: dirs.get(normalized) ?? [],
      });
    }
    return Promise.reject(new Error(`Missing path: ${normalized}`));
  };
}

function fixture(
  files: Readonly<Record<string, string>> = {
    ".bundle.yaml": "title: Test\nentry: entry.json\ntype: type.json\n",
    "type.json": JSON.stringify(type),
    "entry.json": "{}",
    "nested/deep/data.txt": "hello",
    "assets/icon.txt": "icon",
  },
) {
  const get = vi.fn(createVfsTree(files));
  const deriveBundle = vi.fn(() => Promise.resolve(cid));
  const submitBundleResult = vi.fn(async () => {});
  const context: OpenHostContext = {
    abiVersion: 1,
    appCid: cid,
    capabilities: new Set(["channels", "open-session"]),
    get,
    put: vi.fn(() => Promise.resolve(cid)),
    openChannel: vi.fn(() => Promise.reject(new Error("unused"))),
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession: vi.fn(async () => {}),
    deriveBundle,
    submitBundleResult,
  };
  return {
    context,
    get,
    deriveBundle,
    submitBundleResult,
    storage: createHostStorage(context),
  };
}

describe("narrow Layer 0 host storage", { tags: ["mock"] }, () => {
  it("traverses nested directories via context.get, reads files lazily, and uses retained derivation/submission", async () => {
    const { get, deriveBundle, submitBundleResult, storage } = fixture();
    const bundle = await storage.open(cid, {});
    expect(bundle.type).toEqual(type);
    expect(bundle.files).toEqual([
      ".bundle.yaml",
      "assets/icon.txt",
      "entry.json",
      "nested/deep/data.txt",
      "type.json",
    ]);
    // entry.json was NOT read during open()
    expect(get).not.toHaveBeenCalledWith(cid, "entry.json", undefined);
    expect(await readOpenFile(await bundle.readFile("entry.json"), 2)).toEqual(
      new TextEncoder().encode("{}"),
    );
    await expect(bundle.readFile("nested")).rejects.toThrow("expected a file");
    const files = { "entry.json": Buffer.from('{"ok":true}') };
    await storage.save({ baseCid: cid, files });
    expect(deriveBundle).toHaveBeenCalledWith(cid, files, {});
    const controller = new AbortController();
    await storage.save({ baseCid: cid, files, signal: controller.signal });
    expect(deriveBundle).toHaveBeenLastCalledWith(cid, files, {
      signal: controller.signal,
    });
    await storage.save({
      baseCid: cid,
      files,
      previewPath: ".bundle-preview.yaml",
    });
    expect(deriveBundle).toHaveBeenLastCalledWith(cid, files, {
      previewPath: ".bundle-preview.yaml",
    });
    await storage.save({
      baseCid: cid,
      files,
      signal: controller.signal,
      previewPath: "meta/card.yaml",
    });
    expect(deriveBundle).toHaveBeenLastCalledWith(cid, files, {
      signal: controller.signal,
      previewPath: "meta/card.yaml",
    });
    await storage.submit(cid, {});
    expect(submitBundleResult).toHaveBeenCalledWith(cid, {});
  });

  it("forwards optional target and draft host extension methods when present", async () => {
    const getOpenTarget = vi.fn(() =>
      Promise.resolve({
        uri: "ipab://local/notes/a.note",
        writable: true,
        baseCid: cid,
      }),
    );
    const saveOpenTarget = vi.fn(() =>
      Promise.resolve({
        status: "saved" as const,
        uri: "ipab://local/notes/a.note",
        cid,
        previousCid: cid,
      }),
    );
    const saveOpenDraft = vi.fn(() =>
      Promise.resolve({
        status: "saved" as const,
        draftPath: "ipab://local/.ipab/drafts/swarms/local/notes/a.note",
      }),
    );
    const getOpenDraft = vi.fn(() =>
      Promise.resolve({
        baseCid: cid,
        draftCid: cid,
        remoteCid: cid,
        updatedAt: "2026-12-13T00:00:00.000Z",
      }),
    );
    const clearOpenDraft = vi.fn(async () => {});

    const { context } = fixture();
    const extended: OpenHostContext = {
      ...context,
      getOpenTarget,
      saveOpenTarget,
      saveOpenDraft,
      getOpenDraft,
      clearOpenDraft,
    };
    const storage = createHostStorage(extended);

    expect(await storage.getOpenTarget?.()).toMatchObject({
      uri: "ipab://local/notes/a.note",
      writable: true,
    });
    expect(
      await storage.saveOpenTarget?.({ cid, expectCid: cid }),
    ).toMatchObject({ status: "saved" });
    expect(
      await storage.saveOpenDraft?.({
        baseCid: cid,
        draftCid: cid,
        revision: 2,
      }),
    ).toEqual({
      status: "saved",
      draftPath: "ipab://local/.ipab/drafts/swarms/local/notes/a.note",
    });
    expect(await storage.getOpenDraft?.()).toMatchObject({ draftCid: cid });
    await storage.clearOpenDraft?.();
    expect(clearOpenDraft).toHaveBeenCalledTimes(1);
  });

  it("rejects non-CID targets and non-directory bundle roots", async () => {
    const { get, storage } = fixture();
    await expect(storage.open("name", {})).rejects.toThrow("exact");
    await expect(storage.open("", {})).rejects.toThrow("exact");

    get.mockResolvedValueOnce({
      type: "file",
      cid,
      content: ReadableStream.from([]),
    });
    await expect(storage.open(cid, {})).rejects.toThrow("must be a directory");
  });

  it("enforces directory traversal depth limit", async () => {
    const context: OpenHostContext = {
      abiVersion: 1,
      appCid: cid,
      capabilities: new Set(["channels", "open-session"]),
      get: vi.fn(() =>
        Promise.resolve({
          type: "directory" as const,
          cid,
          entries: [{ name: "sub", type: "directory" as const, cid }],
        }),
      ),
      put: vi.fn(() => Promise.resolve(cid)),
      openChannel: vi.fn(() => Promise.reject(new Error("unused"))),
      beginOpenSession: vi.fn(async () => {}),
      cancelOpenSession: vi.fn(async () => {}),
      deriveBundle: vi.fn(() => Promise.resolve(cid)),
      submitBundleResult: vi.fn(async () => {}),
    };
    const storage = createHostStorage(context);
    await expect(storage.open(cid, {})).rejects.toThrow("depth exceeds limit");
  });

  it("enforces directory traversal entry count limit", async () => {
    const manyEntries: DirEntry[] = Array.from({ length: 10_001 }, (_, i) => ({
      name: `file-${String(i)}.txt`,
      type: "file" as const,
      cid,
    }));
    const context: OpenHostContext = {
      abiVersion: 1,
      appCid: cid,
      capabilities: new Set(["channels", "open-session"]),
      get: vi.fn(() =>
        Promise.resolve({
          type: "directory" as const,
          cid,
          entries: manyEntries,
        }),
      ),
      put: vi.fn(() => Promise.resolve(cid)),
      openChannel: vi.fn(() => Promise.reject(new Error("unused"))),
      beginOpenSession: vi.fn(async () => {}),
      cancelOpenSession: vi.fn(async () => {}),
      deriveBundle: vi.fn(() => Promise.resolve(cid)),
      submitBundleResult: vi.fn(async () => {}),
    };
    const storage = createHostStorage(context);
    await expect(storage.open(cid, {})).rejects.toThrow(
      "exceeds limit of 10000 entries",
    );
  });
});

describe("bounded stream reads", { tags: ["unit"] }, () => {
  it("validates limits, cancels oversized streams and observes already-aborted signals", async () => {
    await expect(readOpenFile(ReadableStream.from([]), -1)).rejects.toThrow(
      "maxBytes",
    );
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
      },
      cancel,
    });
    await expect(readOpenFile(stream, 2)).rejects.toThrow("exceeded");
    expect(cancel).toHaveBeenCalled();
    await expect(
      readOpenFile(ReadableStream.from([]), 2, AbortSignal.abort()),
    ).rejects.toThrow();
  });

  it("cancels a pending read when its signal aborts", async () => {
    const controller = new AbortController();
    const cancelled = vi.fn();
    const pending = readOpenFile(
      new ReadableStream<Uint8Array>({ cancel: cancelled }),
      10,
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(cancelled).toHaveBeenCalled();
  });
});
