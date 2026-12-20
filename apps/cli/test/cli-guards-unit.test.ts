import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { openBundle } from "@ipab/bundle";
import { memoryTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import { buildChain } from "../src/app-prebuild.js";
import {
  createContext,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import { daemonEndpoint, openLoopbackUrl, serveDaemon } from "../src/daemon.js";
import { ContextServer } from "../src/ipc.js";
import { ExecutionLogs, logFiles, removeLogs } from "../src/logs.js";
import { appTemplate, renderTemplate } from "../src/app-templates.js";
import { builtinTemplateSchema } from "../src/template-definition.js";
import {
  CHUNK_BYTES,
  EMPTY_UNIXFS_DIRECTORY_CID,
  MAX_PATHS,
  OutputSpace,
  deriveBundle,
  visibleOutputCid,
} from "../src/space.js";
import { Ownership } from "../src/history.js";
import { State } from "../src/state.js";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/host-error.js";
import { message as formatErrorMessage } from "../src/errors.js";
import { parse, runCli } from "../src/cli.js";
import { jsonBundle } from "../src/swarm.js";
import { exportFsTarget } from "../src/fs-export.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import {
  applyUnixfsMutations,
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  walkUnixfsNames,
} from "../src/unixfs-tree.js";

describe("ExecutionLogs edge cases", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "logs-unit-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it("rejects invalid log ids, non-directory log roots, and non-file log entries", async () => {
    await expect(removeLogs(work, "valid-id")).resolves.toBeUndefined();
    expect(await logFiles(work, "valid-id")).toEqual({
      stdout: null,
      stderr: null,
    });

    // logs root is a file, not a directory
    const badRoot = join(work, "bad-root");
    await mkdir(badRoot);
    await writeFile(join(badRoot, "logs"), "not-a-dir");
    await expect(logFiles(badRoot, "valid")).rejects.toThrow(
      "Invalid execution log directory.",
    );

    // invalid log identity
    const goodRoot = join(work, "good-root");
    await mkdir(join(goodRoot, "logs"), { recursive: true });
    await expect(logFiles(goodRoot, "../escape")).rejects.toThrow(
      "Invalid execution log identity.",
    );

    // stdout.log is a directory
    const badEntry = join(goodRoot, "logs", "bad-entry");
    await mkdir(join(badEntry, "stdout.log"), { recursive: true });
    await expect(logFiles(goodRoot, "bad-entry")).rejects.toThrow(
      "Invalid execution log file.",
    );
  });

  it("rejects non-Buffer chunks and destination write errors in ExecutionLogs.forward", async () => {
    const logs = await ExecutionLogs.create(work, "exec-1");
    try {
      const objectSource = Readable.from(["not-a-buffer"], {
        objectMode: true,
      });
      const sink = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      await expect(logs.forward(objectSource, sink, "stdout")).rejects.toThrow(
        "Invalid execution output bytes.",
      );

      const failingSink = new Writable({
        write(_chunk, _enc, cb) {
          cb(new Error("sink write failed"));
        },
      });
      failingSink.on("error", () => {});
      await expect(
        logs.forward(Readable.from([Buffer.from("ok")]), failingSink, "stderr"),
      ).rejects.toThrow("sink write failed");
    } finally {
      await logs.close();
    }
    await removeLogs(work, "exec-1");
  });
});

