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
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { ServiceError } from "@ipab/bundle/pointer/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { buildChain } from "../src/app-prebuild.js";
import { daemonEndpoint, openLoopbackUrl, serveDaemon } from "../src/daemon.js";
import { HostError } from "../src/errors.js";
import { ContextServer } from "../src/ipc.js";
import { ExecutionLogs, logFiles, removeLogs } from "../src/logs.js";
import {
  MAX_PIVOT_RPC_BYTES,
  parsePivotReceiptRequest,
  parsePivotReceiptResponse,
  signPivotReceiptRequest,
  startPivotHttpServer,
  verifyPivotReceiptRequest,
} from "../src/pivot-rpc.js";
import {
  failedPin,
  pinDetails,
  refreshPinClaim,
  reservePin,
  retainPin,
} from "../src/pins.js";
import { appTemplate, renderTemplate } from "../src/app-templates.js";
import { builtinTemplateSchema } from "../src/template-definition.js";
import {
  CHUNK_BYTES,
  MAX_PATHS,
  OutputSpace,
  deriveBundle,
} from "../src/space.js";
import { Ownership } from "../src/history.js";
import { State } from "../src/state.js";
import { jsonBundle } from "../src/swarm.js";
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

describe("pins state and claim guards", { tags: ["mock"] }, () => {
  const noteType = {
    contentType: "application/json",
    schema: { type: "object" },
  } as const;
  let work: string;
  let state: State;
  let store: IpfsStore;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "pins-unit-"));
    state = new State(join(work, "state"));
    store = new IpfsStore({
      backend: "local",
      dataDir: join(work, "blocks"),
    });
  });

  afterEach(async () => {
    await store.close();
    state.close();
    await rm(work, { recursive: true, force: true });
  });

  it("formats pinDetails for builtin and user pins and guards claims, failures, and root checks", async () => {
    const cid = await jsonBundle(store, noteType, { n: 1 });
    const metadata = {
      kind: "bundle" as const,
      title: "Demo",
      schemaCid: cid,
    };
    expect(
      pinDetails({
        name: "demo",
        cid,
        owner: "owner-1",
        status: "ready",
        metadata,
        builtin: true,
      }),
    ).toMatchObject({ name: "demo", cid, builtin: true });
    expect(
      pinDetails({
        name: "user",
        cid,
        owner: "owner-2",
        status: "ready",
        metadata,
      }),
    ).not.toHaveProperty("builtin");

    // failedPin on absent reference is a no-op
    failedPin(state, "absent-ref", new Error("boom"));

    const pin = reservePin(state, cid, store.configuration);
    // Active pid blocks re-reserving
    expect(() => reservePin(state, cid, store.configuration)).toThrow(
      "active operation",
    );

    // failedPin with missing=true preserves pid; missing=false clears pid
    failedPin(state, cid, new Error("gone"), true);
    expect(state.contentPin(cid)?.freshness).toBe("missing");
    expect(state.hold(pin.owner)?.pid).toBe(process.pid);
    failedPin(state, cid, new Error("stale"), false);
    expect(state.contentPin(cid)?.freshness).toBe("stale");
    expect(state.hold(pin.owner)?.pid).toBeNull();

    // refreshPinClaim succeeds when idle, returns undefined on mismatch or deleting
    expect(refreshPinClaim(state, pin)?.reference).toBe(cid);
    expect(
      refreshPinClaim(state, { ...pin, owner: "wrong-owner" }),
    ).toBeUndefined();
    state.saveContentPin({ ...pin, status: "deleting" });
    expect(refreshPinClaim(state, pin)).toBeUndefined();
    expect(() => reservePin(state, cid, store.configuration)).toThrow(
      "Pin deletion is incomplete",
    );

    // Missing hold metadata blocks claim
    state.saveContentPin({ ...pin, status: "pending" });
    state.deleteHold(pin.owner);
    expect(() => reservePin(state, cid, store.configuration)).toThrow(
      "Pin retention metadata is missing",
    );

    // retainPin rejects roots missing the payload/target CID
    const otherCid = CID.createV1(
      0x55,
      await sha256.digest(new Uint8Array([9, 9, 9])),
    ).toString();
    const pin2 = reservePin(state, otherCid, store.configuration);
    await expect(
      retainPin(state, pin2, store, {
        cid,
        targetCid: otherCid,
        roots: [cid],
      }),
    ).rejects.toThrow("exact payload and target version");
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
    });
  },
);

