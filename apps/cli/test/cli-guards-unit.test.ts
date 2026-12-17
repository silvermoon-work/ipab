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
import { memoryTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import { buildChain } from "../src/app-prebuild.js";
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
import { message as formatErrorMessage } from "../src/errors.js";
import { runCli } from "../src/cli.js";
import { jsonBundle } from "../src/swarm.js";
import { exportFsTarget } from "../src/fs-export.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import {
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  setUnixfsPath,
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

  it("rejects unknown templates, invalid legacy app names, and --param on legacy templates", async () => {
    await expect(
      appTemplate(join(work, "missing-template"), "demo", {}),
    ).rejects.toThrow('Unknown template "');

    const legacyDir = join(work, "legacy");
    await mkdir(legacyDir);
    await writeFile(
      join(legacyDir, "ipab-template.json"),
      JSON.stringify({ version: 1, files: [] }),
    );
    await expect(appTemplate(legacyDir, "BadName", {})).rejects.toThrow(
      "unscoped lowercase npm package name",
    );
    await expect(appTemplate(legacyDir, "node_modules", {})).rejects.toThrow(
      "unscoped lowercase npm package name",
    );
    await expect(
      appTemplate(legacyDir, "good-name", { parameters: ["a=b"] }),
    ).rejects.toThrow("--param requires a Template Bundle");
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

    it(
      "writes, derives and downloads video content above 64 MiB",
      { tags: ["release-e2e"], timeout: 60000 },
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

    let root = emptyRoot.cid;
    root = (await setUnixfsPath(store, root, "a-raw", rawCid)).newRootCid;
    root = (await setUnixfsPath(store, root, "b-file", fileCid)).newRootCid;
    root = (await setUnixfsPath(store, root, "c-bundle", bundleDir.cid))
      .newRootCid;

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
      const state = new State(
        stateDir,
        [
          {
            uri: "builtin://demo",
            name: "demo",
            cid: appCid,
            schemaCid,
            title: "Demo App",
            owner: "builtin:demo",
          },
        ],
        process.env,
      );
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

        // resolve() builtin app (schema=false and schema=true), builtin schema, and unknown builtin
        expect(state.resolve("builtin://demo", false)).toBe(appCid);
        expect(state.resolve("builtin://demo", true)).toBe(schemaCid);
        expect(state.builtinApp("builtin://demo")?.name).toBe("demo");
        expect(state.builtinApp("demo")?.uri).toBe("builtin://demo");
        expect(
          state.resolve("builtin://schema/project-template.v1", true),
        ).toMatch(/^baf/);
        expect(() => state.resolve("builtin://schema/unknown", true)).toThrow(
          /Unknown CID/,
        );
        expect(() => state.resolve("builtin://nonexistent")).toThrow(
          /Unknown CID/,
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