describe("app-templates guards", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "templates-unit-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  const makeTemplateTree = async (projectFiles: Map<string, Uint8Array>) => {
    const schema = await builtinTemplateSchema();
    const all = new Map<string, Uint8Array>([
      [
        ".bundle.yaml",
        new TextEncoder().encode(
          JSON.stringify({
            title: "Test Template",
            entry: "template.json",
            type: ".bundle-type.yaml",
          }),
        ),
      ],
      [
        ".bundle-type.yaml",
        new TextEncoder().encode(JSON.stringify(schema.type)),
      ],
      [
        "template.json",
        new TextEncoder().encode(
          JSON.stringify({
            version: 1,
            root: "project",
            render: { suffix: ".liquid" },
            parameters: {
              name: { type: "string", required: true },
              description: { type: "string", default: "" },
            },
          }),
        ),
      ],
      ...projectFiles,
    ]);
    return memoryTree(all);
  };

  it("rejects unknown templates and retired ipab-template.json directories without .bundle.yaml", async () => {
    await expect(
      appTemplate(join(work, "missing-template"), "demo", {}),
    ).rejects.toThrow('Unknown template "');

    const legacyDir = join(work, "legacy");
    await mkdir(legacyDir);
    await writeFile(
      join(legacyDir, "ipab-template.json"),
      JSON.stringify({
        version: 1,
        files: [
          { source: "package.txt", target: "package.json", render: true },
        ],
      }),
    );
    await writeFile(join(legacyDir, "package.txt"), '{"name":"{{name}}"}');
    await expect(appTemplate(legacyDir, "good-name", {})).rejects.toThrow();
  });

  it("enforces depth, path count, and Liquid rendering step limits in renderTemplate", async () => {
    // Deep tree > 32 levels
    const deepPath = `project/${Array.from({ length: 34 }, () => "d").join("/")}/f.txt`;
    const deepTree = await makeTemplateTree(
      new Map([[deepPath, new TextEncoder().encode("hi")]]),
    );
    await expect(renderTemplate(deepTree, "demo", {})).rejects.toThrow(
      "exceeds depth 32",
    );

    // > 256 project paths
    const manyFiles = new Map<string, Uint8Array>();
    for (let i = 0; i < 257; i++)
      manyFiles.set(`project/f-${i}.txt`, new TextEncoder().encode("x"));
    const manyTree = await makeTemplateTree(manyFiles);
    await expect(renderTemplate(manyTree, "demo", {})).rejects.toThrow(
      "exceeds 256 project paths",
    );

    // > 10000 Liquid steps
    const loopTree = await makeTemplateTree(
      new Map([
        [
          "project/loop.txt.liquid",
          new TextEncoder().encode(
            "{% for i in (1..120) %}{% for j in (1..100) %}x{% endfor %}{% endfor %}",
          ),
        ],
      ]),
    );
    await expect(renderTemplate(loopTree, "demo", {})).rejects.toThrow(
      "Liquid exceeds 10000 rendering steps",
    );

    // Empty project files -> throws
    const emptyTree = await makeTemplateTree(new Map());
    await expect(renderTemplate(emptyTree, "demo", {})).rejects.toThrow();

    // Oversized rendered output (> 1 MiB) -> throws
    const bigTree = await makeTemplateTree(
      new Map([
        [
          "project/big.txt.liquid",
          new TextEncoder().encode(
            `{% for i in (1..1050) %}${"x".repeat(1024)}{% endfor %}`,
          ),
        ],
      ]),
    );
    await expect(renderTemplate(bigTree, "demo", {})).rejects.toThrow();
  });
});