describe("pivot-rpc HTTP and validation guards", { tags: ["unit"] }, () => {
  it("validates receipt requests, signatures, timestamps, and responses", async () => {
    const keys = await generateKeyPair();
    const rootCid = CID.createV1(
      0x55,
      await sha256.digest(new Uint8Array([1, 2, 3])),
    ).toString();
    const v0Cid = CID.createV0(
      await sha256.digest(new Uint8Array([1, 2, 3])),
    ).toString();
    const signed = await signPivotReceiptRequest(
      {
        service: "https://scope.example",
        scopeId: "0123456789abcdef",
        headId: "fedcba9876543210",
        epoch: 1,
        root: rootCid,
        ifCid: rootCid,
        idempotencyKey: "idem-key-1234567890",
        member: keys.publicRaw,
        timestamp: 1000,
        addresses: [],
      },
      keys.privatePkcs8,
    );

    expect(() =>
      parsePivotReceiptRequest({
        ...signed,
        service: "https://scope.example:443",
      }),
    ).toThrow("Invalid Pivot receipt request.");
    expect(() => parsePivotReceiptRequest({ ...signed, root: v0Cid })).toThrow(
      "Invalid Pivot receipt root CID.",
    );
    expect(() =>
      parsePivotReceiptRequest({ ...signed, root: "not-a-cid" }),
    ).toThrow("Invalid Pivot receipt request.");
    expect(() =>
      parsePivotReceiptRequest({ ...signed, ifCid: "not-a-cid" }),
    ).toThrow("Invalid Pivot receipt request.");
    expect(() => parsePivotReceiptResponse({ v: 2, receipt: {} })).toThrow(
      "Invalid Pivot receipt response.",
    );

    await expect(
      verifyPivotReceiptRequest(signed, "12D3KooWPeer", 1200),
    ).rejects.toThrow("within 60 seconds");
    const tamperedSig =
      (signed.signature.startsWith("A") ? "B" : "A") +
      signed.signature.slice(1);
    await expect(
      verifyPivotReceiptRequest(
        { ...signed, signature: tamperedSig },
        "12D3KooWPeer",
        1000,
      ),
    ).rejects.toThrow("Invalid member signature");
  });

  it("handles HTTP status codes, oversized URIs/bodies, and handler error mapping", async () => {
    const diagnostic = vi.fn();
    let mode: "null" | "throw" = "null";
    let receiptError: unknown = null;
    const keys = await generateKeyPair();
    const rootCid = CID.createV1(
      0x55,
      await sha256.digest(new Uint8Array([4, 5, 6])),
    ).toString();
    const signed = await signPivotReceiptRequest(
      {
        service: "https://scope.example",
        scopeId: "0123456789abcdef",
        headId: "fedcba9876543210",
        epoch: 1,
        root: rootCid,
        ifCid: rootCid,
        idempotencyKey: "idem-key-1234567890",
        member: keys.publicRaw,
        timestamp: 1000,
        addresses: [],
      },
      keys.privatePkcs8,
    );

    const server = await startPivotHttpServer({
      diagnostic,
      search: () => {
        if (mode === "throw") throw new Error("search crash");
        return null;
      },
      receipt: () => {
        if (receiptError instanceof Error) return Promise.reject(receiptError);
        return Promise.reject(new Error("unexpected"));
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // 404 unknown path
      expect((await fetch(`${base}/unknown`)).status).toBe(404);
      // 414 URI too long
      expect(
        (await fetch(`${base}/v1/search?q=${"a".repeat(4200)}`)).status,
      ).toBe(414);
      // 405 on /v1/search POST
      expect(
        (await fetch(`${base}/v1/search?q=hi`, { method: "POST" })).status,
      ).toBe(405);
      // 400 invalid search params
      expect((await fetch(`${base}/v1/search?q=hi&limit=0`)).status).toBe(400);
      // 503 search index not ready
      expect((await fetch(`${base}/v1/search?q=hi`)).status).toBe(503);
      // 500 search handler throws
      mode = "throw";
      expect((await fetch(`${base}/v1/search?q=hi`)).status).toBe(500);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("search crash"),
      );

      // 405 on /v1/receipt GET
      expect((await fetch(`${base}/v1/receipt`)).status).toBe(405);
      // 400 invalid JSON on /v1/receipt
      expect(
        (
          await fetch(`${base}/v1/receipt`, {
            method: "POST",
            body: "{not-json",
          })
        ).status,
      ).toBe(400);
      // 413 body too large
      expect(
        (
          await fetch(`${base}/v1/receipt`, {
            method: "POST",
            body: "x".repeat(MAX_PIVOT_RPC_BYTES + 1),
          })
        ).status,
      ).toBe(413);

      // Handler error status mappings: ServiceError (409), PIVOT_UNAUTHORIZED (403), HostError (400), Error (500)
      for (const [err, expectedStatus] of [
        [new ServiceError(409, "conflict", "stale"), 409],
        [new HostError("denied", 1, "PIVOT_UNAUTHORIZED"), 403],
        [new HostError("bad input"), 400],
        [new Error("internal boom"), 500],
      ] as const) {
        receiptError = err;
        const res = await fetch(`${base}/v1/receipt`, {
          method: "POST",
          body: JSON.stringify(signed),
        });
        expect(res.status).toBe(expectedStatus);
      }
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("internal boom"),
      );
    } finally {
      await server.close();
    }
  });
});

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
        id: 1,
        operation: "cancel",
        args: 999,
      });

      // send() callback error triggers fatal when open
      sendError = new Error("broken pipe");
      emitter.emit("message", {
        version: 1,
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
        id: 4,
        operation: "inspectBundle",
        args: "not-a-cid",
      });
      emitter.emit("message", {
        version: 1,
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
});