describe(
  "space OutputSpace and deriveBundle guards",
  { tags: ["mock"] },
  () => {
    const noteType = {
      contentType: "application/json",
      schema: { type: "object" },
    } as const;
    let work: string;
    let state: State;
    let store: IpfsStore;
    let owner: Ownership;

    beforeEach(async () => {
      await mkdir(resolve(".test-work"), { recursive: true });
      work = await mkdtemp(join(resolve(".test-work"), "space-unit-"));
      state = new State(join(work, "state"));
      store = new IpfsStore({
        backend: "local",
        dataDir: join(work, "blocks"),
      });
      owner = await Ownership.create(
        state,
        store,
        "test-owner",
        "test-session",
      );
    });

    afterEach(async () => {
      await owner.release();
      await store.close();
      state.close();
      await rm(work, { recursive: true, force: true });
    });

    it("validates deriveBundle replacement types and path limits", async () => {
      const cid = await jsonBundle(store, noteType, { ok: true });
      await expect(
        deriveBundle(cid, { "entry.json": "not-bytes" }, store, owner),
      ).rejects.toThrow("must contain byte arrays");

      const tooMany: Record<string, Uint8Array> = {};
      for (let i = 0; i <= MAX_PATHS; i++)
        tooMany[`f${i}.txt`] = new Uint8Array();
      await expect(deriveBundle(cid, tooMany, store, owner)).rejects.toThrow(
        "path limit exceeded",
      );
    });

    it("supports pure, nested, mixed, and previewPath-coordinated deriveBundle removals", async () => {
      const utf8 = new TextEncoder();
      const resolveCid = (cid: CID, opts?: { signal?: AbortSignal }) =>
        store.block.get(cid.toV1().toString(), opts);

      const writeBundleFiles = async (
        files: Record<string, string | Uint8Array>,
      ): Promise<string> => {
        const out = new OutputSpace(store, owner, "seed-bundle");
        for (const [path, data] of Object.entries(files)) {
          const bytes = typeof data === "string" ? utf8.encode(data) : data;
          await out.write(path, ReadableStream.from([bytes]));
        }
        return out.finalize();
      };

      const sourceCid = await writeBundleFiles({
        ".bundle.yaml": [
          'title: "Removals Demo"',
          'entry: "entry.json"',
          'type: ".bundle-type.yaml"',
          'preview: "meta/old-preview.yaml"',
        ].join("\n"),
        ".bundle-type.yaml": JSON.stringify(noteType),
        "entry.json": JSON.stringify({ v: 1 }),
        "keep.txt": "untouched",
        "remove-me.txt": "obsolete",
        "nested/deep/a.txt": "a",
        "nested/deep/b.txt": "b",
        "meta/old-preview.yaml": 'title: "Old Preview"\n',
      });

      const untouchedCidBefore = (
        await store.read(`${sourceCid}/keep.txt`)
      ).cid.toString();

      // 1. Pure deletion of one file + all files under nested/deep/ (no empty dir left behind).
      const pureDeletedCid = await deriveBundle(sourceCid, {}, store, owner, {
        removals: ["remove-me.txt", "nested/deep/a.txt", "nested/deep/b.txt"],
      });
      const pureDeleted = await openBundle(CID.parse(pureDeletedCid), {
        resolveCid,
      });
      expect(pureDeleted.files).not.toContain("remove-me.txt");
      expect(pureDeleted.files).not.toContain("nested/deep/a.txt");
      expect(pureDeleted.files).not.toContain("nested/deep/b.txt");
      expect(pureDeleted.files).toContain("keep.txt");
      expect(
        (await store.read(`${pureDeletedCid}/keep.txt`)).cid.toString(),
      ).toBe(untouchedCidBefore);
      await expect(store.read(`${pureDeletedCid}/nested`)).rejects.toThrow();
      await expect(
        store.read(`${pureDeletedCid}/remove-me.txt`),
      ).rejects.toThrow();

      // 2. Atomic mixed add + replace + delete + previewPath swap deleting old preview.
      const mixedCid = await deriveBundle(
        sourceCid,
        {
          "entry.json": utf8.encode(JSON.stringify({ v: 2 })),
          "added/new.txt": utf8.encode("brand-new"),
          ".bundle-preview.yaml": utf8.encode('title: "New Preview"\n'),
        },
        store,
        owner,
        {
          previewPath: ".bundle-preview.yaml",
          removals: ["remove-me.txt", "meta/old-preview.yaml"],
        },
      );
      const mixed = await openBundle(CID.parse(mixedCid), { resolveCid });
      expect(mixed.manifest.preview).toBe(".bundle-preview.yaml");
      expect(mixed.files).toContain("added/new.txt");
      expect(mixed.files).toContain("keep.txt");
      expect(mixed.files).toContain(".bundle-preview.yaml");
      expect(mixed.files).not.toContain("remove-me.txt");
      expect(mixed.files).not.toContain("meta/old-preview.yaml");
      expect((await store.read(`${mixedCid}/keep.txt`)).cid.toString()).toBe(
        untouchedCidBefore,
      );
      expect(
        await new Response(await mixed.readFile("entry.json")).text(),
      ).toBe(JSON.stringify({ v: 2 }));
      expect(
        await new Response(await mixed.readFile("added/new.txt")).text(),
      ).toBe("brand-new");

      // 3. Removing active manifest.preview without providing a replacement previewPath fails cleanly.
      await expect(
        deriveBundle(sourceCid, {}, store, owner, {
          removals: ["meta/old-preview.yaml"],
        }),
      ).rejects.toThrow();
      expect(
        state.holds().filter((hold) => hold.owner.includes(":derive:")),
      ).toEqual([]);
    });

    it("rejects invalid deriveBundle removals atomically and preserves IPC session state", async () => {
      const utf8 = new TextEncoder();
      const out = new OutputSpace(store, owner, "seed-invalid-removals");
      for (const [path, text] of Object.entries({
        ".bundle.yaml": JSON.stringify({
          title: "Guards",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(noteType),
        "entry.json": JSON.stringify({ ok: true }),
        "extra.txt": "extra",
        "dir/child.txt": "child",
      })) {
        await out.write(path, ReadableStream.from([utf8.encode(text)]));
      }
      const sourceCid = await out.finalize();

      // Non-array, non-string, and sparse array removals.
      await expect(
        deriveBundle(sourceCid, {}, store, owner, {
          removals: "extra.txt" as unknown as readonly string[],
        }),
      ).rejects.toThrow("array of strings");
      await expect(
        deriveBundle(sourceCid, {}, store, owner, {
          removals: [123] as unknown as readonly string[],
        }),
      ).rejects.toThrow("array of strings");
      // eslint-disable-next-line no-sparse-arrays
      const sparse = [, "extra.txt"] as unknown as readonly string[];
      await expect(
        deriveBundle(sourceCid, {}, store, owner, { removals: sparse }),
      ).rejects.toThrow("array of strings");

      // Unsafe / traversal / absolute / empty paths.
      for (const badPath of [
        "../outside.txt",
        "/abs.txt",
        "",
        "dir//child.txt",
      ]) {
        await expect(
          deriveBundle(sourceCid, {}, store, owner, { removals: [badPath] }),
        ).rejects.toThrow();
      }

      // Duplicate removal path.
      await expect(
        deriveBundle(sourceCid, {}, store, owner, {
          removals: ["extra.txt", "extra.txt"],
        }),
      ).rejects.toThrow("Duplicate Bundle removal path");

      // Missing file & directory prefix.
      await expect(
        deriveBundle(sourceCid, {}, store, owner, {
          removals: ["missing.txt"],
        }),
      ).rejects.toThrow("does not exist as a file");
      await expect(
        deriveBundle(sourceCid, {}, store, owner, { removals: ["dir"] }),
      ).rejects.toThrow("does not exist as a file");

      // Protected paths (.bundle.yaml, type, entry).
      for (const protectedPath of [
        ".bundle.yaml",
        ".bundle-type.yaml",
        "entry.json",
      ]) {
        await expect(
          deriveBundle(sourceCid, {}, store, owner, {
            removals: [protectedPath],
          }),
        ).rejects.toThrow("protected path");
      }

      // Conflicts / overlaps with replacements (exact, case-insensitive, parent/child).
      await expect(
        deriveBundle(
          sourceCid,
          { "extra.txt": utf8.encode("x") },
          store,
          owner,
          { removals: ["extra.txt"] },
        ),
      ).rejects.toThrow("conflicts with replacement path");
      await expect(
        deriveBundle(
          sourceCid,
          { "EXTRA.TXT": utf8.encode("x") },
          store,
          owner,
          { removals: ["extra.txt"] },
        ),
      ).rejects.toThrow("conflicts with replacement path");
      await expect(
        deriveBundle(
          sourceCid,
          { "extra.txt/sub.txt": utf8.encode("x") },
          store,
          owner,
          { removals: ["extra.txt"] },
        ),
      ).rejects.toThrow("conflicts with replacement path");
      await expect(
        deriveBundle(sourceCid, { dir: utf8.encode("x") }, store, owner, {
          removals: ["dir/child.txt"],
        }),
      ).rejects.toThrow("conflicts with replacement path");

      // Combined MAX_PATHS limit across replacements + removals.
      const half = Math.floor(MAX_PATHS / 2);
      const manyReplacements: Record<string, Uint8Array> = {};
      for (let i = 0; i <= half; i += 1) {
        manyReplacements[`r${i}.txt`] = new Uint8Array();
      }
      const manyRemovals: string[] = [];
      for (let i = 0; i < MAX_PATHS - half; i += 1) {
        manyRemovals.push(`d${i}.txt`);
      }
      await expect(
        deriveBundle(sourceCid, manyReplacements, store, owner, {
          removals: manyRemovals,
        }),
      ).rejects.toThrow("Bundle derivation path limit exceeded.");

      // Exact inclusive MAX_PATHS combined count passes the path-limit guard
      // (reaching downstream missing-file validation rather than rejecting on path limit).
      const exactReplacements: Record<string, Uint8Array> = {};
      for (let i = 0; i < half; i += 1) {
        exactReplacements[`r${i}.txt`] = new Uint8Array();
      }
      await expect(
        deriveBundle(sourceCid, exactReplacements, store, owner, {
          removals: manyRemovals,
        }),
      ).rejects.toThrow("does not exist as a file in the input Bundle.");

      // OutputSpace.claim rejects duplicate, ancestor, and descendant overlaps in O(depth).
      const overlapSpace = new OutputSpace(store, owner, "claim-overlap");
      await overlapSpace.write(
        "nested/dir/leaf.txt",
        ReadableStream.from([utf8.encode("ok")]),
      );
      await expect(
        overlapSpace.write(
          "nested/dir/leaf.txt",
          ReadableStream.from([utf8.encode("dup")]),
        ),
      ).rejects.toThrow("Output paths must be unique and cannot overlap.");
      await expect(
        overlapSpace.write(
          "nested/dir",
          ReadableStream.from([utf8.encode("ancestor")]),
        ),
      ).rejects.toThrow("Output paths must be unique and cannot overlap.");
      await expect(
        overlapSpace.write(
          "nested/dir/leaf.txt/child.txt",
          ReadableStream.from([utf8.encode("descendant")]),
        ),
      ).rejects.toThrow("Output paths must be unique and cannot overlap.");

      // IPC ContextServer + createContext: invalid removals do not trigger onDerivedBundle,
      // and subsequent valid derivation with removals succeeds.
      const child = new EventEmitter();
      const parent = new EventEmitter();
      const childMock = Object.assign(child, {
        connected: true,
        send(message: unknown) {
          queueMicrotask(() => parent.emit("message", message));
          return true;
        },
      });
      const port: Port = {
        send(message: Request) {
          queueMicrotask(() => child.emit("message", message));
        },
        on(event, listener) {
          parent.on(event, listener);
        },
        off(event, listener) {
          parent.off(event, listener);
        },
      };
      const sendRaw = (id: number, args: unknown): Promise<Reply> =>
        new Promise((resolveReply) => {
          const onMessage = (message: unknown): void => {
            if (
              typeof message === "object" &&
              message !== null &&
              "kind" in message &&
              message.kind === "rpc.reply" &&
              "id" in message &&
              message.id === id
            ) {
              parent.off("message", onMessage);
              resolveReply(message as Reply);
            }
          };
          parent.on("message", onMessage);
          child.emit("message", {
            version: 1,
            kind: "rpc.request",
            id,
            operation: "deriveBundle",
            args,
          });
        });

      const derivedCids: string[] = [];
      const ipcOutput = new OutputSpace(store, owner, "ipc-removals");
      const server = new ContextServer({
        child: childMock as unknown as ChildProcess,
        store,
        owner,
        output: ipcOutput,
        fatal: (err) => {
          throw err;
        },
        appCid: sourceCid,
        onDerivedBundle: (cid) => {
          derivedCids.push(cid);
        },
      });
      const client = createContext(port);
      try {
        const badNonArray = await sendRaw(7001, {
          inputCid: sourceCid,
          replacements: {},
          removals: "extra.txt",
        });
        expect(badNonArray.error).toContain("array of strings");

        const badElement = await sendRaw(7002, {
          inputCid: sourceCid,
          replacements: {},
          removals: [42],
        });
        expect(badElement.error).toContain("array of strings");

        await expect(
          client.context.deriveBundle(sourceCid, {}, { removals: ["missing"] }),
        ).rejects.toThrow("does not exist as a file");
        expect(derivedCids).toEqual([]);

        // Subsequent valid derivation with removals succeeds and records provenance.
        const validDerived = await client.context.deriveBundle(
          sourceCid,
          {},
          { removals: ["extra.txt"] },
        );
        expect(derivedCids).toEqual([validDerived]);
        const derivedBundle = await openBundle(CID.parse(validDerived), {
          resolveCid: (cid, opts) =>
            store.block.get(cid.toV1().toString(), opts),
        });
        expect(derivedBundle.files).not.toContain("extra.txt");
        expect(derivedBundle.files).toContain("dir/child.txt");
      } finally {
        client.close();
        await server.close();
      }
      expect(
        state.holds().filter((hold) => hold.owner.includes(":derive:")),
      ).toEqual([]);
    });

    it(
      "writes, derives and downloads video content above 64 MiB",
      { tags: ["release-e2e"], timeout: 120_000 },
      async () => {
        const size = 65 * 1024 * 1024 + 17;
        const output = new OutputSpace(store, owner, "large-video");
        const content = async function* () {
          let remaining = size;
          let index = 0;
          while (remaining) {
            const chunk = new Uint8Array(Math.min(CHUNK_BYTES, remaining)).fill(
              index++ % 251,
            );
            remaining -= chunk.length;
            yield await Promise.resolve(chunk);
          }
        };
        await output.write("video.mp4", content());
        const cid = await output.finalize();
        const downloaded = await exportFsTarget(store, cid, {
          output: join(work, "download"),
          raw: true,
        });
        expect(downloaded.bytesWritten).toBe(size);
        expect(downloaded.filesWritten).toBe(1);
        const { stat, open } = await import("node:fs/promises");
        expect(
          (await stat(join(downloaded.destination, "video.mp4"))).size,
        ).toBe(size);
        const handle = await open(
          join(downloaded.destination, "video.mp4"),
          "r",
        );
        try {
          const tail = new Uint8Array(17);
          await handle.read(tail, 0, tail.length, size - tail.length);
          expect(tail).toEqual(new Uint8Array(17).fill(1040 % 251));
        } finally {
          await handle.close();
        }
        const original = await jsonBundle(store, noteType, { ok: true });
        const derived = await deriveBundle(
          original,
          {
            "video.mp4": new Uint8Array(size).fill(7),
          },
          store,
          owner,
        );
        expect(derived).not.toBe(original);
        expect(store.retainedBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
      },
    );

    it("enforces OutputSpace overlap, chunk size, open-session expectedTypes, and cancel guards", async () => {
      const cid = await jsonBundle(store, noteType, { ok: true });

      // Overlapping output paths
      const overlap = new OutputSpace(store, owner, "s-overlap");
      await overlap.write(
        "dir/file.txt",
        (async function* () {
          yield await Promise.resolve(new Uint8Array([1]));
        })(),
      );
      await expect(
        overlap.write(
          "dir",
          (async function* () {
            yield await Promise.resolve(new Uint8Array([2]));
          })(),
        ),
      ).rejects.toThrow("unique and cannot overlap");

      // Oversized chunk
      const oversize = new OutputSpace(store, owner, "s-oversize");
      await expect(
        oversize.write(
          "big.bin",
          (async function* () {
            yield await Promise.resolve(new Uint8Array(CHUNK_BYTES + 1));
          })(),
        ),
      ).rejects.toThrow("at most 65536 bytes");

      // Open session expectedTypes validation: non-canonical, duplicate, mismatch
      const badTypes = new OutputSpace(store, owner, "s-bad-types");
      await expect(
        badTypes.beginOpenSession(cid, undefined, new Set([cid]), [123]),
      ).rejects.toThrow("exact canonical CID strings");

      const dupTypes = new OutputSpace(store, owner, "s-dup-types");
      await expect(
        dupTypes.beginOpenSession(cid, undefined, new Set([cid]), [cid, cid]),
      ).rejects.toThrow("duplicate CIDs");

      const mismatchTypes = new OutputSpace(store, owner, "s-mismatch-types");
      await expect(
        mismatchTypes.beginOpenSession(cid, undefined, new Set(), [cid]),
      ).rejects.toThrow("exactly match the App supportedSchemas");

      // Cancelled open session rejects writes and finalize
      const cancelled = new OutputSpace(store, owner, "s-cancel");
      cancelled.cancelOpenSession();
      await expect(cancelled.finalize()).rejects.toThrow(
        "Open session cancelled",
      );

      // Bundle mode finalized without a submitted result
      const emptyOpen = new OutputSpace(store, owner, "s-empty-open");
      await emptyOpen.beginOpenSession(cid);
      emptyOpen.discardBundleResult();
      await expect(emptyOpen.finalize()).rejects.toThrow(
        "without submitting a Bundle result",
      );

      // Ordinary empty OutputSpace produces the canonical empty UnixFS directory CID
      // which visibleOutputCid hides for display while preserving real output CIDs.
      const emptySpace = new OutputSpace(store, owner, "s-empty-space");
      const emptyDirCid = await emptySpace.finalize();
      expect(emptyDirCid).toBe(EMPTY_UNIXFS_DIRECTORY_CID);
      expect(visibleOutputCid(emptyDirCid)).toBeNull();
      expect(visibleOutputCid(null)).toBeNull();
      expect(visibleOutputCid(cid)).toBe(cid);
    });
  },
);

describe(
  "daemon input and endpoint validation guards",
  { tags: ["unit"] },
  () => {
    let work: string;

    beforeEach(async () => {
      await mkdir(resolve(".test-work"), { recursive: true });
      work = await mkdtemp(join(resolve(".test-work"), "daemon-unit-"));
    });

    afterEach(async () => {
      await rm(work, { recursive: true, force: true });
    });

    it("rejects non-loopback URLs, invalid ports, and malformed daemon endpoints", async () => {
      expect(() => {
        openLoopbackUrl("https://example.com/");
      }).toThrow("non-loopback daemon status URL");
      await expect(serveDaemon(work, { port: -1 })).rejects.toThrow(
        "integer from 0 to 65535",
      );
      await expect(serveDaemon(work, { port: 70000 })).rejects.toThrow(
        "integer from 0 to 65535",
      );

      const daemonDir = await privateDirectory(work, "swarm-daemon");
      await writePrivate(daemonDir, "endpoint.json", {
        pid: 1,
        port: 99999,
        token: "bad",
      });
      await expect(daemonEndpoint(work)).rejects.toThrow(
        "Invalid daemon endpoint",
      );
    });
  },
);

describe("unixfs-tree, ipc, and buildChain guards", { tags: ["unit"] }, () => {
  let work: string;
  let store: IpfsStore;
  let state: State;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "unixfs-ipc-unit-"));
    store = new IpfsStore({
      backend: "local",
      dataDir: join(work, "blocks"),
    });
    state = new State(join(work, "state"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await store.close();
    state.close();
    await rm(work, { recursive: true, force: true });
  });

  it("covers unixfs-tree unnamed links, missing Tsize, non-dir list, and prefixed walk", async () => {
    const rawBytes = new TextEncoder().encode("leaf");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
    await store.put(rawCid, rawBytes);

    // Unnamed link is skipped by decodeUnixfsDirectory; encodeUnixfsDirectory defaults missing Name/Tsize
    const encodedUnnamed = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({ type: "directory" }).marshal(),
        Links: [{ Hash: rawCid }, { Name: "named", Hash: rawCid }],
      }),
    );
    const decoded = decodeUnixfsDirectory(encodedUnnamed);
    expect([...decoded.links.keys()]).toEqual(["named"]);

    const reencoded = await encodeUnixfsDirectory([{ Hash: rawCid }]);
    expect(reencoded.tsize).toBe(reencoded.bytes.byteLength);

    // listUnixfsDirectory rejects non-dag-pb CID
    await expect(listUnixfsDirectory(store, rawCid)).rejects.toThrow(
      "Expected a UnixFS directory CID.",
    );

    // Build a dag-pb UnixFS file (non-directory) without Tsize on its link
    const fileBlock = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({ type: "file", data: rawBytes }).marshal(),
        Links: [{ Hash: rawCid }],
      }),
    );
    const fileCid = CID.createV1(dagPb.code, await sha256.digest(fileBlock));
    await store.put(fileCid, fileBlock);

    // Build a bundle directory and a missing dag-pb child under a prefixed root
    const bundleDir = await encodeUnixfsDirectory([
      { Name: ".bundle.yaml", Hash: rawCid, Tsize: rawBytes.byteLength },
      { Name: ".bundle-type.yaml", Hash: rawCid, Tsize: rawBytes.byteLength },
    ]);
    await store.put(bundleDir.cid, bundleDir.bytes);

    const missingDirCid = CID.createV1(
      dagPb.code,
      await sha256.digest(new TextEncoder().encode("absent-subtree")),
    );
    const emptyRoot = await encodeUnixfsDirectory([]);
    await store.put(emptyRoot.cid, emptyRoot.bytes);

    const root = (
      await applyUnixfsMutations(store, emptyRoot.cid, [
        { op: "set", path: "a-raw", targetCid: rawCid },
        { op: "set", path: "b-file", targetCid: fileCid },
        { op: "set", path: "c-bundle", targetCid: bundleDir.cid },
      ])
    ).newRootCid;

    // Manually attach a missing dag-pb child to trigger skippedSubtrees
    const rootDecoded = decodeUnixfsDirectory(
      await store.block.get(root.toString()),
    );
    rootDecoded.links.set("d-missing", {
      Name: "d-missing",
      Hash: missingDirCid,
      Tsize: 10,
    });
    const rootWithMissing = await encodeUnixfsDirectory(
      rootDecoded.links.values(),
    );
    await store.put(rootWithMissing.cid, rootWithMissing.bytes);

    const walked = await walkUnixfsNames(store, rootWithMissing.cid, {
      prefix: "ns",
      stopAtBundle: true,
    });
    expect(walked.skippedSubtrees).toBe(1);
    expect(walked.entries).toEqual([
      { name: "ns/a-raw", targetCid: rawCid.toString() },
      { name: "ns/b-file", targetCid: fileCid.toString() },
      { name: "ns/c-bundle", targetCid: bundleDir.cid.toString() },
    ]);
  });

  it("handles ContextServer invalid frames, send errors, cancel, duplicate ids, and post-close replies", async () => {
    const owner = await Ownership.create(state, store, "ipc-owner", "ipc-sess");
    const output = new OutputSpace(store, owner, "ipc-sess");
    const emitter = new EventEmitter();
    const sent: unknown[] = [];
    let sendError: Error | null = null;
    const fakeChild = Object.assign(emitter, {
      connected: true,
      send(frame: unknown, cb?: (error: Error | null) => void) {
        sent.push(frame);
        cb?.(sendError);
        return true;
      },
    }) as unknown as ChildProcess;
    const fatal = vi.fn();
    const server = new ContextServer({
      child: fakeChild,
      store,
      owner,
      output,
      fatal,
      appCid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    });
    try {
      // Invalid frame calls fatal
      emitter.emit("message", { bogus: true });
      expect(fatal).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Invalid IPAB context frame." }),
      );

      // Cancel non-existent request is safe
      emitter.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 1,
        operation: "cancel",
        args: 999,
      });

      // send() callback error triggers fatal when open
      sendError = new Error("broken pipe");
      emitter.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 2,
        operation: "inspectBundle",
        args: "not-a-cid",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fatal).toHaveBeenCalledWith(sendError);

      // Duplicate in-flight request id triggers fatal
      sendError = null;
      emitter.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 4,
        operation: "inspectBundle",
        args: "not-a-cid",
      });
      emitter.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 4,
        operation: "inspectBundle",
        args: "not-a-cid",
      });
      expect(fatal).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Context request capacity or identity violation.",
        }),
      );

      // Post-close detaches listener cleanly
      await server.close();
      sent.length = 0;
      emitter.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 3,
        operation: "inspectBundle",
        args: "not-a-cid",
      });
      expect(sent).toEqual([]);
    } finally {
      await server.close();
      await owner.release();
    }
  });

  it("validates IPAB_BUILD_CHAIN JSON, shape, and recursion detection", async () => {
    vi.stubEnv("IPAB_BUILD_CHAIN", "{not-json");
    await expect(buildChain(work)).rejects.toThrow("Invalid IPAB_BUILD_CHAIN.");

    vi.stubEnv("IPAB_BUILD_CHAIN", JSON.stringify([123]));
    await expect(buildChain(work)).rejects.toThrow("Invalid IPAB_BUILD_CHAIN.");

    vi.stubEnv("IPAB_BUILD_CHAIN", "");
    const first = await buildChain(work);
    expect(first).toHaveLength(1);

    vi.stubEnv("IPAB_BUILD_CHAIN", JSON.stringify(first));
    await expect(buildChain(work)).rejects.toThrow(
      "Recursive ipab build detected",
    );
  });

  it(
    "covers State swarm/local-swarm/builtin/projection/search guards and errors.message ContentBundleError duck-typing",
    { timeout: 20_000 },
    async () => {
      // errors.ts: ContentBundleError with non-string path & pointer
      const err = Object.assign(new Error("bundle failure"), {
        name: "ContentBundleError",
        path: 42,
        pointer: null,
      });
      expect(formatErrorMessage(err)).toBe("bundle failure");

      const stateDir = join(work, "state-guards");
      const appCid =
        "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
      const schemaCid =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const state = new State(stateDir, process.env);
      try {
        // initLocalSwarmHead idempotency (inserted: true then false)
        const now = new Date().toISOString();
        const firstInit = state.initLocalSwarmHead({
          headCid: appCid,
          valueCid: schemaCid,
          createdAt: now,
          updatedAt: now,
        });
        expect(firstInit.inserted).toBe(true);
        const secondInit = state.initLocalSwarmHead({
          headCid: appCid,
          valueCid: schemaCid,
          createdAt: now,
          updatedAt: now,
        });
        expect(secondInit.inserted).toBe(false);
        expect(secondInit.record.headCid).toBe(appCid);

        // registeredSwarm for local and unregistered URL
        expect(state.registeredSwarm(LOCAL_SWARM_ALIAS)).toMatchObject({
          cid: LOCAL_SWARM_URL,
          local: true,
        });
        const url1 = "https://hub.example/v1/0123456789abcdef/0123456789abcdef";
        const url2 = "https://hub.example/v1/0123456789abcdef/fedcba9876543210";
        expect(() => state.registeredSwarm(url1)).toThrow(/not registered/);

        // registerSwarm, setSwarm retarget, removeSwarm non-default
        state.registerSwarm(url1, "team");
        state.setSwarm("team", url2, url1);
        expect(state.resolveSwarm("team")).toBe(url2);
        state.registerSwarm(url1, "other");
        state.useSwarm(url2);
        state.removeSwarm("other");
        expect(state.config({ includeSecrets: false })["swarm.default"]).toBe(
          url2,
        );

        // resolve() builtin schema succeeds; builtin://<app> and unknown builtin schema throw
        expect(
          state.resolve("builtin://schema/project-template.v1", true),
        ).toMatch(/^baf/);
        expect(() => state.resolve("builtin://schema/unknown", true)).toThrow(
          /Unknown CID/,
        );
        expect(() => state.resolve("builtin://nonexistent")).toThrow(
          expect.objectContaining({ code: "INVALID_BUILTIN_URI" }),
        );

        // swarms() rejects persisted reserved .invalid URL and reserved local alias
        state.db
          .prepare("INSERT INTO swarms (cid, alias) VALUES (?, ?)")
          .run("https://bad.invalid/v1/1111111111111111/2222222222222222", "x");
        expect(() => state.swarms()).toThrow(/Invalid persisted swarm/);
        state.db.prepare("DELETE FROM swarms WHERE alias = ?").run("x");
        state.db
          .prepare("INSERT INTO swarms (cid, alias) VALUES (?, ?)")
          .run(url1, LOCAL_SWARM_ALIAS);
        expect(() => state.swarms()).toThrow(/Invalid persisted swarm/);
      } finally {
        state.close();
      }

      // CLI guards: validateSchemaRef & assertSwarmTargetConsistent & CONSOLE_NOT_CONFIGURED JSON
      const stateDirCli = join(work, "state-cli-guards");
      const out = vi.fn();
      const errOut = vi.fn();
      const io = {
        tty: false,
        out,
        err: errOut,
        confirm: () => Promise.resolve(false),
      };
      const home = join(work, "home-cli-guards");
      await mkdir(home, { recursive: true });
      const env = { ...process.env, HOME: home, USERPROFILE: home };

      expect(
        await runCli(
          [
            "--state-dir",
            stateDirCli,
            "binding",
            "remove",
            "builtin://console",
          ],
          io,
          env,
        ),
      ).toBe(2);
      expect(
        await runCli(
          [
            "--state-dir",
            stateDirCli,
            "binding",
            "remove",
            "builtin://bad/uri",
          ],
          io,
          env,
        ),
      ).toBe(2);
      expect(
        await runCli(
          [
            "--state-dir",
            stateDirCli,
            "open",
            "ipab://unreg-a/notes/item",
            "--swarm",
            "unreg-b",
          ],
          io,
          env,
        ),
      ).toBe(2);
      expect(
        await runCli(
          [
            "--state-dir",
            stateDirCli,
            "open",
            "ipab://unreg-a/notes/item",
            "--swarm",
            "unreg-a",
          ],
          io,
          env,
        ),
      ).not.toBe(0);
    },
  );
});

describe("fs search query parse guards (BUG-023)", { tags: ["unit"] }, () => {
  it("rejects empty, oversized, control, and over-boundary surrogate queries with exit 2 / INVALID_ARGUMENT / arguments", () => {
    for (const bad of [
      "",
      "x".repeat(257),
      "a\u0000b",
      "a\nb",
      "a\tb",
      "a\u007fb",
      "😀".repeat(129),
      `${"😀".repeat(128)}a`,
    ]) {
      let caught: unknown;
      try {
        parse(["fs", "search", bad]);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(HostError);
      expect(caught, JSON.stringify(bad)).toMatchObject({
        message: "Search query must be 1..256 characters without controls.",
        exitCode: 2,
        code: "INVALID_ARGUMENT",
        phase: "arguments",
      });
    }
  });

  it("preserves valid boundary, multibyte, literal metacharacter queries and allows help bypass", () => {
    for (const valid of [
      "a",
      "x".repeat(256),
      "😀".repeat(128),
      "知识",
      "[]*?",
      "  Keep Case  ",
    ]) {
      const parsed = parse(["fs", "search", valid]);
      expect(parsed.path).toBe("fs search");
      expect(parsed.positional).toEqual([valid]);
    }
    expect(parse(["fs", "search", "", "--help"]).help).toBe(true);
    expect(parse(["fs", "search", "x".repeat(257), "-h"]).help).toBe(true);
  });
});
